import { type ChildProcessWithoutNullStreams, execFile, execFileSync, spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const PI_CLI = join(ROOT, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js')
export const FAUX_MODEL = 'pstack-faux/faux-reasoner'
const RUN_TIMEOUT_MS = 60_000
const EVENT_TIMEOUT_MS = 30_000
const BYTES_PER_MIB = 1_048_576
const MAX_OUTPUT_MIB = 16
const SCRUBBED_ENV = new Set(['PI_PSTACK_PI_BIN', 'PI_PSTACK_SUBAGENT', 'PI_CODING_AGENT_DIR'])
const OFFLINE_ENV: [string, string][] = [
  ['PI_OFFLINE', '1'],
  ['PI_SKIP_VERSION_CHECK', '1']
]

export interface Sandbox {
  readonly agentDir: string
  readonly repo: string
  /** The faux model writes each sleeping child's PID here (FAUX_PID_DIR). */
  readonly pidDir: string
  readonly cleanup: () => Promise<void>
}

/** A private agent dir that installs this checkout as a Pi package plus the faux model, and a git repo to work in. */
export async function createSandbox(packageDir: string = ROOT): Promise<Sandbox> {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'pstack-pi-e2e-')))
  const agentDir = join(base, 'agent')
  const repo = join(base, 'repo')
  const pidDir = join(base, 'pids')
  await mkdir(pidDir)
  await mkdir(join(agentDir, 'extensions'), { recursive: true })
  await copyFile(join(ROOT, 'test', 'fixtures', 'faux-provider.ts'), join(agentDir, 'extensions', 'faux-provider.ts'))
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ packages: [packageDir] }))
  await mkdir(repo)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' })
  git('init', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  await writeFile(join(repo, 'README.md'), '# fixture\n')
  git('add', 'README.md')
  git('commit', '-m', 'init')
  return { agentDir, repo, pidDir, cleanup: () => rm(base, { recursive: true, force: true }) }
}

export function piEnv(sandbox: Sandbox): NodeJS.ProcessEnv {
  const inherited = Object.entries(process.env).filter(([key]) => !SCRUBBED_ENV.has(key))
  return Object.fromEntries([...inherited, ...OFFLINE_ENV, ['FAUX_PID_DIR', sandbox.pidDir]])
}

export function runPi(
  sandbox: Sandbox,
  args: readonly string[],
  input?: string
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolvePromise) => {
    const child = execFile(
      process.execPath,
      [PI_CLI, '--agent-dir', sandbox.agentDir, '--model', FAUX_MODEL, ...args],
      { cwd: sandbox.repo, env: piEnv(sandbox), timeout: RUN_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_MIB * BYTES_PER_MIB },
      (error, stdout, stderr) => {
        const code = error && typeof error.code === 'number' ? error.code : error ? 1 : 0
        resolvePromise({ stdout, stderr, code })
      }
    )
    child.stdin?.end(input ?? '')
  })
}

export type RpcRecord = Record<string, unknown> & { type: string }

/** Minimal RPC driver per docs/rpc.md: LF-only JSONL framing, commands on stdin, records on stdout. */
export class RpcDriver {
  readonly records: RpcRecord[] = []
  private readonly child: ChildProcessWithoutNullStreams
  private readonly waiters = new Set<() => void>()
  private pending = ''

  constructor(sandbox: Sandbox, args: readonly string[] = []) {
    this.child = spawn(
      process.execPath,
      [PI_CLI, '--mode', 'rpc', '--agent-dir', sandbox.agentDir, '--model', FAUX_MODEL, ...args],
      { cwd: sandbox.repo, env: piEnv(sandbox) }
    )
    this.child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.feed(chunk))
    this.child.stderr.resume()
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  private feed(chunk: string): void {
    this.pending += chunk
    let newline = this.pending.indexOf('\n')
    while (newline !== -1) {
      const line = this.pending.slice(0, newline).replace(/\r$/, '')
      this.pending = this.pending.slice(newline + 1)
      if (line.startsWith('{')) this.records.push(JSON.parse(line))
      newline = this.pending.indexOf('\n')
    }
    for (const wake of this.waiters) wake()
  }

  send(command: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(command)}\n`)
  }

  /** Resolves with the first record at or after `from` that matches, or rejects after a bounded wait. */
  waitFor(match: (r: RpcRecord) => boolean, from = 0, timeoutMs = EVENT_TIMEOUT_MS): Promise<RpcRecord> {
    return new Promise((resolvePromise, reject) => {
      const check = () => {
        const found = this.records.slice(from).find(match)
        if (!found) return
        this.waiters.delete(check)
        clearTimeout(timer)
        resolvePromise(found)
      }
      const timer = setTimeout(() => {
        this.waiters.delete(check)
        reject(new Error(`Timed out waiting for RPC record; saw: ${this.records.map((r) => r.type).join(',')}`))
      }, timeoutMs)
      this.waiters.add(check)
      check()
    })
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null) return
    const exited = new Promise((r) => this.child.once('exit', r))
    this.child.stdin.end()
    this.child.kill('SIGTERM')
    await exited
  }
}

export function assistantTexts(records: readonly RpcRecord[]): string[] {
  return messageTexts(records, 'assistant')
}

/** Decoded text of every completed message with the given role. */
export function messageTexts(records: readonly RpcRecord[], role: 'user' | 'assistant'): string[] {
  return records.flatMap((r) => {
    if (r.type !== 'message_end') return []
    const message = r.message
    if (typeof message !== 'object' || message === null || !('role' in message) || message.role !== role) return []
    const raw = 'content' in message ? message.content : []
    if (typeof raw === 'string') return [raw]
    const content = Array.isArray(raw) ? raw : []
    return [
      content.map((p: unknown) => (typeof p === 'object' && p !== null && 'text' in p ? String(p.text) : '')).join('\n')
    ]
  })
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
