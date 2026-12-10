import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

export type LoopCommand =
  | { readonly kind: 'status' }
  | { readonly kind: 'stop' }
  | { readonly kind: 'interval'; readonly intervalSeconds: number; readonly maxRuns: number; readonly prompt: string }
  | { readonly kind: 'self-paced'; readonly maxRuns: number; readonly prompt: string }

const UNIT_SECONDS: Readonly<Record<string, number>> = { s: 1, m: 60, h: 3_600, d: 86_400 }
const INTERVAL = /^(\d+)([smhd])$/
const MIN_INTERVAL_SECONDS = 5
const MAX_INTERVAL_SECONDS = 86_400
export const DEFAULT_MAX_RUNS = 20
const MAX_RUNS_LIMIT = 1_000
const MS_PER_SECOND = 1_000
const STATUS_KEY = 'pstack:loop'
const POSITIVE_INT = /^\d+$/
const USAGE = 'Usage: /loop <interval> [maxRuns] [prompt] | /loop <prompt> | /loop stop (interval: 90s, 30m, 1h, 1d)'
/** `/loop 1h` alone, as autopilot-full arms it, wakes the agent to re-check its current work. */
export const HEARTBEAT_PROMPT =
  'Loop heartbeat: re-check the current task against its finish condition and continue the work that is left.'
export const LOOP_DONE = 'LOOP DONE'

function parseInterval(token: string): number | undefined {
  const match = token.match(INTERVAL)
  if (!match?.[1]) return undefined
  const factor = UNIT_SECONDS[match[2] ?? ''] ?? 1
  return Number.parseInt(match[1], 10) * factor
}

function parseMaxRuns(tokens: readonly string[]): { maxRuns: number; rest: readonly string[] } {
  const [first, ...rest] = tokens
  if (first === undefined || !POSITIVE_INT.test(first)) {
    return { maxRuns: DEFAULT_MAX_RUNS, rest: tokens }
  }
  const maxRuns = Number.parseInt(first, 10)
  if (maxRuns < 1 || maxRuns > MAX_RUNS_LIMIT) throw new Error(`maxRuns must be between 1 and ${MAX_RUNS_LIMIT}.`)
  return { maxRuns, rest }
}

/**
 * Cursor's `/loop` either wakes on a heartbeat (`/loop 1h <prompt>`) or keeps the agent working until its finish
 * condition holds (`/loop until done`). Both forms are bounded by maxRuns.
 */
export function parseLoopArgs(raw: string): LoopCommand {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'status') return { kind: 'status' }
  if (trimmed === 'stop') return { kind: 'stop' }
  const [first = '', ...after] = trimmed.split(/\s+/)
  const intervalSeconds = parseInterval(first)
  if (intervalSeconds === undefined) return { kind: 'self-paced', maxRuns: DEFAULT_MAX_RUNS, prompt: trimmed }
  if (intervalSeconds < MIN_INTERVAL_SECONDS || intervalSeconds > MAX_INTERVAL_SECONDS) {
    throw new Error(`Interval must be between ${MIN_INTERVAL_SECONDS}s and 1d. ${USAGE}`)
  }
  const { maxRuns, rest } = parseMaxRuns(after)
  const prompt = rest.join(' ').trim() || HEARTBEAT_PROMPT
  return { kind: 'interval', intervalSeconds, maxRuns, prompt }
}

export function selfPacedPrompt(prompt: string): string {
  return `${prompt}\n\n(/loop) Keep working toward this. When the finish condition holds, end your reply with a line that reads exactly ${LOOP_DONE}.`
}

/** Only the reply's last non-blank line counts, so quoting the marker mid-reply does not end the loop. */
export function isLoopDone(reply: string): boolean {
  const lines = reply.split('\n').filter((line) => line.trim() !== '')
  return lines.at(-1)?.trim() === LOOP_DONE
}

export function lastAssistantText(ctx: ExtensionContext): string {
  const branch = ctx.sessionManager.getBranch()
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const entry = branch[i]
    if (entry?.type !== 'message' || entry.message.role !== 'assistant') continue
    return entry.message.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n')
  }
  return ''
}

interface ActiveLoop {
  readonly command: Extract<LoopCommand, { kind: 'interval' | 'self-paced' }>
  remaining: number
  timer?: ReturnType<typeof setInterval>
}

export function registerLoopCommand(pi: ExtensionAPI): void {
  let active: ActiveLoop | undefined

  const show = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return
    ctx.ui.setStatus(STATUS_KEY, active ? `loop (${active.remaining} left)` : undefined)
  }
  const stop = (ctx: ExtensionContext) => {
    if (active?.timer) clearInterval(active.timer)
    active = undefined
    show(ctx)
  }
  const fire = (ctx: ExtensionContext, text: string) => {
    if (!active) return
    active.remaining -= 1
    // Expanding lets a loop prompt be a command or skill (`/loop 30m /skill:why …`), as Cursor's and Claude Code's /loop allow.
    pi.sendUserMessage(text, { expandPromptTemplates: true, ...(ctx.isIdle() ? {} : { deliverAs: 'followUp' }) })
    if (active.remaining <= 0) stop(ctx)
    else show(ctx)
  }

  pi.on('session_shutdown', async (_event, ctx) => stop(ctx))
  pi.on('agent_settled', async (event, ctx) => {
    if (active?.command.kind !== 'self-paced') return
    const finished = lastAssistantText(ctx)
      .split('\n')
      .some((line) => line.trim() === LOOP_DONE)
    if (event.aborted || finished) {
      if (ctx.hasUI) ctx.ui.notify(event.aborted ? 'Loop stopped: run aborted.' : 'Loop finished.', 'info')
      stop(ctx)
      return
    }
    fire(ctx, selfPacedPrompt(active.command.prompt))
  })

  pi.registerCommand('loop', {
    description: 'Repeat a prompt: /loop <90s|30m|1h> [maxRuns] <prompt>, /loop <prompt> until done, or /loop stop',
    handler: async (args, ctx) => {
      const command = parseLoopArgs(args)
      if (command.kind === 'stop' || command.kind === 'status') {
        if (command.kind === 'stop') stop(ctx)
        if (ctx.hasUI)
          ctx.ui.notify(active ? `Loop active (${active.remaining} runs left).` : 'No active loop.', 'info')
        return
      }
      stop(ctx)
      active = { command, remaining: command.maxRuns }
      if (command.kind === 'self-paced') {
        fire(ctx, selfPacedPrompt(command.prompt))
        return
      }
      active.timer = setInterval(() => {
        // A heartbeat that lands mid-run is dropped rather than queued, so ticks never pile up behind work.
        if (ctx.isIdle()) fire(ctx, command.prompt)
      }, command.intervalSeconds * MS_PER_SECOND)
      show(ctx)
    }
  })
}
