import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { type Git, gitIn } from './git.ts'

const diffBytes = 2_097_152
const untrackedLimit = 500
const untrackedBatch = 8

export interface ParentDiff {
  path: string
  base: string
  omitted: string[]
  uncommittedPath?: string
}

async function parentDiffBaseFromRemoteDefault(git: Git, repo: string) {
  const branch = await git.probe(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], repo)
  if (branch?.code !== 0) return 'HEAD'
  const base = await git.probe(['merge-base', 'HEAD', branch.stdout.trim()], repo)
  return base?.code === 0 ? base.stdout.trim() : 'HEAD'
}

async function untrackedPatches(git: Git, repo: string, files: string[], budget: number, signal?: AbortSignal) {
  let remaining = budget
  const kept: string[] = []
  const omitted: string[] = []
  const limit = Math.min(files.length, untrackedLimit)
  let next = 0
  while (next < limit && remaining > 0) {
    signal?.throwIfAborted()
    const batch = files.slice(next, Math.min(next + untrackedBatch, limit))
    const patches = await Promise.all(
      batch.map((file) => git.probe(['diff', '--no-index', '--', '/dev/null', file], repo, remaining))
    )
    signal?.throwIfAborted()
    for (const [i, file] of batch.entries()) {
      const r = patches[i]
      if (r && (r.code === 0 || r.code === 1)) {
        const bytes = Buffer.byteLength(r.stdout)
        if (bytes <= remaining) {
          kept.push(r.stdout)
          remaining -= bytes
          continue
        }
      }
      omitted.push(file)
    }
    next += batch.length
  }
  return { kept, omitted: omitted.concat(files.slice(next)) }
}

export async function saveParentDiff(
  pi: ExtensionAPI,
  cwd: string,
  dir: string,
  signal?: AbortSignal
): Promise<ParentDiff | undefined> {
  const git = gitIn(pi, cwd, signal, diffBytes)
  const top = await git.probe(['rev-parse', '--show-toplevel'])
  if (top?.code !== 0) return undefined
  const repo = top.stdout.replace(/\r?\n$/, '')
  const base = await parentDiffBaseFromRemoteDefault(git, repo)
  const [tracked, listed, headDiff] = await Promise.all([
    git.probe(['diff', '--no-relative', base], repo),
    git.probe(['ls-files', '--others', '--exclude-standard', '-z'], repo),
    base !== 'HEAD' ? git.probe(['diff', '--no-relative', 'HEAD'], repo) : Promise.resolve(undefined)
  ])
  if (tracked?.code !== 0 || listed?.code !== 0) return undefined
  const remaining = diffBytes - Buffer.byteLength(tracked.stdout)
  if (remaining < 0) return undefined
  const files = listed.stdout.split('\0').filter(Boolean)
  const { kept, omitted } = await untrackedPatches(git, repo, files, remaining, signal)
  const path = join(dir, 'parent.diff')
  let uncommittedPath: string | undefined
  const writes: Promise<void>[] = [writeFile(path, [tracked.stdout, ...kept].join(''), { mode: 0o600 })]
  if (headDiff?.code === 0) {
    const uncommitted = [headDiff.stdout, ...kept].join('')
    const bytes = Buffer.byteLength(uncommitted)
    if (bytes > 0 && bytes <= diffBytes) {
      uncommittedPath = join(dir, 'uncommitted.diff')
      writes.push(writeFile(uncommittedPath, uncommitted, { mode: 0o600 }))
    }
  }
  await Promise.all(writes)
  return { path, base, omitted, ...(uncommittedPath && { uncommittedPath }) }
}
