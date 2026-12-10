import { type ChildProcess, spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { existsSync } from 'node:fs'
import { basename } from 'node:path'
import type { ThinkingLevel } from '@earendil-works/pi-agent-core'
import type { Usage } from '@earendil-works/pi-ai'
import { getReadonlyGatePath } from './paths.ts'
import { READONLY_TOOLS } from './readonly-gate.ts'

/** Set in every child's environment. The extension reads it to withhold delegation tools from subagents. */
export const SUBAGENT_ENV = 'PI_PSTACK_SUBAGENT'
/** Test seam: run a specific Pi entry point instead of the parent's own. */
export const PI_BIN_ENV = 'PI_PSTACK_PI_BIN'
const MAX_TEXT_CHARS = 200_000
const MAX_STDERR_CHARS = 16_384
const MAX_USAGES = 1_000
const KILL_GRACE_MS = 3_000

export interface ChildSpec {
  readonly brief: string
  readonly cwd: string
  readonly sessionDir: string
  readonly sessionId: string
  readonly forkFrom?: string
  readonly readonly: boolean
  /** The parent's project-trust decision, passed on so a child neither loads nor skips more than its parent. */
  readonly trusted: boolean
  readonly model?: string
  readonly thinking?: ThinkingLevel
  readonly systemPrompt: string
}

export interface ChildUsage {
  readonly provider: string
  readonly model: string
  readonly usage: Usage
}

export interface ChildRunResult {
  readonly exitCode: number | null
  readonly finalText: string
  readonly errorMessage?: string
  readonly stderr: string
  readonly usages: readonly ChildUsage[]
  readonly aborted: boolean
  readonly timedOut: boolean
}

/**
 * Read-only children get the read tools plus `bash`, no MCP (`--tools` alone keeps MCP tools callable,
 * docs/cli.md#mcp-tools, and Cursor's readonly mode strips MCP too), and the gate extension that blocks any other
 * tool and any bash command it cannot prove read-only.
 */
export function buildChildArgs(spec: ChildSpec): string[] {
  const args = ['--mode', 'json', '-p', '--session-dir', spec.sessionDir, '--session-id', spec.sessionId]
  if (spec.forkFrom) args.push('--fork', spec.forkFrom)
  args.push(spec.trusted ? '--approve' : '--no-approve')
  if (spec.readonly) {
    args.push('--tools', READONLY_TOOLS.join(','), '--no-mcp', '--exclude-tools', 'mcp__*', '-e', getReadonlyGatePath())
  }
  if (spec.model) args.push('--model', spec.model)
  if (spec.thinking) args.push('--thinking', spec.thinking)
  args.push('--append-system-prompt', spec.systemPrompt)
  return args
}

/** Same resolution as Pi's official subagent example, so a child runs the parent's own Pi build. */
export function getPiInvocation(args: readonly string[]): { command: string; args: string[] } {
  const override = process.env[PI_BIN_ENV]?.trim()
  if (override) {
    return /\.(?:mjs|cjs|js|ts)$/i.test(override)
      ? { command: process.execPath, args: [override, ...args] }
      : { command: override, args: [...args] }
  }
  const script = process.argv[1]
  const bunVirtual = script?.startsWith('/$bunfs/root/') || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script ?? '')
  if (script && !bunVirtual && existsSync(script)) return { command: process.execPath, args: [script, ...args] }
  const runtime = basename(process.execPath).toLowerCase()
  if (!/^(node|bun)(\.exe)?$/.test(runtime)) return { command: process.execPath, args: [...args] }
  return { command: 'pi', args: [...args] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export interface AssistantEnd {
  readonly text: string
  readonly stopReason?: string
  readonly errorMessage?: string
  readonly usage?: ChildUsage
}

function num(record: Record<string, unknown>, key: string): number {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function readUsage(message: Record<string, unknown>): ChildUsage | undefined {
  const { provider, model, usage } = message
  if (typeof provider !== 'string' || typeof model !== 'string' || !isRecord(usage)) return undefined
  const cost = isRecord(usage.cost) ? usage.cost : {}
  return {
    provider,
    model,
    usage: {
      input: num(usage, 'input'),
      output: num(usage, 'output'),
      cacheRead: num(usage, 'cacheRead'),
      cacheWrite: num(usage, 'cacheWrite'),
      totalTokens: num(usage, 'totalTokens'),
      cost: {
        input: num(cost, 'input'),
        output: num(cost, 'output'),
        cacheRead: num(cost, 'cacheRead'),
        cacheWrite: num(cost, 'cacheWrite'),
        total: num(cost, 'total')
      }
    }
  }
}

/** Parses one JSONL record. Only `message_end` carries the authoritative final message (docs/json.md). */
export function parseAssistantEnd(line: string): AssistantEnd | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || parsed.type !== 'message_end' || !isRecord(parsed.message)) return undefined
  const message = parsed.message
  if (message.role !== 'assistant' || !Array.isArray(message.content)) return undefined
  const text = message.content
    .filter((part): part is { type: 'text'; text: string } => isRecord(part) && part.type === 'text')
    .map((part) => part.text)
    .join('\n')
  const usage = readUsage(message)
  return {
    text,
    ...(typeof message.stopReason === 'string' ? { stopReason: message.stopReason } : {}),
    ...(typeof message.errorMessage === 'string' ? { errorMessage: message.errorMessage } : {}),
    ...(usage ? { usage } : {})
  }
}

/** POSIX children lead their own process group, so a stop reaches tools they started (bash, servers) too. */
const OWN_GROUP = process.platform !== 'win32'
const DRAIN_MS = 2_000
const MESSAGE_END_PREFIX = '{"type":"message_end"'

function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (OWN_GROUP && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // The group is already gone; fall through to the direct child.
    }
  }
  child.kill(signal)
}

