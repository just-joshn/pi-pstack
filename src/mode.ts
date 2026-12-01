import { join } from 'node:path'

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolResultEvent,
  ToolResultEventResult
} from '@earendil-works/pi-coding-agent'

import { artifacts, atomicWrite, type Notify, notifier } from './internal/support.ts'
import { showsPlaybook } from './lib/playbooks.ts'
import { packageFile, packageRoot, potetoFileContext } from './lib/resources.ts'
import {
  activePlan,
  checkpoints,
  exhaustedWake,
  initialState,
  restore,
  ROOT_WAKE_SECONDS,
  type State,
  stopped,
  summary,
  type Wake
} from './lib/state.ts'
import { rootSupervisor } from './lib/supervision.ts'
import { isRecord } from './lib/validation.ts'
import { createWakeScheduler, nextDeadline } from './loop.ts'
import { planWidget, statusLine, type WorkerWidgetEntry } from './ui.ts'

const routerPath = 'skills/poteto-mode/SKILL.md'
export const potetoTaskType = 'pstack.poteto-task'
const startReminder =
  'No pstack run is active. Before executing these steps, initialize the task list with pstack_plan action start, the matching playbook as route, and the goal.'

function playbookReminder(state: () => State) {
  let potetoRun = false
  return {
    beginAgent(oneShot: boolean) {
      potetoRun = state().mode || oneShot
      return potetoRun
    },
    async patch(event: ToolResultEvent): Promise<ToolResultEventResult | undefined> {
      const phase = state().plan?.phase
      if (!potetoRun || phase === 'active' || phase === 'paused') return undefined
      const text = event.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
      if (!(await showsPlaybook(text))) return undefined
      return { content: [...event.content, { type: 'text', text: startReminder }] }
    }
  }
}

async function systemPromptAdditions(
  state: State,
  modeContext: (persistent: boolean) => Promise<string[]>,
  poteto: boolean
) {
  const plan = activePlan(state)
  const progress = plan && {
    route: plan.route,
    goal: plan.goal,
    tasks: plan.tasks.map(({ id, status, evidence }) => ({ id, status, evidence }))
  }
  const activeWake = state.wake?.running
    ? {
        seconds: state.wake.seconds,
        count: state.wake.count,
        max: state.wake.max,
        predicate: state.wake.predicate
      }
    : undefined
  return [
    ...(poteto ? await modeContext(state.mode) : []),
    ...(state.plan?.phase === 'paused'
      ? [
          'The active pstack run is paused. Inspect it with pstack_plan show. Do not continue without operator confirmation.'
        ]
      : []),
    ...(progress
      ? [`Branch-local task progress (use pstack_plan show for the full steps): ${JSON.stringify(progress)}`]
      : []),
    ...(activeWake ? [`Active wake loop (use pstack_wake show/stop): ${JSON.stringify(activeWake)}`] : [])
  ]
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

function verificationFromTool(event: ToolResultEvent): string | undefined {
  if (event.isError) {
    if (event.toolName === 'pstack_ship' || event.toolName === 'pstack_watch_pr') return 'failed'
    return undefined
  }
  if (event.toolName === 'pstack_ship') return 'verified'
  if (event.toolName === 'pstack_watch_pr') {
    const raw = event.content.find((part) => part.type === 'text')?.text
    if (typeof raw !== 'string') return undefined
    try {
      const parsed: unknown = JSON.parse(raw)
      if (isRecord(parsed) && typeof parsed.verdict === 'string') return parsed.verdict
    } catch {
      return undefined
    }
  }
  return undefined
}

function createStore(pi: ExtensionAPI, workerSummary: () => readonly WorkerWidgetEntry[]) {
  let state = frozenCopy(initialState())
  let verification = 'pending'
  function refresh(ctx: ExtensionContext) {
    if (!ctx.hasUI) return
    const workers = workerSummary()
    ctx.ui.setStatus('pstack', statusLine(state, workers.length))
    if (ctx.mode === 'tui') {
      ctx.ui.setWidget(
        'pstack-todos',
        planWidget(activePlan(state), { workers, loop: Boolean(state.wake?.running), verification })
      )
    }
  }
  function apply(ctx: ExtensionContext, change: Partial<State>) {
    state = Object.freeze({ ...state, ...change })
    refresh(ctx)
  }
  return {
    state: () => state,
    refresh,
    setVerification(ctx: ExtensionContext, next: string) {
      verification = next
      refresh(ctx)
    },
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
      verification = 'pending'
      state = frozenCopy({ ...saved, wake: stopped(saved.wake) })
      refresh(ctx)
      return saved
    },
    halt() {
      state = frozenCopy({ ...state, wake: stopped(state.wake) })
    }
  }
}

