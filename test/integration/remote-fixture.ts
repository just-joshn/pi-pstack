import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { onTestFinished, vi } from 'vitest'

import type { RemoteTarget } from '../../src/lib/remote-workers.ts'
import { spawned } from './support.ts'

export const runnerPath = fileURLToPath(new URL('../../src/jobs/remote-runner.mjs', import.meta.url))
export const privateFileMode = 0o600
const COMMIT_LENGTH = 40
const OVERSIZED_PROMPT_LENGTH = 130_000

/** A well-formed commit id that no repository has, made of one repeated hex digit. */
export const absentCommit = (digit: string) => digit.repeat(COMMIT_LENGTH)
export const oversizedPrompt = 'x'.repeat(OVERSIZED_PROMPT_LENGTH)
/** An environment built from pairs, because variable names are not camelCase object keys. */
export const environmentOf = (...pairs: [name: string, value: string | undefined][]) => Object.fromEntries(pairs)

async function git(cwd: string, ...args: string[]) {
  const run = await spawned(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd }
  )
  if (run.status !== 0) throw new Error(`git ${args[0]} failed: ${run.stderr}`)
  return run.stdout.trim()
}

/** A scratch directory removed when the test ends. */
export async function scratch(prefix = 'pstack-remote-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/**
 * A working repository whose origin is a local bare repository holding its commit, so the pinned commit is
 * both fetchable by a runner and recorded under refs/remotes/origin for the local push check.
 */
export async function pushedRepo() {
  const dir = await scratch()
  const origin = join(dir, 'origin.git')
  const work = join(dir, 'work')
  await mkdir(work)
  await git(dir, 'init', '--quiet', '--bare', origin)
  await git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  await git(work, 'init', '--quiet')
  await writeFile(join(work, 'file.txt'), 'pinned\n')
  await git(work, 'add', '.')
  await git(work, 'commit', '--quiet', '-m', 'pinned')
  await git(work, 'remote', 'add', 'origin', origin)
  await git(work, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main')
  await git(work, 'fetch', '--quiet', 'origin')
  const sha = await git(work, 'rev-parse', 'HEAD')
  return { dir, origin, work, sha, git: (...args: string[]) => git(work, ...args) }
}

export const fakePiPath = fileURLToPath(new URL('./remote-fake-pi.mjs', import.meta.url))

/** Environment names the exec transport lets through, standing in for the remote host's own provisioning. */
export const remoteEnvNames = [
  'PSTACK_REMOTE_ALLOWED_REPOS',
  'PSTACK_REMOTE_PI_BIN',
  'PSTACK_REMOTE_WORK_ROOT',
  'PSTACK_REMOTE_RETAIN',
  'PSTACK_REMOTE_MAX_RUNTIME_MS',
  'PSTACK_TEST_PASSED'
]

/** Provisions "the remote host" as the transport child's environment, then returns its work root. */
export async function provisionHost(options: { repos: string[]; pi: string }) {
  const root = await scratch('pstack-remote-work-')
  vi.stubEnv('PSTACK_REMOTE_ALLOWED_REPOS', options.repos.join(' '))
  vi.stubEnv('PSTACK_REMOTE_PI_BIN', options.pi)
  vi.stubEnv('PSTACK_REMOTE_WORK_ROOT', root)
  return root
}

export function execTarget(repo: string, overrides: Partial<RemoteTarget> = {}): RemoteTarget {
  return {
    name: 'lab',
    transport: { type: 'exec', command: [process.execPath, runnerPath] },
    repo,
    environment: { id: 'test-host', isolation: 'shared' },
    timeoutMs: 60_000,
    passEnv: remoteEnvNames,
    ...overrides
  }
}

/** The JSON a configuration file holds for one target. */
export function configFor(targets: Record<string, unknown>) {
  return JSON.stringify({ version: 1, targets })
}

export async function writeConfig(agentDir: string, content: string, mode = privateFileMode) {
  const path = join(agentDir, 'pstack', 'remote-workers.json')
  await mkdir(join(agentDir, 'pstack'), { recursive: true })
  await writeFile(path, content)
  await chmod(path, mode)
  return path
}