/** Sends SIGTERM, then SIGKILL after a grace period. The caller clears the returned timer once the run settles. */
function terminate(child: ChildProcess): ReturnType<typeof setTimeout> | undefined {
  if (child.exitCode !== null || child.signalCode !== null) return undefined
  signalTree(child, 'SIGTERM')
  return setTimeout(() => signalTree(child, 'SIGKILL'), KILL_GRACE_MS)
}

/**
 * Splits on LF only, as docs/json.md requires; `readline` would also split on U+2028 inside strings. A record longer
 * than the cap is dropped and reported by its first characters, so the caller can tell which record it lost.
 */
export function createLineSplitter(
  onLine: (line: string) => void,
  onOverflow: (prefix: string) => void = () => undefined
): (chunk: string) => void {
  let pending = ''
  return (chunk) => {
    pending += chunk
    let newline = pending.indexOf('\n')
    while (newline !== -1) {
      onLine(pending.slice(0, newline).replace(/\r$/, ''))
      pending = pending.slice(newline + 1)
      newline = pending.indexOf('\n')
    }
    if (pending.length > MAX_TEXT_CHARS * 2) {
      onOverflow(pending.slice(0, MESSAGE_END_PREFIX.length))
      pending = ''
    }
  }
}

/** Accumulates one child's result from its event stream. */
class RunCollector {
  finalText = ''
  errorMessage: string | undefined
  stderr = ''
  readonly usages: ChildUsage[] = []
  aborted: boolean = false
  timedOut: boolean = false
  private sawEnd: boolean = false
  private lostEnd: boolean = false

  appendStderr(chunk: string): void {
    this.stderr = (this.stderr + chunk).slice(-MAX_STDERR_CHARS)
  }

