import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'

import { stripTerminalSequences } from '@earendil-works/pi-tui'

import { piCommand } from '../jobs/pi-command.ts'
import { isBennyRun } from '../lib/jobs.ts'
import { addUsage, emptyUsage, type WorkerUsage } from '../lib/usage.ts'
import { isRecord } from '../lib/validation.ts'
import { guardSupported } from './worker-lease.mjs'

export interface WorkerActivity {
  tool: string | null
  preview: string
}

type WorkerTermination = { status: 'stopped'; reason: 'cancelled' | 'timeout' } | { status: 'failed'; reason: string }

export type WorkerRunOutcome = ({ status: 'success' } | WorkerTermination) & {
  report: string
  diagnostics: string
  usage: WorkerUsage
}

interface WorkerProcessOptions {
  bin: string
  args: string[]
  cwd: string
  expectedModel?: string
  expectedThinking?: string
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
  /**
   * Where the worker's process-guard lease and terminal receipt are recorded, normally its batch directory. Given this,
   * the worker runs under a guard that cancels its process group if this process dies; later sessions read the
   * receipt to know that no writer remains. Without it, or on an OS without process groups, the worker runs unguarded.
   */
  lease?: { dir: string; id: string } | undefined
  onActivity?: ((activity: WorkerActivity) => void) | undefined
  env?: NodeJS.ProcessEnv | undefined
  input?: string | undefined
  onRecord?: ((record: Record<string, unknown>) => string | undefined) | undefined
}

const RECORD_LIMIT = 4_194_304
const REPORT_LIMIT = 65_536
const DIAGNOSTIC_LIMIT = 16_384
const PREVIEW_LIMIT = 240
const TOOL_LABEL_LIMIT = 80
const UPDATE_INTERVAL_MS = 150
const PIPE_IDLE_MS = 1000
const TERM_GRACE_MS = 2000
const LINE_FEED = 10
/** How long the guard gets to confirm a SIGKILL before this process signals what it launched itself. */
const REAP_MS = 2000
const guardScript = fileURLToPath(new URL('./worker-guard.mjs', import.meta.url))
const REPORT_NOTICE = '\n[Report truncated. Read the saved Pi session for the full message.]'

type GuardEvent =
  | { type: 'launched'; pgid: number }
  | { type: 'leader-exit' }
  | { type: 'launch-failed' }
  | { type: 'stuck' }
  | { type: 'settled'; code: number | null; signal: string | null }

/** The guard is this process's own child, but its messages cross a process boundary, so they are validated. */
function guardEvent(value: unknown): GuardEvent | undefined {
  if (!isRecord(value)) return undefined
  switch (value.type) {
    case 'launched':
      return typeof value.pgid === 'number' ? { type: 'launched', pgid: value.pgid } : undefined
    case 'leader-exit':
    case 'launch-failed':
    case 'stuck':
      return { type: value.type }
    case 'settled':
      return {
        type: 'settled',
        code: typeof value.code === 'number' ? value.code : null,
        signal: typeof value.signal === 'string' ? value.signal : null
      }
    default:
      return undefined
  }
}

const ignoreSendError = () => undefined

function safePreview(value: string) {
  return stripTerminalSequences(value.slice(-2 * PREVIEW_LIMIT))
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .slice(-PREVIEW_LIMIT)
}

class WorkerStream {
  readonly options: WorkerProcessOptions
  readonly resolve: (outcome: WorkerRunOutcome) => void
  readonly child: ChildProcess
  readonly stdout = new StringDecoder('utf8')
  readonly stderr = new StringDecoder('utf8')
  readonly onAbort: () => void
  readonly guarded: boolean
  report = ''
  diagnostics = ''
  usage = emptyUsage()
  finalReason: string | undefined = undefined
  runState: 'running' | 'settled' | 'aborted' = 'running'
  termination: WorkerTermination | undefined = undefined
  buffer = ''
  recordBytes: number = 0
  tool: string | null = null
  preview = ''
  lastUpdate = -Infinity
  updateTimer: ReturnType<typeof setTimeout> | undefined = undefined
  killTimer: ReturnType<typeof setTimeout> | undefined = undefined
  drainTimer: ReturnType<typeof setTimeout> | undefined = undefined
  deadline: ReturnType<typeof setTimeout> | undefined = undefined
  reapTimer: ReturnType<typeof setTimeout> | undefined = undefined
  /** The process group the guard reported launching; the only group this process may signal itself. */
  group: number | undefined = undefined
  /** The worker's own exit as the guard saw it, sent only once the group was empty and the receipt was written. */
  exit: { code: number | null; signal: string | null } | undefined = undefined

