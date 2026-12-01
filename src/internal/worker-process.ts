import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'

import { piCommand } from '../jobs/pi-command.ts'
import { isBennyRun } from '../lib/jobs.ts'
import { emptyUsage } from '../lib/usage.ts'
import { isRecord } from '../lib/validation.ts'
import {
  DIAGNOSTIC_LIMIT,
  type WorkerActivity,
  WorkerEventCollector,
  type WorkerRunOutcome,
  type WorkerTermination
} from './worker-events.ts'
import { guardSupported, signalGroup } from './worker-lease.mjs'

export type { WorkerActivity, WorkerRunOutcome }

interface WorkerProcessOptions {
  bin: string
  args: string[]
  cwd: string
  expectedModel?: string
  expectedThinking?: string
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
  lease?: { dir: string; id: string } | undefined
  onActivity?: ((activity: WorkerActivity) => void) | undefined
  env?: NodeJS.ProcessEnv | undefined
  input?: string | undefined
  onRecord?: ((record: Record<string, unknown>) => string | undefined) | undefined
}

const RECORD_LIMIT = 4_194_304
const PIPE_IDLE_MS = 1000
const TERM_GRACE_MS = 2000
const LINE_FEED = 10
const REAP_MS = 2000
const guardScript = fileURLToPath(new URL('./worker-guard.mjs', import.meta.url))

type GuardEvent =
  | { type: 'launched'; pgid: number }
  | { type: 'leader-exit' }
  | { type: 'launch-failed' }
  | { type: 'stuck' }
  | { type: 'settled'; code: number | null; signal: string | null }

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

interface ProcessControl {
  signal(sig: NodeJS.Signals): void
  afterForceClose(): void
  onClose(
    closedCode: number | null,
    closedSignal: string | null,
    terminated: boolean
  ): { code: number | null; signal: string | null; unconfirmed: boolean }
  clear(): void
}

function directControl(child: ChildProcess, onSignalError: () => void): ProcessControl {
  const signal = (sig: NodeJS.Signals) => {
    if (process.platform !== 'win32' && child.pid) {
      if (signalGroup(child.pid, sig) !== undefined) onSignalError()
      return
    }
    try {
      child.kill(sig)
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ESRCH') onSignalError()
    }
  }
  return {
    signal,
    afterForceClose: () => undefined,
    onClose(code, sig, terminated) {
      if (terminated || code !== 0 || sig) signal('SIGKILL')
      return { code, signal: sig, unconfirmed: false }
    },
    clear: () => undefined
  }
}

function guardedControl(
  child: ChildProcess,
  callbacks: { onLeaderExit: () => void; onLaunchFailed: () => void; onStuck: () => void; onSignalError: () => void }
): ProcessControl {
  let group: number | undefined
  let exit: { code: number | null; signal: string | null } | undefined
  let reapTimer: ReturnType<typeof setTimeout> | undefined

  const reap = () => {
    child.kill('SIGKILL')
    if (group !== undefined && signalGroup(group, 'SIGKILL') !== undefined) callbacks.onSignalError()
  }

  child.on('message', (value) => {
    const event = guardEvent(value)
    if (!event) return
    if (event.type === 'launched') group = event.pgid
    else if (event.type === 'leader-exit') callbacks.onLeaderExit()
    else if (event.type === 'launch-failed') callbacks.onLaunchFailed()
    else if (event.type === 'stuck') callbacks.onStuck()
    else exit = { code: event.code, signal: event.signal }
  })

  return {
    signal(sig) {
      if (child.connected) child.send({ type: sig === 'SIGTERM' ? 'term' : 'kill' }, ignoreSendError)
      else reap()
    },
    afterForceClose() {
      reapTimer ??= setTimeout(reap, REAP_MS)
    },
    onClose(closedCode, closedSignal) {
      if (exit) return { ...exit, unconfirmed: false }
      reap()
      return { code: closedCode, signal: closedSignal, unconfirmed: true }
    },
    clear() {
      clearTimeout(reapTimer)
    }
  }
}

class WorkerStream {
  readonly options: WorkerProcessOptions
  readonly resolve: (outcome: WorkerRunOutcome) => void
  readonly child: ChildProcess
  readonly control: ProcessControl
  readonly collector: WorkerEventCollector
  readonly stdout = new StringDecoder('utf8')
  readonly stderr = new StringDecoder('utf8')
  readonly onAbort: () => void
  stderrText = ''
  termination: WorkerTermination | undefined = undefined
  buffer = ''
  recordBytes = 0
  killTimer: ReturnType<typeof setTimeout> | undefined = undefined
  drainTimer: ReturnType<typeof setTimeout> | undefined = undefined
  deadline: ReturnType<typeof setTimeout> | undefined = undefined