  add(end: AssistantEnd, onText?: (text: string) => void): void {
    this.sawEnd = true
    this.lostEnd = false
    if (end.usage && this.usages.length < MAX_USAGES) this.usages.push(end.usage)
    if (end.stopReason === 'error' || end.stopReason === 'aborted') {
      this.errorMessage = end.errorMessage ?? `Subagent stopped: ${end.stopReason}`
      return
    }
    if (!end.text) return
    this.finalText = end.text.slice(0, MAX_TEXT_CHARS)
    this.errorMessage = undefined
    onText?.(this.finalText)
  }

  overflow(prefix: string): void {
    if (prefix === MESSAGE_END_PREFIX) this.lostEnd = true
  }

  /** A clean exit still fails when no final message was read, so success is never inferred from the exit code. */
  private missingEnd(exitCode: number | null): string | undefined {
    if (exitCode !== 0 || this.aborted || this.timedOut) return undefined
    if (this.lostEnd) return "The subagent's last message was too large to read here. Read its transcript."
    return this.sawEnd ? undefined : 'The subagent exited without a final message.'
  }

  result(exitCode: number | null): ChildRunResult {
    const { finalText, usages, aborted, timedOut } = this
    const errorMessage = this.missingEnd(exitCode) ?? this.errorMessage
    return {
      exitCode,
      finalText,
      stderr: this.stderr.trim(),
      usages,
      aborted,
      timedOut,
      ...(errorMessage ? { errorMessage } : {})
    }
  }
}

export interface RunOptions {
  readonly timeoutMs: number
  readonly signal: AbortSignal
  readonly onText?: (text: string) => void
}

function startChild(spec: ChildSpec): ChildProcess & { stdin: Writable; stdout: Readable; stderr: Readable } {
  const { command, args } = getPiInvocation(buildChildArgs(spec))
  return spawn(command, args, {
    cwd: spec.cwd,
    // The full environment is passed on purpose: provider credentials and Pi settings live there, as they do
    // for an in-process Claude Code subagent.
    env: { ...process.env, [SUBAGENT_ENV]: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    detached: OWN_GROUP
  })
}

function watchStreams(child: ReturnType<typeof startChild>, state: RunCollector, onText?: (text: string) => void) {
  const feed = createLineSplitter(
    (line) => {
      const end = parseAssistantEnd(line)
      if (end) state.add(end, onText)
    },
    (prefix) => state.overflow(prefix)
  )
  child.stdout.setEncoding('utf8').on('data', feed)
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => state.appendStderr(chunk))
  child.stdin.on('error', () => undefined)
}

export function runPiChild(spec: ChildSpec, options: RunOptions): Promise<ChildRunResult> {
  const child = startChild(spec)
  const state = new RunCollector()
  watchStreams(child, state, options.onText)
  child.stdin.end(spec.brief)
  return new Promise<ChildRunResult>((resolve, reject) => {
    let drain: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined
    let exited = false
    // A stop that lands after the child exited (during the drain) changes nothing, so it must not relabel the run.
    const onAbort = () => {
      if (exited) return
      state.aborted = true
      killTimer = terminate(child)
    }
    const timeout = setTimeout(() => {
      if (exited) return
      state.timedOut = true
      killTimer = terminate(child)
    }, options.timeoutMs)
    // Clearing the SIGKILL timer matters: once the group is gone its PID can be reused by an unrelated process.
    const cleanup = () => {
      clearTimeout(timeout)
      clearTimeout(drain)
      clearTimeout(killTimer)
      options.signal.removeEventListener('abort', onAbort)
    }
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
    child.on('error', (error) => {
      cleanup()
      reject(error)
    })
    // A descendant can hold stdout open after Pi exits. Wait briefly for the stream, then stop the whole group.
    child.on('exit', (exitCode) => {
      exited = true
      drain = setTimeout(() => {
        signalTree(child, 'SIGKILL')
        child.stdout.destroy()
        child.stderr.destroy()
        cleanup()
        resolve(state.result(exitCode))
      }, DRAIN_MS)
    })
    child.on('close', (exitCode) => {
      cleanup()
      resolve(state.result(exitCode))
    })
  })
}
