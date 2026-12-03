import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { promisify } from 'node:util'

import { createLineFraming, signalChildGroup } from '../internal/process-io.ts'
import { piCommand } from '../lib/pi-command.ts'
import { packageRoot } from '../lib/resources.ts'
import { errorMessage, isRecord, parseJson } from '../lib/validation.ts'
import { type Job, readJob } from './job-input.ts'

const git = promisify(execFile)
const GIT_FETCH_TIMEOUT_MS = 120_000
const GIT_LOCAL_TIMEOUT_MS = 30_000
const MAX_RPC_LINE_BYTES = 2_097_152
const MAX_STDERR_CHARS = 4096
const STDERR_DRAIN_MS = 50

/**
 * Fetches `origin/<branch>` into a ref only this caller uses. Runs fetching the same repository at
 * once otherwise collide on the remote-tracking ref and FETCH_HEAD.
 */
export async function fetchBranch(repository: string, branch: string, ref: string, signal?: AbortSignal) {
  const refspec = `+refs/heads/${branch}:${ref}`
  const args = ['fetch', '--quiet', '--no-write-fetch-head', '--refmap=', 'origin', refspec]
  await git('git', ['-C', repository, ...args], {
    timeout: GIT_FETCH_TIMEOUT_MS,
    signal,
    killSignal: 'SIGKILL'
  })
}
export const deleteRef = (repository: string, ref: string) =>
  git('git', ['-C', repository, 'update-ref', '-d', ref], {
    timeout: GIT_LOCAL_TIMEOUT_MS,
    killSignal: 'SIGKILL'
  })

