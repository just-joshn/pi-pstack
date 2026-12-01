import { join } from 'node:path'

import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

import { packageFile, potetoFileContext, srcDir } from './lib/resources.ts'
import {
  activePlan,
  checkpoints,
  closedTasks,
  exhaustedWake,
  initialState,
  restore,
  ROOT_WAKE_SECONDS,
  type State,
  stopped,
  type Wake
} from './lib/state.ts'
import { rootSupervisor } from './lib/supervision.ts'
import { planWidget } from './plan-view.ts'

function statusLine({ mode, plan, wake }: State) {
  if (!mode && !plan && !wake?.running) return undefined
  const progress = plan
    ? ` | ${plan.route} ${closedTasks(plan)}/${plan.tasks.length}${plan.phase === 'paused' ? ' paused' : ''}`
    : ''
  return `pstack ${mode ? 'on' : 'off'}${progress}${wake?.running ? ' | loop' : ''}`
}

const routerPath = 'skills/poteto-mode/SKILL.md'
export const potetoTaskType = 'pstack.poteto-task'
const MILLISECONDS_PER_SECOND = 1000

async function systemPromptAdditions(
  state: State,
  modeContext: (persistent: boolean) => Promise<string[]>,
  oneShot: boolean
) {
  const plan = activePlan(state)
  const progress = plan && {
    route: plan.route,
    goal: plan.goal,
    tasks: plan.tasks.map(({ id, status, evidence }) => ({ id, status, evidence }))
  }
  return [
    ...(state.mode || oneShot ? await modeContext(state.mode) : []),
    ...(state.plan?.phase === 'paused'
      ? [
          'The active pstack run is paused. Inspect it with pstack_plan show. Do not continue without operator confirmation.'
        ]
      : []),
    ...(progress
      ? [`Branch-local task progress (use pstack_plan show for the full steps): ${JSON.stringify(progress)}`]
      : [])
  ]
}

function wakeMessage(count: number, wake: Wake) {
  const tick = wake.max === null ? `Autopilot-full root tick ${count}` : `Wake ${count}/${wake.max}`
  return {
    customType: 'pstack.wakeup',
    content: `${tick}. Check the actual predicate: ${wake.predicate}. Inspect new evidence, take one authorized step if needed, record it, and call pstack_wake action stop when verified or blocked. Do not assume completion.`,
    display: false
  }
}

function frozenCopy<T extends object>(data: T): T {
  const copy = structuredClone(data)
  const freeze = (value: unknown) => {
    if (typeof value !== 'object' || value === null) return
    Object.values(value).forEach(freeze)
    Object.freeze(value)
  }
  freeze(copy)
  return copy
}

function createStore(pi: ExtensionAPI) {
  let state = frozenCopy(initialState())
  function refresh(ctx: ExtensionContext) {
    if (!ctx.hasUI) return
    ctx.ui.setStatus('pstack', statusLine(state))
    if (ctx.mode === 'tui') ctx.ui.setWidget('pstack-todos', planWidget(activePlan(state)))
  }
  function apply(ctx: ExtensionContext, change: Partial<State>) {
    state = Object.freeze({ ...state, ...change })
    refresh(ctx)
  }
  return {
    state: () => state,
    apply,
    commit(ctx: ExtensionContext, change: Partial<State>) {
      const snapshot = frozenCopy(change)
      for (const entry of checkpoints(snapshot)) pi.appendEntry(entry.customType, entry.data)
      apply(ctx, snapshot)
    },
    draftWake(ctx: ExtensionContext, wake: Wake) {
      const snapshot = frozenCopy({ wake })
      apply(ctx, snapshot)
      return checkpoints(snapshot)
    },
    restore(ctx: ExtensionContext) {
      const saved = restore(ctx.sessionManager.getBranch())
      state = frozenCopy({ ...saved, wake: stopped(saved.wake) })
      refresh(ctx)
      return saved
    },
    halt() {
      state = frozenCopy({ ...state, wake: stopped(state.wake) })
    }
  }
}

interface SessionEvents {
  state: () => State
  restoreBranch: (ctx: ExtensionContext) => State
  reopen: (ctx: ExtensionContext) => Promise<void>
  shutdown: () => void
  stopWake: (ctx: ExtensionContext, evidence: string) => void
  schedule: (ctx: ExtensionContext) => void
  modeContext: (persistent: boolean) => Promise<string[]>
}
function listen(pi: ExtensionAPI, session: SessionEvents) {
  pi.on('session_start', (_event, ctx) => session.reopen(ctx))
  pi.on('session_tree', (_event, ctx) => {
    session.restoreBranch(ctx)
  })
  pi.on('session_shutdown', () => session.shutdown())
  pi.on('tool_call', (event) => {
    if (session.state().plan?.phase !== 'paused') return
    if (
      event.toolName === 'pstack_delegate' ||
      (event.toolName === 'pstack_watch_pr' && (event.input.action === 'watch' || event.input.action === undefined)) ||
      (event.toolName === 'pstack_worktree' && event.input.action !== 'audit')
    )
      return { block: true, reason: 'The pstack run is paused. Resume it with operator confirmation.' }
    return undefined
  })
  pi.on('agent_settled', (event, ctx) => {
    const wake = session.state().wake
    if (wake?.running && event.aborted) session.stopWake(ctx, 'Pi activity aborted')
    else if (wake?.running && exhaustedWake(wake)) session.stopWake(ctx, 'Wake limit reached without a stop verdict')
    else session.schedule(ctx)
  })
  pi.on('before_agent_start', async (event) => {
    const oneShot = event.messageType === 'custom' && event.message.customType === potetoTaskType
    const additions = await systemPromptAdditions(session.state(), session.modeContext, oneShot)
    if (additions.length) event.systemPromptOptions.sections['pstack'] = additions.join('\n\n')
  })
}

