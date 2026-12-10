import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { getWorktreesDir } from './paths.ts'

const execFileAsync = promisify(execFile)
const SAFE_GIT_REF = /^[A-Za-z0-9._/@^~+-]+$/
const TASK_BRANCH = /^pstack\/[0-9a-f]{12}$/
const COMMIT = /^[0-9a-f]{40,64}$/
const PARENT_PREFIX = 'pstack-wt-'
const CHECKOUT = 'checkout'
const GIT_TIMEOUT_MS = 30_000
const GIT_MAX_BUFFER = 1_048_576

export interface WorktreeHandle {
  readonly path: string
  readonly repoRoot: string
  readonly branch: string
  readonly baseRef: string
  readonly baseCommit: string
}

export type WorktreeOutcome =
  | { readonly kind: 'removed' }
  | { readonly kind: 'kept'; readonly path: string; readonly branch: string; readonly summary: string }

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

/**
 * Handles restored from session entries are data, so only the exact shape pstack creates is accepted: a
 * `pstack/<id>` branch, a full commit, and a `checkout` folder inside a `pstack-wt-*` folder.
 */
export function parseWorktreeHandle(value: unknown): WorktreeHandle | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const fields = ['path', 'repoRoot', 'branch', 'baseRef', 'baseCommit'] as const
  const entries = fields.map((key) => (key in value ? Reflect.get(value, key) : undefined))
  if (!entries.every((v): v is string => typeof v === 'string')) return undefined
  const [path, repoRoot, branch, baseRef, baseCommit] = entries
  if (path === undefined || repoRoot === undefined || branch === undefined) return undefined
  if (baseRef === undefined || baseCommit === undefined) return undefined
  const shaped =
    TASK_BRANCH.test(branch) &&
    COMMIT.test(baseCommit) &&
    basename(path) === CHECKOUT &&
    basename(dirname(path)).startsWith(PARENT_PREFIX)
  return shaped ? { path, repoRoot, branch, baseRef, baseCommit } : undefined
}

async function git(cwd: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    ...(signal ? { signal } : {})
  })
  return stdout.trim()
}

async function gitOrEmpty(cwd: string, args: readonly string[]): Promise<string> {
  try {
    return await git(cwd, args)
  } catch {
    return ''
  }
}

/** A new branch at the base commit, checked out in its own folder under the agent dir. */
export async function createTaskWorktree(
  cwd: string,
  branch: string,
  baseRef?: string,
  signal?: AbortSignal
): Promise<WorktreeHandle> {
  const repoRoot = await git(cwd, ['rev-parse', '--show-toplevel'], signal)
  const ref = validateGitRef(baseRef ?? 'HEAD')
  const safeBranch = validateGitRef(branch)
  const baseCommit = await git(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], signal)
  await mkdir(getWorktreesDir(), { recursive: true })
  if (await gitOrEmpty(repoRoot, ['rev-parse', '--verify', '-q', `refs/heads/${safeBranch}`])) {
    throw new Error(`Branch ${safeBranch} already exists.`)
  }
  const parentDir = await mkdtemp(join(getWorktreesDir(), PARENT_PREFIX))
  const path = join(parentDir, CHECKOUT)
  try {
    await git(repoRoot, ['worktree', 'add', '-b', safeBranch, path, baseCommit], signal)
  } catch (error) {
    // An abort or timeout can leave git's worktree entry and the new branch behind; both still point at the base.
    await rm(parentDir, { recursive: true, force: true })
    await gitOrEmpty(repoRoot, ['worktree', 'prune'])
    await gitOrEmpty(repoRoot, ['update-ref', '-d', `refs/heads/${safeBranch}`, baseCommit])
    throw error
  }
  return { path, repoRoot, branch: safeBranch, baseRef: ref, baseCommit }
}

interface WorktreeState {
  readonly status: string
  readonly head: string
  readonly checkedOut: string
  readonly branchTip: string
}

async function readState(handle: WorktreeHandle): Promise<WorktreeState> {
  const [status, head, checkedOut, branchTip] = await Promise.all([
    // --ignored: removing the worktree would delete ignored files too, such as a build a worker produced.
    git(handle.path, ['status', '--porcelain', '--ignored']),
    git(handle.path, ['rev-parse', 'HEAD']),
    gitOrEmpty(handle.path, ['symbolic-ref', '-q', 'HEAD']),
    gitOrEmpty(handle.repoRoot, ['rev-parse', '--verify', '-q', `refs/heads/${handle.branch}`])
  ])
  return { status, head, checkedOut, branchTip }
}

async function describe(handle: WorktreeHandle, state: WorktreeState): Promise<string> {
  const range = `${handle.baseCommit}..${state.branchTip || 'HEAD'}`
  const commits = await gitOrEmpty(handle.path, ['log', '--oneline', range])
  const elsewhere = state.checkedOut === `refs/heads/${handle.branch}` ? '' : `HEAD: ${state.checkedOut || state.head}`
  return [
    commits ? `Commits on ${handle.branch}:\n${commits}` : '',
    elsewhere,
    state.status ? `Uncommitted:\n${state.status}` : ''
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * Mirrors Claude Code's worktree isolation: a worktree with no changes is removed, anything else is kept and
 * reported. "No changes" means HEAD is the task branch, both still sit at the base commit, and nothing is
 * uncommitted. The branch is deleted only if it still points at the base, and its folder only if empty, so a
 * worker's commits and files are never discarded.
 */
export async function finalizeWorktree(handle: WorktreeHandle): Promise<WorktreeOutcome> {
  const state = await readState(handle)
  const pristine =
    state.status === '' &&
    state.head === handle.baseCommit &&
    state.branchTip === handle.baseCommit &&
    state.checkedOut === `refs/heads/${handle.branch}`
  if (!pristine) {
    const summary = (await describe(handle, state)) || 'Worktree left in place.'
    return { kind: 'kept', path: handle.path, branch: handle.branch, summary }
  }
  await git(handle.repoRoot, ['worktree', 'remove', handle.path])
  await git(handle.repoRoot, ['update-ref', '-d', `refs/heads/${handle.branch}`, handle.baseCommit])
  await rmdir(dirname(handle.path)).catch(() => undefined)
  return { kind: 'removed' }
}