interface ModeEvents {
  state: () => State
  refresh: (ctx: ExtensionContext) => void
  onToolResult: (event: ToolResultEvent, ctx: ExtensionContext) => void
  reminder: ReturnType<typeof playbookReminder>
  restoreBranch: (ctx: ExtensionContext) => State
  reopen: (ctx: ExtensionContext) => Promise<void>
  shutdown: () => void
  stopWake: (ctx: ExtensionContext, evidence: string) => void
  onSettled: (ctx: ExtensionContext) => void
  beforeCompact: (ctx: ExtensionContext) => Promise<void>
  modeContext: (persistent: boolean) => Promise<string[]>
}

function listen(pi: ExtensionAPI, events: ModeEvents) {
  pi.on('session_start', (_event, ctx) => events.reopen(ctx))
  pi.on('session_tree', (_event, ctx) => {
    events.restoreBranch(ctx)
  })
  pi.on('session_before_compact', (_event, ctx) => events.beforeCompact(ctx))
  pi.on('session_shutdown', () => events.shutdown())
  pi.on('tool_result', (event, ctx) => {
    events.onToolResult(event, ctx)
    return events.reminder.patch(event)
  })
  pi.on('turn_end', (_event, ctx) => events.refresh(ctx))
  pi.on('tool_call', (event) => {
    if (events.state().plan?.phase !== 'paused') return
    if (
      event.toolName === 'pstack_delegate' ||
      event.toolName === 'pstack_ship' ||
      (event.toolName === 'pstack_wake' && event.input.action === 'start') ||
      (event.toolName === 'pstack_watch_pr' && (event.input.action === 'watch' || event.input.action === undefined)) ||
      (event.toolName === 'pstack_worktree' && event.input.action !== 'audit')
    )
      return { block: true, reason: 'The pstack run is paused. Resume it with operator confirmation.' }
    return undefined
  })
  pi.on('agent_settled', (event, ctx) => {
    const wake = events.state().wake
    if (wake?.running && event.aborted) events.stopWake(ctx, 'Pi activity aborted')
    else if (wake?.running && exhaustedWake(wake)) events.stopWake(ctx, 'Wake limit reached without a stop verdict')
    else events.onSettled(ctx)
  })
  pi.on('before_agent_start', async (event) => {
    const oneShot = event.messageType === 'custom' && event.message.customType === potetoTaskType
    const poteto = events.reminder.beginAgent(oneShot)
    const additions = await systemPromptAdditions(events.state(), events.modeContext, poteto)
    if (additions.length) event.systemPromptOptions.sections['pstack'] = additions.join('\n\n')
  })
}

function createModeContext() {
  let context: Promise<{ rules: string; router: string }> | undefined
  return async (persistent: boolean) => {
    context ??= Promise.all([
      packageFile('upstream/rules/no-inline-imports.md'),
      packageFile('upstream/rules/typescript-exhaustive-switch.md'),
      packageFile(routerPath)
    ])
      .then(([imports, switches, router]) => ({ rules: ['Team Kit rules:', imports, switches].join('\n\n'), router }))
      .catch((error: unknown) => {
        context = undefined
        throw error
      })
    const { rules, router } = await context
    const label = persistent ? 'Persistent' : 'One-task'
    return [rules, `${label} poteto-mode. ${potetoFileContext(join(packageRoot, routerPath))}\n\n${router}`]
  }
}

async function writeCompactionCheckpoint(ctx: ExtensionContext, current: State) {
  if (!current.plan && !current.wake?.running) return
  const path = join(artifacts(ctx), 'compaction-checkpoint.json')
  await atomicWrite(
    path,
    JSON.stringify(
      { ...summary(current), cwd: ctx.cwd, session: ctx.sessionManager.getSessionFile(), at: new Date().toISOString() },
      null,
      2
    )
  )
}

async function writeResumeNote(ctx: ExtensionContext, state: State, workersSettled: boolean, notify: Notify) {
  const path = join(artifacts(ctx), 'resume.json')
  await atomicWrite(
    path,
    JSON.stringify(
      { ...summary(state), cwd: ctx.cwd, session: ctx.sessionManager.getSessionFile(), workersSettled },
      null,
      2
    )
  )
  const warning = workersSettled ? '' : ' Some workers have not confirmed cancellation.'
  notify(ctx, `Paused. Resume note: ${path}.${warning}`)
}