  constructor(
    options: WorkerProcessOptions,
    resolve: (outcome: WorkerRunOutcome) => void,
    child: ChildProcess,
    guarded: boolean
  ) {
    this.options = options
    this.resolve = resolve
    this.child = child
    this.collector = new WorkerEventCollector({
      expectedModel: options.expectedModel,
      expectedThinking: options.expectedThinking,
      onActivity: options.onActivity,
      onRecord: options.onRecord
    })
    const onSignalError = () => {
      this.termination ??= { status: 'failed', reason: 'could not signal worker' }
    }
    this.control = guarded
      ? guardedControl(child, {
          onLeaderExit: () => this.handleExit(),
          onLaunchFailed: () => this.failStart(),
          onStuck: () => {
            this.termination ??= { status: 'failed', reason: 'worker did not exit after SIGKILL' }
          },
          onSignalError
        })
      : directControl(child, onSignalError)
    this.onAbort = () => this.terminate({ status: 'stopped', reason: 'cancelled' })
  }

  terminate(reason: WorkerTermination) {
    if (this.termination) return
    this.termination = reason
    this.collector.stopActivity()
    clearTimeout(this.drainTimer)
    this.drainTimer = undefined
    this.control.signal('SIGTERM')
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
    const refusal = this.collector.ingest(event)
    if (refusal !== undefined) this.protocolError(refusal)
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
    this.stderrText = (this.stderrText + this.stderr.write(chunk)).slice(-DIAGNOSTIC_LIMIT)
  }

  forceClose() {
    this.control.signal('SIGKILL')
    this.child.stdout?.destroy()
    this.child.stderr?.destroy()
    this.control.afterForceClose()
  }

  handleExit() {
    if (!this.termination && !this.drainTimer) this.drainTimer = setTimeout(() => this.forceClose(), PIPE_IDLE_MS)
  }

  settle(closedCode: number | null, closedSignal: string | null) {
    clearTimeout(this.deadline)
    clearTimeout(this.killTimer)
    clearTimeout(this.drainTimer)
    this.collector.stopActivity()
    this.control.clear()
    this.options.signal?.removeEventListener('abort', this.onAbort)
    if (this.child.connected) this.child.disconnect()
    this.child.stdin?.destroy()
    const { code, signal, unconfirmed } = this.control.onClose(closedCode, closedSignal, Boolean(this.termination))

    let reason: string | undefined
    if (unconfirmed) reason = 'worker guard exited without confirming the worker stopped'
    else if (code !== 0 || signal) reason = `worker exited (${signal ?? code})`
    else if (this.recordBytes > 0) reason = 'incomplete JSON record'
    else reason = this.collector.failureReason()

    const outcome = this.termination ?? (reason ? { status: 'failed', reason } : { status: 'success' })
    const diagnostics = (this.collector.diagnostics + this.stderrText + this.stderr.end()).slice(-DIAGNOSTIC_LIMIT)
    this.resolve({ ...outcome, report: this.collector.report, diagnostics, usage: this.collector.usage })
  }
}

function workerEnv(override: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  if (!isBennyRun()) return override
  const source = override ?? process.env
  return Object.fromEntries(
    Object.entries(source).filter(([name]) => {
      const key = name.toUpperCase()
      return !key.includes('SLACK') && key !== 'PSTACK_EVENT_SECRET'
    })
  )
}

function launch(options: WorkerProcessOptions, guarded: boolean) {
  const [file, args] = piCommand(options.bin, options.args)
  const env = workerEnv(options.env)
  const common = { cwd: options.cwd, ...(env && { env }) }
  if (!guarded || !options.lease)
    return spawn(file, args, {
      ...common,
      stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32'
    })
  const { dir, id } = options.lease
  return spawn(process.execPath, [guardScript, '--dir', dir, '--id', id, '--run', randomUUID(), '--', file, ...args], {
    ...common,
    detached: true,
    stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe', 'ipc']
  })
}

export function runWorkerProcess(options: WorkerProcessOptions): Promise<WorkerRunOutcome> {
  if (options.signal?.aborted)
    return Promise.resolve({ status: 'stopped', reason: 'cancelled', report: '', diagnostics: '', usage: emptyUsage() })
  return new Promise((resolve) => {
    const guarded = Boolean(options.lease && guardSupported())
    let child: ChildProcess
    try {
      child = launch(options, guarded)
    } catch {
      resolve({
        status: 'failed',
        reason: 'could not start worker',
        report: '',
        diagnostics: '',
        usage: emptyUsage()
      })
      return
    }
    const stream = new WorkerStream(options, resolve, child, guarded)
    stream.startDeadline(options.timeoutMs)
    if (options.input !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined)
      child.stdin.write(options.input)
    }
    child.stdout?.on('data', (chunk: Buffer) => stream.readStdout(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stream.readStderr(chunk))
    child.once('exit', () => stream.handleExit())
    child.once('error', () => stream.failStart())
    child.once('close', (code, signal) => stream.settle(code, signal))
    options.signal?.addEventListener('abort', stream.onAbort, { once: true })
  })
}