  constructor(
    options: WorkerProcessOptions,
    resolve: (outcome: WorkerRunOutcome) => void,
    child: ChildProcess,
    guarded: boolean
  ) {
    this.options = options
    this.resolve = resolve
    this.child = child
    this.guarded = guarded
    this.onAbort = () => this.terminate({ status: 'stopped', reason: 'cancelled' })
  }

  kill(signal: NodeJS.Signals) {
    if (this.guarded) {
      this.askGuard(signal)
      return
    }
    try {
      if (process.platform !== 'win32' && this.child.pid) process.kill(-this.child.pid, signal)
      else this.child.kill(signal)
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ESRCH')
        this.termination ??= { status: 'failed', reason: 'could not signal worker' }
    }
  }

  askGuard(signal: NodeJS.Signals) {
    if (this.child.connected) this.child.send({ type: signal === 'SIGTERM' ? 'term' : 'kill' }, ignoreSendError)
    else this.reap()
  }

  /** The guard cannot confirm, so signal only what this process launched: the guard and the group it reported. */
  reap() {
    this.child.kill('SIGKILL')
    if (this.group === undefined) return
    try {
      process.kill(-this.group, 'SIGKILL')
    } catch (error) {
      // macOS answers EPERM, not ESRCH, for a group whose only members are zombies waiting to be reaped.
      if (!isRecord(error) || (error.code !== 'ESRCH' && error.code !== 'EPERM'))
        this.termination ??= { status: 'failed', reason: 'could not signal worker' }
    }
  }

  guardMessage(value: unknown) {
    const event = guardEvent(value)
    if (!event) return
    if (event.type === 'launched') this.group = event.pgid
    else if (event.type === 'leader-exit') this.handleExit()
    else if (event.type === 'launch-failed') this.failStart()
    else if (event.type === 'stuck')
      this.termination ??= { status: 'failed', reason: 'worker did not exit after SIGKILL' }
    else this.exit = { code: event.code, signal: event.signal }
  }

  terminate(reason: WorkerTermination) {
    if (this.termination) return
    this.termination = reason
    clearTimeout(this.drainTimer)
    this.drainTimer = undefined
    this.kill('SIGTERM')
    this.killTimer = setTimeout(() => this.forceClose(), TERM_GRACE_MS)
  }

  protocolError(reason: string) {
    this.terminate({ status: 'failed', reason })
  }

  failStart() {
    this.termination ??= { status: 'failed', reason: 'could not start worker; check PSTACK_PI_BIN' }
  }

  startDeadline(timeoutMs: number | undefined) {
    if (timeoutMs === undefined) return
    this.deadline = setTimeout(() => this.terminate({ status: 'stopped', reason: 'timeout' }), timeoutMs)
  }

  publish() {
    this.updateTimer = undefined
    if (this.termination) return
    this.lastUpdate = performance.now()
    this.options.onActivity?.({ tool: this.tool, preview: this.preview })
  }

  update() {
    if (!this.options.onActivity || this.updateTimer || this.termination) return
    const wait = UPDATE_INTERVAL_MS - (performance.now() - this.lastUpdate)
    if (wait <= 0) this.publish()
    else this.updateTimer = setTimeout(() => this.publish(), wait)
  }

