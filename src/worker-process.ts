import { type ChildProcess, spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { StringDecoder } from 'node:string_decoder'

import { stripTerminalSequences } from '@earendil-works/pi-tui'

import { piCommand } from './jobs/pi-command.ts'
import { addUsage, emptyUsage, type WorkerUsage } from './lib/usage.ts'
import { isRecord } from './lib/validation.ts'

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
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
  onActivity?: ((activity: WorkerActivity) => void) | undefined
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
const REPORT_NOTICE = '\n[Report truncated. Read the saved Pi session for the full message.]'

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

  constructor(options: WorkerProcessOptions, resolve: (outcome: WorkerRunOutcome) => void, child: ChildProcess) {
    this.options = options
    this.resolve = resolve
    this.child = child
    this.onAbort = () => this.terminate({ status: 'stopped', reason: 'cancelled' })
  }

  kill(signal: NodeJS.Signals) {
    try {
      if (process.platform !== 'win32' && this.child.pid) process.kill(-this.child.pid, signal)
      else this.child.kill(signal)
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ESRCH')
        this.termination ??= { status: 'failed', reason: 'could not signal worker' }
    }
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
    const type = event.type
    const message = event.message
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
  }

  handleExit() {
    if (!this.termination) this.drainTimer = setTimeout(() => this.forceClose(), PIPE_IDLE_MS)
  }

  settle(code: number | null, signal: NodeJS.Signals | null) {
    clearTimeout(this.deadline)
    clearTimeout(this.killTimer)
    clearTimeout(this.drainTimer)
    clearTimeout(this.updateTimer)
    this.options.signal?.removeEventListener('abort', this.onAbort)
    if (this.termination || code !== 0 || signal) this.kill('SIGKILL')

    let reason: string | undefined
    if (code !== 0 || signal) reason = `worker exited (${signal ?? code})`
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

/** Runs one Pi JSON stream. The child and all stream state belong to this invocation. */
export async function runWorkerProcess(options: WorkerProcessOptions): Promise<WorkerRunOutcome> {
  if (options.signal?.aborted)
    return { status: 'stopped', reason: 'cancelled', report: '', diagnostics: '', usage: emptyUsage() }

  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(...piCommand(options.bin, options.args), {
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32'
      })
    } catch {
      resolve({ status: 'failed', report: '', diagnostics: '', reason: 'could not start worker', usage: emptyUsage() })
      return
    }
    const stream = new WorkerStream(options, resolve, child)
    child.stdout?.on('data', (chunk: Buffer) => stream.readStdout(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stream.readStderr(chunk))
    child.on('error', () => stream.failStart())
    child.once('exit', () => stream.handleExit())
    child.once('close', (code, signal) => stream.settle(code, signal))
    if (options.signal?.aborted) stream.onAbort()
    else options.signal?.addEventListener('abort', stream.onAbort, { once: true })
    stream.startDeadline(options.timeoutMs)
  })
}
