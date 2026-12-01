import type { AgentBeforeSettleEvent, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import { fail, type Notify, result, stringEnum, text } from './internal/support.ts'
import { exhaustedWake, isRootWake, rootWake, type State, type Wake, wakeConfig } from './lib/state.ts'

const MILLISECONDS_PER_SECOND = 1000

export const nextDeadline = (wake: Wake) => Date.now() + wake.seconds * MILLISECONDS_PER_SECOND

function wakeMessage(count: number, wake: Wake) {
  const tick = wake.max === null ? `Autopilot-full root tick ${count}` : `Wake ${count}/${wake.max}`
  return {
    customType: 'pstack.wakeup',
    content: `${tick}. Check the actual predicate: ${wake.predicate}. Inspect new evidence, take one authorized step if needed, record it, and call pstack_wake action stop when verified or blocked. Do not assume completion.`,
    display: false
  }
}

export interface WakeStore {
  state: () => State
  commit: (ctx: ExtensionContext, change: Partial<State>) => void
  draftWake: (ctx: ExtensionContext, wake: Wake) => readonly { type: 'custom'; customType: string; data: unknown }[]
}

function advanceWake(store: WakeStore) {
  const wake = store.state().wake
  if (!wake?.running || exhaustedWake(wake)) return undefined
  return { ...wake, count: wake.count + 1, ...(wake.nextAt !== undefined && { nextAt: nextDeadline(wake) }) }
}

export function createWakeScheduler(pi: ExtensionAPI, store: WakeStore, canWake: (ctx: ExtensionContext) => boolean) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let pendingWake = false

  function clearTimer() {
    if (timer) clearTimeout(timer)
    timer = undefined
    pendingWake = false
  }
  function wakeUp(ctx: ExtensionContext) {
    timer = undefined
    const wake = advanceWake(store)
    if (!wake) return
    pendingWake = !ctx.isIdle() || ctx.hasPendingMessages()
    if (pendingWake) return
    store.commit(ctx, { wake })
    pi.sendMessage(wakeMessage(wake.count, wake), { triggerTurn: true, deliverAs: 'followUp' })
  }
  function continueWake(event: AgentBeforeSettleEvent, ctx: ExtensionContext) {
    if (!pendingWake || event.outcome !== 'completed' || !event.context.canContinue) return
    pendingWake = false
    const wake = advanceWake(store)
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
  function onSettled(ctx: ExtensionContext) {
    if (!pendingWake) return schedule(ctx)
    pendingWake = false
    wakeUp(ctx)
  }

  pi.on('agent_before_settle', continueWake)
  return { clearTimer, schedule, onSettled }
}

export interface LoopSession {
  state: () => State
  canWake: (ctx: ExtensionContext) => boolean
  startWake: (ctx: ExtensionContext, wake: Wake) => void
  stopWake: (ctx: ExtensionContext, evidence?: string) => void
  pause: (ctx: ExtensionContext, pauseWorkers: () => Promise<boolean>) => Promise<void>
}

function registerLoopCommand(
  pi: ExtensionAPI,
  session: LoopSession,
  notify: Notify,
  pauseWorkers: () => Promise<boolean>
) {
  pi.registerCommand('loop', {
    description: 'Start a bounded interactive wake loop: <seconds> <max> <predicate>, or stop',
    handler: async (args, ctx) => {
      const input = args.trim()
      const { plan, wake } = session.state()
      if (input === 'stop') {
        if (plan?.route === 'autopilot-full' || plan?.route === 'autopilot-stack')
          return session.pause(ctx, pauseWorkers)
        return session.stopWake(ctx, 'Operator stopped the loop')
      }
      if (!input) return notify(ctx, text(wake))
      if (plan?.phase === 'paused') fail('The run is paused. Resume it before starting another loop.')
      if (!session.canWake(ctx) || !ctx.hasUI)
        fail('Wake loops require an open interactive Pi session or its authorized RPC root.')
      const [seconds, max, ...words] = input.split(/\s+/)
      const next = wakeConfig(Number(seconds), Number(max), words.join(' '))
      if (await ctx.ui.confirm('Start bounded autonomous wake loop?', text(next))) {
        pi.appendEntry('pstack.authorization', {
          action: 'start-loop',
          seconds: next.seconds,
          max: next.max,
          predicate: next.predicate
        })
        session.startWake(ctx, next)
      }
    }
  })
}

function registerWakeTool(pi: ExtensionAPI, session: LoopSession) {
  pi.registerTool({
    name: 'pstack_wake',
    label: 'Pstack wake status',
    description:
      'Start, show or stop the wake loop. A started loop wakes this session every `seconds` (5 to 86400), up to `max` times (1 to 100), to check `predicate`; stop it with evidence when the predicate holds or is blocked. Wakes need an open interactive session or an authorized Autopilot-full RPC root.',
    executionMode: 'sequential',
    parameters: Type.Object({
      action: stringEnum(['start', 'show', 'stop']),
      seconds: Type.Optional(Type.Integer()),
      max: Type.Optional(Type.Integer()),
      predicate: Type.Optional(Type.String()),
      evidence: Type.Optional(Type.String())
    }),
    async execute(_id, p, _signal, _update, ctx) {
      if (p.action === 'start') {
        if (session.state().plan?.phase === 'paused') fail('The run is paused. Resume it before starting another loop.')
        if (!session.canWake(ctx)) fail('Wake loops require an open interactive Pi session or its authorized RPC root.')
        const rootTick =
          isRootWake({ seconds: p.seconds ?? 0, max: p.max ?? null }, session.state().plan?.route) &&
          p.max === undefined
        session.startWake(
          ctx,
          rootTick
            ? rootWake(p.predicate?.trim() || undefined)
            : wakeConfig(p.seconds ?? 0, p.max ?? 0, p.predicate ?? '')
        )
      }
      if (p.action === 'stop') {
        if (!p.evidence?.trim()) fail('Provide stop evidence or blocker')
        session.stopWake(ctx, p.evidence)
      }
      return result(session.state().wake)
    }
  })
}

export function registerLoop(
  pi: ExtensionAPI,
  session: LoopSession,
  notify: Notify,
  pauseWorkers: () => Promise<boolean>
) {
  registerLoopCommand(pi, session, notify, pauseWorkers)
  registerWakeTool(pi, session)
}
