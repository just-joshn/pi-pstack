import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { report, safeDisplay, textResult } from './workflow.ts'

interface Heartbeat {
  interval: number
  predicate: string
}

const heartbeatEntry = 'pstack.heartbeat.v1'
const intervalPattern = /^(\d+)([smh])\s+(\S[\s\S]*)$/
const units = { s: 1000, m: 60_000, h: 3_600_000 }
const maxInterval = 86_400_000
const maxPredicateLength = 2000

function isHeartbeat(value: unknown): value is Heartbeat {
  if (!value || typeof value !== 'object' || !('interval' in value) || !('predicate' in value)) return false
  const { interval, predicate } = value
  return (
    typeof interval === 'number' &&
    Number.isSafeInteger(interval) &&
    interval >= units.s &&
    interval <= maxInterval &&
    typeof predicate === 'string' &&
    predicate.trim() !== '' &&
    predicate.length <= maxPredicateLength
  )
}

// Stopping leaves the saved schedule in place, so resume re-arms the last valid one on the branch.
function savedHeartbeat(ctx: ExtensionContext): Heartbeat | undefined {
  const entry = ctx.sessionManager
    .getBranch()
    .findLast((item) => item.type === 'custom' && item.customType === heartbeatEntry && isHeartbeat(item.data))
  return entry?.type === 'custom' && isHeartbeat(entry.data) ? entry.data : undefined
}

export function parseHeartbeat(args: string): Heartbeat {
  const match = intervalPattern.exec(args)
  if (!match) throw new Error('Usage: /pstack-loop <interval: 30s, 5m, 1h> <checkable exit condition>')
  const unit = match[2]
  if (unit !== 's' && unit !== 'm' && unit !== 'h') throw new Error('Invalid heartbeat unit.')
  const value = { interval: Number(match[1]) * units[unit], predicate: safeDisplay(match[3] ?? '').trim() }
  if (!isHeartbeat(value))
    throw new Error('Use a 1-second to 24-hour interval and an exit condition of at most 2000 characters.')
  return value
}

export function registerHeartbeat(pi: ExtensionAPI): void {
  let loop: Heartbeat | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  function stop() {
    clearTimeout(timer)
    timer = undefined
    loop = undefined
  }
  function schedule(ctx: ExtensionContext) {
    clearTimeout(timer)
    if (!loop) return
    timer = setTimeout(() => {
      timer = undefined
      if (!loop) return
      if (!ctx.isIdle() || ctx.hasPendingMessages()) {
        schedule(ctx)
        return
      }
      pi.sendMessage(
        {
          customType: 'pstack.heartbeat',
          content: `Pstack heartbeat. Check the operator's exit condition before taking another iteration.\n\n${loop.predicate}\n\nIf the condition is met, or an operator-only decision blocks progress, call pstack_loop_stop. Report evidence.`,
          display: true
        },
        { triggerTurn: true }
      )
    }, loop.interval)
    timer.unref()
  }
  pi.on('session_shutdown', stop)
  pi.on('session_tree', stop)
  pi.on('agent_settled', (event, ctx) => {
    if (event.aborted) stop()
    else schedule(ctx)
  })
  registerHeartbeatCommand(
    pi,
    stop,
    () => loop,
    (value, ctx) => {
      loop = value
      schedule(ctx)
    }
  )
  registerHeartbeatTools(pi, stop, (value, ctx) => {
    loop = value
    schedule(ctx)
  })
}

function registerHeartbeatTools(
  pi: ExtensionAPI,
  stop: () => void,
  start: (heartbeat: Heartbeat, ctx: ExtensionContext) => void
): void {
  pi.registerTool({
    name: 'pstack_loop_stop',
    label: 'Stop pstack heartbeat',
    description:
      'Stop the explicitly enabled heartbeat when the predicate is met or an operator-only decision is needed.',
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute() {
      stop()
      return textResult('Pstack heartbeat stopped.')
    }
  })
  // The playbooks have the agent arm its own wake mechanism, as Cursor's /loop does. It lasts while Pi is open.
  pi.registerTool({
    name: 'pstack_loop_start',
    label: 'Start pstack heartbeat',
    description:
      'Arm a heartbeat that re-prompts this session at an interval while Pi stays open, until the exit condition is met. Call pstack_loop_stop when it is.',
    parameters: Type.Object(
      {
        interval: Type.String({
          maxLength: 12,
          description: 'Seconds, minutes, or hours, such as 30s, 5m, or 1h. At most 24 hours.'
        }),
        condition: Type.String({
          minLength: 1,
          maxLength: maxPredicateLength,
          description: 'A checkable exit condition.'
        })
      },
      { additionalProperties: false }
    ),
    async execute(_id, { interval, condition }, _signal, _update, ctx) {
      if (!ctx.hasUI) throw new Error('A heartbeat needs an open interactive or RPC session.')
      const configuration = parseHeartbeat(`${interval} ${condition}`)
      pi.appendEntry(heartbeatEntry, configuration)
      start(configuration, ctx)
      return textResult(`Pstack heartbeat active every ${configuration.interval / units.s}s while Pi is open.`)
    }
  })
}

function registerHeartbeatCommand(
  pi: ExtensionAPI,
  stop: () => void,
  active: () => Heartbeat | undefined,
  start: (heartbeat: Heartbeat, ctx: ExtensionContext) => void
): void {
  pi.registerCommand('pstack-loop', {
    description:
      'Run a local heartbeat while Pi is open. Set an interval and exit condition, or use status|stop|resume.',
    handler: async (args, ctx) => {
      const input = args.trim()
      if (!input || input === 'status') {
        const loop = active()
        report(
          pi,
          ctx,
          loop ? `Pstack heartbeat active every ${loop.interval / units.s}s.` : 'Pstack heartbeat is stopped.'
        )
        return
      }
      if (input === 'stop') {
        stop()
        report(pi, ctx, 'Pstack heartbeat stopped.')
        return
      }
      if (!ctx.hasUI || !ctx.isIdle()) throw new Error('Start a heartbeat in an idle interactive or RPC session.')
      const configuration = input === 'resume' ? savedHeartbeat(ctx) : parseHeartbeat(input)
      if (!configuration) throw new Error('There is no saved heartbeat on this branch.')
      pi.appendEntry(heartbeatEntry, configuration)
      start(configuration, ctx)
      report(pi, ctx, `Pstack heartbeat active every ${configuration.interval / units.s}s while Pi is open.`)
    }
  })
}
