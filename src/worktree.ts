import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const SAFE_GIT_REF = /^[A-Za-z0-9._/@^~+-]+$/
const GIT_TIMEOUT_MS = 30_000

export interface WorktreeHandle {
  readonly path: string
  readonly repoRoot: string
  readonly baseRef: string
}

export function validateGitRef(ref: string): string {
  const trimmed = ref.trim()
  if (
    trimmed.length === 0 ||
    trimmed.startsWith('-') ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    !SAFE_GIT_REF.test(trimmed)
  ) {
    throw new Error(`Invalid git ref: ${ref}`)
  }
  return trimmed
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 1_048_576
  })
  return stdout.trim()
}

export async function createIsolatedWorktree(cwd: string, baseBranch?: string): Promise<WorktreeHandle> {
  const repoRoot = await runGit(cwd, ['rev-parse', '--show-toplevel'])
  const baseRef = baseBranch ? validateGitRef(baseBranch) : 'HEAD'
  const parentDir = await mkdtemp(join(tmpdir(), 'pstack-pi-adaptor-wt-'))
  const worktreePath = join(parentDir, 'checkout')
  try {
    await runGit(repoRoot, ['worktree', 'add', '--detach', worktreePath, baseRef])
  } catch (error) {
    await rm(parentDir, { recursive: true, force: true })
    throw error
  }
  return { path: worktreePath, repoRoot, baseRef }
}

export async function summarizeWorktreeChanges(handle: WorktreeHandle): Promise<string> {
  const status = await runGit(handle.path, ['status', '--short'])
  const diffStat = await runGit(handle.path, ['diff', '--stat'])
  if (!status && !diffStat) return 'Clean worktree (no changes).'
  return [status ? `Status:\n${status}` : '', diffStat ? `Diff stat:\n${diffStat}` : ''].filter(Boolean).join('\n\n')
}

export async function removeIsolatedWorktree(handle: WorktreeHandle): Promise<void> {
  try {
    await runGit(handle.repoRoot, ['worktree', 'remove', '--force', handle.path])
  } finally {
    await rm(join(handle.path, '..'), { recursive: true, force: true })
  }
}
