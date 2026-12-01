import { type ChildProcess, spawn } from 'node:child_process'
import { appendFile } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'

import { sanitizeTerminal } from '../lib/text.ts'
import { errorMessage, isRecord } from '../lib/validation.ts'
import { fail } from './support.ts'
import { signalGroup } from './worker-lease.mjs'

export const COMMON_ENV_ALLOWLIST = [
  'PATH',
  'SystemRoot',
  'TEMP',
  'USERPROFILE',
  'LOCALAPPDATA',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS'
] as const

export function filteredEnv(
  extraAllowlist: readonly string[],
  forced: readonly (readonly [string, string])[],
  source: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = Object.fromEntries(forced)
  for (const name of [...COMMON_ENV_ALLOWLIST, ...extraAllowlist]) {
    const value = source[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

const TERM_GRACE_MS = 2000
const PIPE_IDLE_MS = 1000
const LINE_LIMIT = 262_144
const EVIDENCE_LIMIT = 2_097_152
const STDERR_LIMIT = 2048
const PRIVATE_FILE_MODE = 0o600
const LINE_FEED = '\n'

const SECRET = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g

export const redact = (value: string) => value.replace(SECRET, '[redacted]')

export type Termination = { status: 'cancelled' | 'timeout' } | { status: 'failed'; reason: string }
export type WatcherExit<Done extends { status: string }> = (Termination | Done) & { stderr: string }

export interface Protocol<Done extends { status: string }> {
  line(line: string): void
  chunk?(): void
  end(code: number | null, signal: NodeJS.Signals | null, pending: string): Termination | Done
}

export interface WatcherRun<Done extends { status: string }> {
  executable: string
  argv: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  hardTimeoutMs: number
  redact: (value: string) => string
  protocol: Protocol<Done>
}

class WatcherStream<Done extends { status: string }> {
  readonly run: WatcherRun<Done>
  readonly child: ChildProcess
  readonly resolve: (exit: WatcherExit<Done>) => void
  readonly stdout = new StringDecoder('utf8')
  readonly stderr = new StringDecoder('utf8')
  readonly onAbort = () => this.terminate({ status: 'cancelled' })
  buffer = ''
  errors = ''
  termination: Termination | undefined = undefined
  killTimer: ReturnType<typeof setTimeout> | undefined = undefined
  drainTimer: ReturnType<typeof setTimeout> | undefined = undefined
  deadline: ReturnType<typeof setTimeout> | undefined = undefined

  constructor(run: WatcherRun<Done>, child: ChildProcess, resolve: (exit: WatcherExit<Done>) => void) {
    this.run = run
    this.child = child
    this.resolve = resolve
  }

  start() {
    const { child, run } = this
    child.stdout?.on('data', (chunk: Buffer) => this.readStdout(chunk))
    child.stderr?.on('data', (chunk: Buffer) => this.readStderr(chunk))
    child.on('error', (error) =>
      this.terminate({ status: 'failed', reason: `could not start watcher: ${error.message}` })
    )
    child.once('exit', () => {
      if (!this.termination) this.drainTimer = setTimeout(() => this.forceClose(), PIPE_IDLE_MS)
    })
    child.once('close', (code, signal) => this.settle(code, signal))
    run.signal.addEventListener('abort', this.onAbort, { once: true })
    this.deadline = setTimeout(() => this.terminate({ status: 'timeout' }), run.hardTimeoutMs)
  }

  kill(signal: NodeJS.Signals) {
    if (process.platform !== 'win32' && this.child.pid) {
      if (signalGroup(this.child.pid, signal) !== undefined)
        this.termination ??= { status: 'failed', reason: 'could not signal the watcher' }
      return
    }
    try {
      this.child.kill(signal)
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ESRCH')
        this.termination ??= { status: 'failed', reason: 'could not signal the watcher' }
    }
  }

  forceClose() {
    this.kill('SIGKILL')
    this.child.stdout?.destroy()
    this.child.stderr?.destroy()
  }

  terminate(reason: Termination) {
    if (this.termination) return
    this.termination = reason
    clearTimeout(this.drainTimer)
    this.kill('SIGTERM')
    this.killTimer = setTimeout(() => this.forceClose(), TERM_GRACE_MS)
  }

  protect(action: () => void) {
    try {
      action()
    } catch (error) {
      this.terminate({ status: 'failed', reason: `invalid watcher output: ${errorMessage(error)}` })
    }
  }

  accept(line: string) {
    if (this.termination) return
    this.protect(() => {
      if (Buffer.byteLength(line) > LINE_LIMIT) fail('oversized watcher output line')
      this.run.protocol.line(this.run.redact(line))
    })
  }

  readStdout(chunk: Buffer) {
    this.drainTimer?.refresh()
    this.buffer += this.stdout.write(chunk)
    for (
      let end = this.buffer.indexOf(LINE_FEED);
      end !== -1 && !this.termination;
      end = this.buffer.indexOf(LINE_FEED)
    ) {
      const line = this.buffer.slice(0, end).replace(/\r$/, '')
      this.buffer = this.buffer.slice(end + 1)
      this.accept(line)
    }
    if (this.buffer.length > LINE_LIMIT) this.terminate({ status: 'failed', reason: 'oversized watcher output line' })
    if (!this.termination) this.protect(() => this.run.protocol.chunk?.())
  }

  readStderr(chunk: Buffer) {
    this.drainTimer?.refresh()
    this.errors = (this.errors + this.stderr.write(chunk)).slice(-STDERR_LIMIT)
  }

  ended(code: number | null, signal: NodeJS.Signals | null): Termination | Done {
    if (this.termination) return this.termination
    return this.run.protocol.end(code, signal, this.buffer + this.stdout.end())
  }

  settle(code: number | null, signal: NodeJS.Signals | null) {
    clearTimeout(this.deadline)
    clearTimeout(this.killTimer)
    clearTimeout(this.drainTimer)
    this.run.signal.removeEventListener('abort', this.onAbort)
    if (this.termination || code !== 0 || signal) this.kill('SIGKILL')
    const stderr = this.run.redact(sanitizeTerminal(this.errors + this.stderr.end(), STDERR_LIMIT)).trim()
    this.resolve({ ...this.ended(code, signal), stderr })
  }
}

export function runWatcher<Done extends { status: string }>(run: WatcherRun<Done>): Promise<WatcherExit<Done>> {
  if (run.signal.aborted) return Promise.resolve({ status: 'cancelled', stderr: '' })
  return new Promise((resolve) => {
    try {
      const child = spawn(run.executable, run.argv, {
        cwd: run.cwd,
        env: run.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32'
      })
      new WatcherStream(run, child, resolve).start()
    } catch (error) {
      resolve({ status: 'failed', reason: `could not start watcher: ${errorMessage(error)}`, stderr: '' })
    }
  })
}

export function evidenceLog(path: string) {
  let bytes = 0
  let dropped = 0
  let failure: string | undefined
  let chain = Promise.resolve()
  return {
    append(line: string, terminal: boolean) {
      const size = Buffer.byteLength(line) + 1
      if (!terminal && bytes + size > EVIDENCE_LIMIT) {
        dropped += 1
        return
      }
      bytes += size
      chain = chain
        .then(() => appendFile(path, `${line}${LINE_FEED}`, { mode: PRIVATE_FILE_MODE }))
        .catch((error: unknown) => {
          failure ??= errorMessage(error)
        })
    },
    async finish() {
      await chain
      return { dropped, failure }
    }
  }
}

export type EvidenceLog = ReturnType<typeof evidenceLog>
