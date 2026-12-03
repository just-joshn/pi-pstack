import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { promisify } from 'node:util'

import { piCommand } from '../lib/pi-command.ts'
import { packageRoot } from '../lib/resources.ts'
import { isRecord, parseJson } from '../lib/validation.ts'
import { type Job, readJob } from './job-input.ts'

const git = promisify(execFile)
const GIT_FETCH_TIMEOUT_MS = 120_000
const GIT_LOCAL_TIMEOUT_MS = 30_000
const MAX_RPC_LINE_CHARS = 2_097_152
const MAX_STDERR_CHARS = 4096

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

function parseCheckCommands(line: string, piBin: string, stderrNote: () => string) {
  const response = parseJson(line, `${piBin} RPC output`)
  if (!isRecord(response) || response.id !== 'check') return undefined
  if (response.success !== true) {
    const reason = typeof response.error === 'string' && response.error ? response.error : 'request failed'
    throw Error(`${piBin} get_commands failed: ${reason}${stderrNote()}`)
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

async function readCheckCommands(stdout: NodeJS.ReadableStream, piBin: string, stderrNote: () => string) {
  let buffer = ''
  for await (const chunk of stdout) {
    buffer += String(chunk)
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      if (newline > MAX_RPC_LINE_CHARS)
        throw Error(`${piBin} RPC output line exceeded ${MAX_RPC_LINE_CHARS} characters${stderrNote()}`)
      const line = buffer.slice(0, newline).replace(/\r$/, '')
      buffer = buffer.slice(newline + 1)
      if (line) {
        const found = parseCheckCommands(line, piBin, stderrNote)
        if (found) return found
      }
      newline = buffer.indexOf('\n')
    }
    if (buffer.length > MAX_RPC_LINE_CHARS)
      throw Error(`${piBin} RPC output line exceeded ${MAX_RPC_LINE_CHARS} characters${stderrNote()}`)
  }
  const trailing = buffer.replace(/\r$/, '')
  return trailing ? parseCheckCommands(trailing, piBin, stderrNote) : undefined
}

async function skillSources(
  piBin: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal | undefined
) {
  const command = piCommand(piBin, ['--mode', 'rpc', '--no-session', '--approve', '--no-extensions'])
  const child = spawn(...command, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(signal && { signal, killSignal: 'SIGKILL' as const })
  })
  let failure: unknown
  let exitCode: number | null = null
  let stderr = ''
  const stderrNote = () => (stderr.trim() ? `: ${stderr.trim()}` : '')
  child.on('error', (error) => {
    failure = error
  })
  child.stdin.on('error', ignoreError)
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.slice(0, MAX_STDERR_CHARS - stderr.length)
  })
  const closed = new Promise<void>((resolve) =>
    child.once('close', (code) => {
      exitCode = code
      resolve()
    })
  )
  const timer = setTimeout(() => {
    failure = Error(`${piBin} did not answer within ${timeoutMs} ms${stderrNote()}`)
    child.stdout.destroy()
    child.kill('SIGKILL')
  }, timeoutMs)
  child.stdin.end(`${JSON.stringify({ id: 'check', type: 'get_commands' })}\n`)
  child.stdout.setEncoding('utf8')
  try {
    let found: Map<string, { scope: unknown; path: unknown }> | undefined
    try {
      found = await readCheckCommands(child.stdout, piBin, stderrNote)
    } catch (error) {
      if (failure) throw failure
      throw error
    }
    if (found) return found
    if (failure) throw failure
    await closed
    if (failure) throw failure
    if (signal?.aborted) throw signal.reason ?? Error('Aborted')
    if (exitCode !== null && exitCode !== 0)
      throw Error(`${piBin} exited with code ${exitCode} before answering get_commands${stderrNote()}`)
    throw Error(`${piBin} exited without answering get_commands${stderrNote()}`)
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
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

export async function checkJob(path: string, piBin = process.env.PSTACK_PI_BIN ?? 'pi') {
  const job = await readJob(path, { draft: true })
  if (job.kind === 'custom') throw Error('Only Benny jobs are checked')
  const branch = job.config.defaultBranch
  const ref = `refs/pstack/check/${randomUUID()}`
  await fetchBranch(job.cwd, branch, ref)
  const checkout = join(await mkdtemp(join(tmpdir(), 'pstack-benny-check-')), 'checkout')
  let added = false
  try {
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
  } finally {
    const removeWorktree = added
      ? git('git', ['-C', job.cwd, 'worktree', 'remove', '--force', checkout], {
          timeout: GIT_LOCAL_TIMEOUT_MS,
          killSignal: 'SIGKILL'
        })
      : Promise.resolve()
    await Promise.allSettled([
      removeWorktree.finally(() => rm(join(checkout, '..'), { recursive: true, force: true })),
      deleteRef(job.cwd, ref)
    ])
  }
}