function createModeContext() {
  let context: Promise<{ rules: string; router: string }> | undefined
  return async (persistent: boolean) => {
    context ??= Promise.all([
      packageFile('reference/rules/no-inline-imports.md'),
      packageFile('reference/rules/typescript-exhaustive-switch.md'),
      packageFile(routerPath)
    ])
      .then(([imports, switches, router]) => ({ rules: ['Team Kit rules:', imports, switches].join('\n\n'), router }))
      .catch((error: unknown) => {
        context = undefined
        throw error
      })
    const { rules, router } = await context
    const label = persistent ? 'Persistent' : 'One-task'
    return [rules, `${label} poteto-mode. ${potetoFileContext(join(srcDir, routerPath))}\n\n${router}`]
  }
}

function createWakeScheduler(
  pi: ExtensionAPI,
  store: ReturnType<typeof createStore>,
  canWake: (ctx: ExtensionContext) => boolean
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let pendingWake = false

  function clearTimer() {
    if (timer) clearTimeout(timer)
    timer = undefined
    pendingWake = false
  }

  function nextWake() {
    const wake = store.state().wake
    if (!wake?.running || exhaustedWake(wake)) return undefined
    return { ...wake, count: wake.count + 1, ...(wake.nextAt !== undefined && { nextAt: nextDeadline(wake) }) }
  }
  function wakeUp(ctx: ExtensionContext) {
    timer = undefined
    const wake = nextWake()
    if (!wake) return
    pendingWake = !ctx.isIdle() || ctx.hasPendingMessages()
    if (pendingWake) return
    store.commit(ctx, { wake })
    pi.sendMessage(wakeMessage(wake.count, wake), { triggerTurn: true, deliverAs: 'followUp' })
  }
  function continueWake(event: AgentBeforeSettleEvent, ctx: ExtensionContext) {
    if (!pendingWake || event.outcome !== 'completed' || !event.context.canContinue) return
    pendingWake = false
    const wake = nextWake()
    if (!wake) return
    return {
      entries: [
        ...event.entries,
        ...store.draftWake(ctx, wake),
        { type: 'custom_message' as const, ...wakeMessage(wake.count, wake) }
      ],
      continue: true
    }
  }
  function schedule(ctx: ExtensionContext) {
    const wake = store.state().wake
    if (timer || !wake?.running || !canWake(ctx)) return
    const interval = wake.seconds * MILLISECONDS_PER_SECOND
    const delay = wake.nextAt === undefined ? interval : Math.max(0, Math.min(interval, wake.nextAt - Date.now()))
    timer = setTimeout(() => wakeUp(ctx), delay)
  }
  pi.on('agent_before_settle', continueWake)
  return { clearTimer, schedule }
}

const nextDeadline = (wake: Wake) => Date.now() + wake.seconds * MILLISECONDS_PER_SECOND

export function createSession(pi: ExtensionAPI) {
  const store = createStore(pi)
  const root = rootSupervisor()
  const canWake = (ctx: ExtensionContext) => ctx.mode === 'tui' || root.owns(ctx, store.state().plan)
  const { clearTimer, schedule } = createWakeScheduler(pi, store, canWake)
  const modeContext = createModeContext()
  function commit(ctx: ExtensionContext, change: Partial<State>) {
    store.commit(ctx, change)
    if (!store.state().wake?.running) clearTimer()
  }
  const stopWake = (ctx: ExtensionContext, evidence?: string) =>
    commit(ctx, { wake: stopped(store.state().wake, evidence) })
  function startWake(ctx: ExtensionContext, wake: Wake) {
    clearTimer()
    const supervised = store.state().plan?.route === 'autopilot-full' && wake.seconds === ROOT_WAKE_SECONDS
    commit(ctx, { wake: supervised ? { ...wake, nextAt: nextDeadline(wake) } : wake })
    schedule(ctx)
  }
  function restoreBranch(ctx: ExtensionContext) {
    clearTimer()
    root.release()
    return store.restore(ctx)
  }
  async function reopen(ctx: ExtensionContext) {
    const wake = await root.restore(ctx, restoreBranch(ctx))
    if (!wake || !canWake(ctx)) return
    store.apply(ctx, frozenCopy({ wake }))
    schedule(ctx)
  }
  function shutdown() {
    clearTimer()
    root.release()
    store.halt()
  }
  async function sendTask(ctx: ExtensionContext, task: string) {
    const queued = !ctx.isIdle() || ctx.hasPendingMessages()
    const content = queued ? [...(await modeContext(false)), `Operator request:\n${task}`].join('\n\n') : task
    pi.sendMessage({ customType: potetoTaskType, content, display: true }, { triggerTurn: true, deliverAs: 'followUp' })
  }
  listen(pi, { state: store.state, restoreBranch, reopen, shutdown, stopWake, schedule, modeContext })
  return { state: store.state, commit, stopWake, startWake, canWake, sendTask }
}
export type Session = ReturnType<typeof createSession>
