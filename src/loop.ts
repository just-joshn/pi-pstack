import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

export interface ParsedLoopArgs {
  readonly kind: 'stop' | 'status' | 'start'
  readonly intervalSeconds?: number
  readonly maxRuns?: number
  readonly prompt?: string
}

const MIN_INTERVAL_SECONDS = 5
const MAX_INTERVAL_SECONDS = 86_400
const DEFAULT_MAX_RUNS = 20
const MAX_RUNS_LIMIT = 1_000
const MS_PER_SECOND = 1_000
const STATUS_KEY = 'pstack-pi-adaptor:loop'
const MIN_TOKENS_WITH_MAX_RUNS = 3
const POSITIVE_INT = /^\d+$/

export function parseLoopArgs(raw: string): ParsedLoopArgs {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'status') return { kind: 'status' }
  if (trimmed === 'stop') return { kind: 'stop' }

  const tokens = trimmed.split(/\s+/)
  const first = tokens[0]
  if (!first || !POSITIVE_INT.test(first)) {
    throw new Error('Usage: /loop <intervalSeconds> [maxRuns] <prompt> | /loop stop')
  }
  const intervalSeconds = Number.parseInt(first, 10)
  if (intervalSeconds < MIN_INTERVAL_SECONDS || intervalSeconds > MAX_INTERVAL_SECONDS) {
    throw new Error(`Interval must be between ${MIN_INTERVAL_SECONDS} and ${MAX_INTERVAL_SECONDS} seconds.`)
  }

  const second = tokens[1]
  const hasMaxRuns = second !== undefined && POSITIVE_INT.test(second) && tokens.length >= MIN_TOKENS_WITH_MAX_RUNS
  const maxRuns = hasMaxRuns ? Number.parseInt(second, 10) : DEFAULT_MAX_RUNS
  if (maxRuns < 1 || maxRuns > MAX_RUNS_LIMIT) {
    throw new Error(`maxRuns must be between 1 and ${MAX_RUNS_LIMIT}.`)
  }

  const prompt = tokens
    .slice(hasMaxRuns ? 2 : 1)
    .join(' ')
    .trim()
  if (!prompt) {
    throw new Error('Loop prompt is required.')
  }
  return { kind: 'start', intervalSeconds, maxRuns, prompt }
}

export function registerLoopCommand(pi: ExtensionAPI): void {
  let timer: ReturnType<typeof setInterval> | undefined
  let remaining = 0

  const stopLoop = (ctx?: ExtensionContext) => {
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
    remaining = 0
    if (ctx?.hasUI) {
      ctx.ui.setStatus(STATUS_KEY, undefined)
    }
  }

  pi.on('session_shutdown', async (_event, ctx) => stopLoop(ctx))
  pi.on('session_start', async (_event, ctx) => stopLoop(ctx))

  pi.registerCommand('loop', {
    description: 'Schedule a recurring follow-up prompt: /loop <seconds> [maxRuns] <prompt> or /loop stop',
    handler: async (args, ctx) => {
      const parsed = parseLoopArgs(args)
      if (parsed.kind === 'stop') {
        stopLoop(ctx)
        if (ctx.hasUI) ctx.ui.notify('Loop stopped.', 'info')
        return
      }
      if (parsed.kind === 'status') {
        if (ctx.hasUI) ctx.ui.notify(timer ? `Loop active (${remaining} runs remaining).` : 'No active loop.', 'info')
        return
      }
      stopLoop(ctx)
      const intervalSeconds = parsed.intervalSeconds ?? MIN_INTERVAL_SECONDS
      const maxRuns = parsed.maxRuns ?? DEFAULT_MAX_RUNS
      const prompt = parsed.prompt ?? ''
      remaining = maxRuns
      if (ctx.hasUI) {
        ctx.ui.setStatus(STATUS_KEY, `loop ${intervalSeconds}s (${remaining} left)`)
        ctx.ui.notify(`Loop started: every ${intervalSeconds}s, up to ${maxRuns} runs.`, 'info')
      }
      timer = setInterval(() => {
        if (remaining <= 0) {
          stopLoop(ctx)
          return
        }
        remaining -= 1
        pi.sendUserMessage(prompt, { deliverAs: 'followUp' })
        if (remaining <= 0) {
          stopLoop(ctx)
        } else if (ctx.hasUI) {
          ctx.ui.setStatus(STATUS_KEY, `loop ${intervalSeconds}s (${remaining} left)`)
        }
      }, intervalSeconds * MS_PER_SECOND)
    }
  })
}