async function sendPotetoTask(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  task: string,
  modeContext: (persistent: boolean) => Promise<string[]>
) {
  const queued = !ctx.isIdle() || ctx.hasPendingMessages()
  const content = queued ? [...(await modeContext(false)), `Operator request:\n${task}`].join('\n\n') : task
  pi.sendMessage({ customType: potetoTaskType, content, display: true }, { triggerTurn: true, deliverAs: 'followUp' })
}

async function pauseModeRun(
  ctx: ExtensionContext,
  state: () => State,
  commit: (ctx: ExtensionContext, change: Partial<State>) => void,
  pauseWorkers: () => Promise<boolean>,
  notify: Notify,
  interrupt: boolean
) {
  const { plan, wake } = state()
  commit(ctx, {
    ...(plan?.phase === 'active' && { plan: { ...plan, phase: 'paused' } }),
    wake: stopped(wake, 'Operator paused the workflow')
  })
  if (interrupt && !ctx.isIdle()) ctx.abort()
  await writeResumeNote(ctx, state(), await pauseWorkers(), notify)
}

export function createMode(pi: ExtensionAPI, workerSummary: () => readonly WorkerWidgetEntry[] = () => []) {
  const notify = notifier(pi)
  const store = createStore(pi, workerSummary)
  const root = rootSupervisor()
  const canWake = (ctx: ExtensionContext) => ctx.mode === 'tui' || root.owns(ctx, store.state().plan)
  const { clearTimer, schedule, onSettled } = createWakeScheduler(pi, store, canWake)
  const modeContext = createModeContext()
  const commit = (ctx: ExtensionContext, change: Partial<State>) => {
    store.commit(ctx, change)
    if (!store.state().wake?.running) clearTimer()
  }
  const stopWake = (ctx: ExtensionContext, evidence?: string) =>
    commit(ctx, { wake: stopped(store.state().wake, evidence) })
  const startWake = (ctx: ExtensionContext, wake: Wake) => {
    clearTimer()
    const supervised = store.state().plan?.route === 'autopilot-full' && wake.seconds === ROOT_WAKE_SECONDS
    commit(ctx, { wake: supervised ? { ...wake, nextAt: nextDeadline(wake) } : wake })
    schedule(ctx)
  }
  const restoreBranch = (ctx: ExtensionContext) => {
    clearTimer()
    root.release()
    return store.restore(ctx)
  }
  const reopen = async (ctx: ExtensionContext) => {
    const wake = await root.restore(ctx, restoreBranch(ctx))
    if (!wake || !canWake(ctx)) return
    store.apply(ctx, frozenCopy({ wake }))
    schedule(ctx)
  }
  const shutdown = () => {
    clearTimer()
    root.release()
    store.halt()
  }
  const sendTask = (ctx: ExtensionContext, task: string) => sendPotetoTask(pi, ctx, task, modeContext)
  const pause = (ctx: ExtensionContext, pauseWorkers: () => Promise<boolean>, interrupt = true) =>
    pauseModeRun(ctx, store.state, commit, pauseWorkers, notify, interrupt)
  const onToolResult = (event: ToolResultEvent, ctx: ExtensionContext) => {
    const verdict = verificationFromTool(event)
    if (verdict) store.setVerification(ctx, verdict)
  }
  listen(pi, {
    state: store.state,
    refresh: store.refresh,
    onToolResult,
    reminder: playbookReminder(store.state),
    restoreBranch,
    reopen,
    shutdown,
    stopWake,
    onSettled,
    beforeCompact: (ctx) => writeCompactionCheckpoint(ctx, store.state()),
    modeContext
  })
  return { state: store.state, commit, stopWake, startWake, canWake, sendTask, pause, notify }
}

export type ModeSession = ReturnType<typeof createMode>

export function registerModeCommands(pi: ExtensionAPI, session: ModeSession, notify: Notify) {
  pi.registerCommand('poteto-mode', {
    description: 'Run a task, start a fresh playbook with new task, or persist the mode with --on/--off',
    handler: async (args, ctx) => {
      const value = args.trim()
      if (value === '--on') return session.commit(ctx, { mode: true })
      if (value === '--off') return session.commit(ctx, { mode: false })
      const fresh = /^new\s+task(?:\s+([\s\S]+))?$/.exec(value)
      if (fresh) {
        const goal = fresh[1]?.trim()
        if (!goal) return notify(ctx, 'Use /poteto-mode new task <task>.')
        session.commit(ctx, { plan: null, wake: null })
        return session.sendTask(ctx, goal)
      }
      if (!value || value.startsWith('--')) return notify(ctx, 'Use /poteto-mode <task>, --on, or --off.')
      await session.sendTask(ctx, value)
    }
  })
}