export const sharedSkills = [
  'why',
  'tdd',
  'unslop',
  'principle-separate-before-serializing-shared-state',
  'principle-minimize-reader-load',
  'principle-guard-the-context-window',
  'principle-sequence-verifiable-units',
  'principle-fix-root-causes',
  'principle-prove-it-works'
]
const pack = '.pi/automations/benny'
const packSource = join(packageRoot, 'automations', 'benny')
const packFiles = (await readdir(packSource, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile())
  .map((entry) => [pack, ...relative(packSource, join(entry.parentPath, entry.name)).split(sep)].join('/'))

const quotedPath = /`(\.pi\/[^`\n]+)`|^[ \t]*(\.pi\/[^\n]*?)[ \t]*$/gm
function namedPaths(text: string) {
  const quoted = [...text.matchAll(quotedPath)].map((m) => m[1] ?? m[2] ?? '')
  const prose = text.replace(quotedPath, '').match(/\.pi\/[\w./-]*\w/g) ?? []
  return [...quoted, ...prose]
}
function requiredFiles(job: Job) {
  return [...new Set(['.pi/settings.json', ...packFiles, ...namedPaths(job.instructions)])]
}

async function uncommittedFiles(repository: string, ref: string, files: string[]) {
  const args = ['-C', repository, 'ls-tree', '-z', '--full-tree', ref, '--', ...files]
  const { stdout } = await git('git', args, { timeout: GIT_LOCAL_TIMEOUT_MS, killSignal: 'SIGKILL' })
  const regularFiles = new Set(
    stdout
      .split('\0')
      .map((entry) => entry.match(/^100[67]\d\d blob \w+\t(.*)$/s)?.[1])
      .filter((path) => path !== undefined)
  )
  return files.filter((file) => !regularFiles.has(file))
}

const ignoreError = () => undefined

function parseCheckCommands(line: string, piBin: string) {
  const response = parseJson(line, `${piBin} RPC output`)
  if (!isRecord(response) || response.id !== 'check') return undefined
  if (response.success !== true) {
    const reason = typeof response.error === 'string' && response.error ? response.error : 'request failed'
    throw Error(`${piBin} get_commands failed: ${reason}`)
  }
  const data = response.data
  const commands = isRecord(data) && Array.isArray(data.commands) ? data.commands : []
  return new Map(
    commands.filter(isRecord).map((c) => {
      const info = isRecord(c.sourceInfo) ? c.sourceInfo : {}
      return [String(c.name), { scope: info.scope, path: info.path }]
    })
  )
}

type ProbeFailure = { readonly raw: true; readonly error: unknown } | { readonly raw: false; readonly message: string }

interface ProbeResult {
  readonly found: Map<string, { scope: unknown; path: unknown }> | undefined
  readonly failure: ProbeFailure | undefined
  readonly exitCode: number | null
  readonly stderr: string
}

function wireProbeStreams(
  child: ChildProcess,
  piBin: string,
  acceptLine: (line: string) => void,
  onFailure: (failure: ProbeFailure, destroyStderrNow?: boolean) => void,
  onStderr: (chunk: string) => void,
  isSettled: () => boolean
) {
  const framing = createLineFraming(MAX_RPC_LINE_BYTES, acceptLine, () =>
    onFailure({ raw: false, message: `${piBin} RPC output line exceeded ${MAX_RPC_LINE_BYTES} bytes` })
  )
  child.on('error', (error) => onFailure({ raw: true, error }, true))
  child.stdin?.on('error', ignoreError)
  const streamError = (error: Error) => onFailure({ raw: true, error }, true)
  child.stdout?.on('error', streamError)
  child.stderr?.on('error', streamError)
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', onStderr)
  child.stdout?.on('data', (chunk: Buffer) => framing.push(chunk, isSettled))
  child.stdout?.on('end', () => {
    if (isSettled()) return
    const trailing = framing.flush().replace(/\r$/, '')
    if (trailing) acceptLine(trailing)
  })
}

function createRpcProbe(child: ChildProcess, piBin: string) {
  let found: Map<string, { scope: unknown; path: unknown }> | undefined
  let failure: ProbeFailure | undefined
  let exitCode: number | null = null
  let settled = false
  let stderr = ''
  let stderrDrain: NodeJS.Timeout | undefined
  let signalled = false
  const destroy = (destroyStderrNow: boolean) => {
    child.stdin?.destroy()
    child.stdout?.destroy()
    if (destroyStderrNow) child.stderr?.destroy()
    else if (!stderrDrain && child.stderr && !child.stderr.destroyed)
      stderrDrain = setTimeout(() => child.stderr?.destroy(), STDERR_DRAIN_MS).unref()
    if (!signalled && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      signalled = true
      signalChildGroup(child, 'SIGKILL', () => {
        failure ??= { raw: false, message: `Could not stop ${piBin} RPC probe` }
      })
    }
  }
  const fail = (next: ProbeFailure, destroyStderrNow = false) => {
    failure ??= next
    settled = true
    destroy(destroyStderrNow)
  }
  const acceptLine = (line: string) => {
    if (!line || settled) return
    try {
      const parsed = parseCheckCommands(line, piBin)
      if (!parsed) return
      found = parsed
      settled = true
      destroy(true)
    } catch (error) {
      fail({ raw: false, message: errorMessage(error) })
    }
  }
  const appendStderr = (chunk: string) => {
    if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length)
  }
  wireProbeStreams(child, piBin, acceptLine, fail, appendStderr, () => settled)
  const closed = new Promise<void>((resolve) =>
    child.once('close', (code) => {
      exitCode = code
      resolve()
    })
  )
  return {
    closed,
    destroy,
    fail,
    clearDrain: () => clearTimeout(stderrDrain),
    outcome: (signal: AbortSignal | undefined) =>
      resolveProbeOutcome(piBin, { found, failure, exitCode, stderr }, signal)
  }
}

function resolveProbeOutcome(
  piBin: string,
  result: ProbeResult,
  signal: AbortSignal | undefined
): Map<string, { scope: unknown; path: unknown }> {
  const stderrNote = result.stderr.trim() ? `: ${result.stderr.trim()}` : ''
  if (result.failure !== undefined) {
    if (result.failure.raw) throw result.failure.error
    throw Error(`${result.failure.message}${stderrNote}`)
  }
  signal?.throwIfAborted()
  if (result.found !== undefined) return result.found
  if (result.exitCode !== null && result.exitCode !== 0)
    throw Error(`${piBin} exited with code ${result.exitCode} before answering get_commands${stderrNote}`)
  throw Error(`${piBin} exited without answering get_commands${stderrNote}`)
}

async function skillSources(
  piBin: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal | undefined
) {
  if (signal?.aborted) throw signal.reason ?? Error('Aborted')
  const command = piCommand(piBin, ['--mode', 'rpc', '--no-session', '--approve', '--no-extensions'])
  const child = spawn(...command, {
    cwd,
    env,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const probe = createRpcProbe(child, piBin)
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      probe.fail({ raw: false, message: `${piBin} did not answer within ${timeoutMs} ms` }, true)
      resolve()
    }, timeoutMs)
  })
  const onAbort = () => probe.fail({ raw: true, error: signal?.reason ?? Error('Aborted') }, true)
  signal?.addEventListener('abort', onAbort, { once: true })
  child.stdin?.end(`${JSON.stringify({ id: 'check', type: 'get_commands' })}\n`)
  try {
    await Promise.race([probe.closed, deadline])
    return probe.outcome(signal)
  } finally {
    signal?.removeEventListener('abort', onAbort)
    probe.destroy(true)
    await Promise.race([probe.closed, deadline])
    probe.clearDrain()
    clearTimeout(timer)
  }
}

export async function projectSkills(
  cwd: string,
  piBin = process.env.PSTACK_PI_BIN ?? 'pi',
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 60_000,
  signal?: AbortSignal
) {
  const sources = await skillSources(piBin, cwd, env, timeoutMs, signal)
  const files = new Map<string, string>()
  for (const skill of sharedSkills) {
    const source = sources.get(`skill:${skill}`)
    if (source?.scope === 'project' && typeof source.path === 'string') files.set(skill, source.path)
  }
  return { files, unresolved: sharedSkills.filter((s) => !files.has(s)) }
}

export interface CleanupFailure {
  readonly label: string
  readonly reason: unknown
}

export async function withCleanup<T>(
  work: () => Promise<T>,
  cleanup: () => Promise<readonly CleanupFailure[]>,
  label: string
): Promise<T> {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown }
  try {
    outcome = { ok: true, value: await work() }
  } catch (error) {
    outcome = { ok: false, error }
  }
  const cleanupFailures = await cleanup()
  if (cleanupFailures.length > 0) {
    const detail = cleanupFailures.map((f) => `${f.label}: ${errorMessage(f.reason)}`).join('; ')
    const reasons = cleanupFailures.map((f) => f.reason)
    if (!outcome.ok) {
      throw new AggregateError([outcome.error, ...reasons], `${errorMessage(outcome.error)}; ${label} (${detail})`, {
        cause: outcome.error
      })
    }
    throw new AggregateError(reasons, `${label} (${detail})`, { cause: reasons[0] })
  }
  if (!outcome.ok) throw outcome.error
  return outcome.value
}

async function cleanUpCheck(
  repository: string,
  ref: string,
  checkoutDir: string | undefined,
  added: boolean
): Promise<CleanupFailure[]> {
  const cleanTree = async (): Promise<CleanupFailure | undefined> => {
    if (checkoutDir === undefined) return undefined
    if (added) {
      try {
        await git('git', ['-C', repository, 'worktree', 'remove', '--force', join(checkoutDir, 'checkout')], {
          timeout: GIT_LOCAL_TIMEOUT_MS,
          killSignal: 'SIGKILL'
        })
      } catch (reason) {
        return { label: 'worktree removal', reason }
      }
    }
    try {
      await rm(checkoutDir, { recursive: true, force: true })
      return undefined
    } catch (reason) {
      return { label: 'temp directory removal', reason }
    }
  }
  const cleanRef = async (): Promise<CleanupFailure | undefined> => {
    try {
      await deleteRef(repository, ref)
      return undefined
    } catch (reason) {
      return { label: `ref deletion (${ref})`, reason }
    }
  }
  const results = await Promise.all([cleanTree(), cleanRef()])
  return results.filter((failure): failure is CleanupFailure => failure !== undefined)
}

export async function checkJob(path: string, piBin = process.env.PSTACK_PI_BIN ?? 'pi') {
  const job = await readJob(path, { draft: true })
  if (job.kind === 'custom') throw Error('Only Benny jobs are checked')
  const branch = job.config.defaultBranch
  const ref = `refs/pstack/check/${randomUUID()}`
  await fetchBranch(job.cwd, branch, ref)
  let checkoutDir: string | undefined
  let added = false
  return withCleanup(
    async () => {
      checkoutDir = await mkdtemp(join(tmpdir(), 'pstack-benny-check-'))
      const checkout = join(checkoutDir, 'checkout')
      const uncommitted = await uncommittedFiles(job.cwd, ref, requiredFiles(job))
      await git('git', ['-C', job.cwd, 'worktree', 'add', '--quiet', '--detach', checkout, ref], {
        timeout: GIT_LOCAL_TIMEOUT_MS,
        killSignal: 'SIGKILL'
      })
      added = true
      const { unresolved } = await projectSkills(checkout, piBin)
      return {
        ok: !uncommitted.length && !unresolved.length,
        branch: `origin/${branch}`,
        uncommitted,
        unresolved
      }
    },
    () => cleanUpCheck(job.cwd, ref, checkoutDir, added),
    'Benny check cleanup failed'
  )
}