  recordActivity(type: string, event: Record<string, unknown>, message: unknown) {
    if (!this.options.onActivity) return
    if (type === 'message_start' && isRecord(message) && message.role === 'assistant') this.preview = ''
    if (type === 'tool_execution_start' && typeof event.toolName === 'string') {
      this.tool = safePreview(event.toolName).slice(0, TOOL_LABEL_LIMIT)
      this.update()
    }
    const delta = event.assistantMessageEvent
    if (
      type === 'message_update' &&
      isRecord(delta) &&
      delta.type === 'text_delta' &&
      typeof delta.delta === 'string'
    ) {
      this.preview = safePreview(this.preview + delta.delta.slice(-2 * PREVIEW_LIMIT))
      this.update()
    }
  }

  recordFinalMessage(message: Record<string, unknown>) {
    const expected = this.options.expectedModel
    if (expected && `${String(message.provider)}/${String(message.model)}` !== expected) {
      this.protocolError('Pi reported a different model than the worker selection')
      return
    }
    this.usage = addUsage(this.usage, message)
    this.finalReason = typeof message.stopReason === 'string' ? message.stopReason : undefined
    const content = Array.isArray(message.content) ? message.content : []
    const text = content
      .filter(isRecord)
      .filter((part) => part.type === 'text' && typeof part.text === 'string')
      .map((part) => String(part.text))
      .join('\n')
    this.report = text.length > REPORT_LIMIT ? text.slice(0, REPORT_LIMIT - REPORT_NOTICE.length) + REPORT_NOTICE : text
    if (typeof message.errorMessage === 'string')
      this.diagnostics = `${this.diagnostics}\n${message.errorMessage}\n`.slice(-DIAGNOSTIC_LIMIT)
  }

  record(line: string) {
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      this.protocolError('malformed JSON record')
      return
    }
    if (!isRecord(event) || typeof event.type !== 'string') {
      this.protocolError('invalid JSON record')
      return
    }
    const refusal = this.options.onRecord?.(event)
    if (refusal !== undefined) {
      this.protocolError(refusal)
      return
    }
    const type = event.type
    const message = event.message
    const expectedThinking = this.options.expectedThinking
    if (expectedThinking) {
      const reportedThinking =
        type === 'thinking_level_changed' && typeof event.level === 'string'
          ? event.level
          : type === 'entry_appended' &&
              isRecord(event.entry) &&
              event.entry.type === 'thinking_level_change' &&
              typeof event.entry.thinkingLevel === 'string'
            ? event.entry.thinkingLevel
            : undefined
      if (reportedThinking !== undefined && reportedThinking !== expectedThinking) {
        this.protocolError('Pi reported a different thinking level than the worker selection')
        return
      }
    }
    if (type === 'agent_start') {
      this.runState = 'running'
      this.finalReason = undefined
    }
    if (type === 'agent_settled') {
      if (typeof event.aborted !== 'boolean') this.protocolError('invalid agent_settled record')
      else this.runState = event.aborted ? 'aborted' : 'settled'
    }
    this.recordActivity(type, event, message)
    if (type === 'message_end' && isRecord(message) && message.role === 'assistant') this.recordFinalMessage(message)
  }

  readStdout(chunk: Buffer) {
    this.drainTimer?.refresh()
    for (let offset = 0; offset < chunk.length && this.termination?.status !== 'failed'; ) {
      const newline = chunk.indexOf(LINE_FEED, offset)
      const end = newline === -1 ? chunk.length : newline
      this.recordBytes += end - offset
      if (this.recordBytes > RECORD_LIMIT) {
        this.protocolError('oversized JSON record')
        break
      }
      this.buffer += this.stdout.write(chunk.subarray(offset, end))
      if (newline === -1) break
      const line = (this.buffer + this.stdout.end()).replace(/\r$/, '')
      this.buffer = ''
      this.recordBytes = 0
      this.record(line)
      offset = newline + 1
    }
  }

  readStderr(chunk: Buffer) {
    this.drainTimer?.refresh()
    this.diagnostics = (this.diagnostics + this.stderr.write(chunk)).slice(-DIAGNOSTIC_LIMIT)
  }

  forceClose() {
    this.kill('SIGKILL')
    this.child.stdout?.destroy()
    this.child.stderr?.destroy()
    if (this.guarded) this.reapTimer ??= setTimeout(() => this.reap(), REAP_MS)
  }

  handleExit() {
    if (!this.termination && !this.drainTimer) this.drainTimer = setTimeout(() => this.forceClose(), PIPE_IDLE_MS)
  }

  settle(closedCode: number | null, closedSignal: string | null) {
    clearTimeout(this.deadline)
    clearTimeout(this.killTimer)
    clearTimeout(this.drainTimer)
    clearTimeout(this.updateTimer)
    clearTimeout(this.reapTimer)
    this.options.signal?.removeEventListener('abort', this.onAbort)
    if (this.child.connected) this.child.disconnect()
    this.child.stdin?.destroy()
    const { code, signal } = this.exit ?? { code: closedCode, signal: closedSignal }
    const unconfirmed = this.guarded && !this.exit
    if (unconfirmed) this.reap()
    else if (!this.guarded && (this.termination || code !== 0 || signal)) this.kill('SIGKILL')

    let reason: string | undefined
    if (unconfirmed) reason = 'worker guard exited without confirming the worker stopped'
    else if (code !== 0 || signal) reason = `worker exited (${signal ?? code})`
    else if (this.recordBytes) reason = 'incomplete JSON record'
    else if (this.runState === 'aborted' || this.finalReason === 'aborted') reason = 'worker aborted'
    else if (this.runState !== 'settled' || !this.finalReason)
      reason = 'worker did not settle with a final assistant message'
    else if (this.finalReason === 'length') reason = 'worker reached its output token limit'
    else if (this.finalReason !== 'stop') reason = 'worker ended with an error'

    const outcome = this.termination ?? (reason ? { status: 'failed', reason } : { status: 'success' })
    const diagnostics = (this.diagnostics + this.stderr.end()).slice(-DIAGNOSTIC_LIMIT)
    this.resolve({ ...outcome, report: this.report, diagnostics, usage: this.usage })
  }
}

// The IPC channel closes on parent death. The guard owns the worker's process group.
function launch(options: WorkerProcessOptions, guarded: boolean) {
  const [file, args] = piCommand(options.bin, options.args)
  const common = {
    cwd: options.cwd,
    ...(isBennyRun() && {
      env: Object.fromEntries(
        Object.entries(process.env).filter(([name]) => {
          const key = name.toUpperCase()
          return !key.includes('SLACK') && key !== 'PSTACK_EVENT_SECRET'
        })
      )
    }),
    ...(options.env && { env: options.env })
  }
  if (!guarded || !options.lease)
    return spawn(file, args, {
      ...common,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32'
    })
  const { dir, id } = options.lease
  const guard = [guardScript, '--dir', dir, '--id', id, '--run', randomUUID(), '--', file, ...args]
  return spawn(process.execPath, guard, { ...common, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], detached: true })
}

/** Runs one Pi JSON stream. The child and all stream state belong to this invocation. */
export async function runWorkerProcess(options: WorkerProcessOptions): Promise<WorkerRunOutcome> {
  if (options.signal?.aborted)
    return { status: 'stopped', reason: 'cancelled', report: '', diagnostics: '', usage: emptyUsage() }

  return new Promise((resolve) => {
    const guarded = options.lease !== undefined && guardSupported()
    let child: ChildProcess
    try {
      child = launch(options, guarded)
    } catch {
      resolve({ status: 'failed', report: '', diagnostics: '', reason: 'could not start worker', usage: emptyUsage() })
      return
    }
    const stream = new WorkerStream(options, resolve, child, guarded)
    if (options.input !== undefined) {
      child.stdin?.on('error', () => undefined)
      child.stdin?.write(options.input)
    }
    child.stdout?.on('data', (chunk: Buffer) => stream.readStdout(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stream.readStderr(chunk))
    child.on('error', () => stream.failStart())
    child.on('message', (message) => stream.guardMessage(message))
    child.once('exit', () => stream.handleExit())
    child.once('close', (code, signal) => stream.settle(code, signal))
    if (options.signal?.aborted) stream.onAbort()
    else options.signal?.addEventListener('abort', stream.onAbort, { once: true })
    stream.startDeadline(options.timeoutMs)
  })
}
