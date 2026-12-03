import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, onTestFinished, test } from 'vitest'

import { saveParentDiff } from '../../src/internal/parent-diff.ts'
import { delegated, host, swarm } from './host.ts'
import { commit, git, repo } from './repo.ts'
import { testPi } from './pi-fixture.ts'
import { nth } from './support.ts'

const ran = (code: number, stdout: string) => ({
  code,
  stdout,
  stderr: '',
  killed: false,
  truncated: false
})

type Answer = ReturnType<typeof ran>
interface Checkout {
  tracked: Answer
  listed: Answer
  untracked: (file: string) => Answer
}
const readable: Checkout = {
  tracked: ran(0, '+tracked\n'),
  listed: ran(0, 'new.txt'),
  untracked: () => ran(1, '+new\n')
}
const KIB = 1024
const PATCH_KIB = 256
const BYTE_BUDGET = 2 * KIB * KIB
const LONG_TEXT_LENGTH = 350000
const OMITTED_AFTER = 8
const GIT_FAILURE = 128

async function save(checkout: Checkout, signal?: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), 'parent-diff-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const pi = testPi({
    exec: async (_command, args) => {
      if (args[0] === 'rev-parse') return ran(0, dir + '\n')
      if (args[0] === 'symbolic-ref') return ran(1, '')
      if (args[0] === 'ls-files') return checkout.listed
      if (!args.includes('--no-index')) return checkout.tracked
      return checkout.untracked(args.at(-1) ?? '')
    }
  })
  const diff = await saveParentDiff(pi, dir, dir, signal)
  return { diff, written: await readdir(dir) }
}
async function capture(tracked: string, patches: Record<string, string>) {
  const visited: string[] = []
  const { diff } = await save({
    tracked: ran(0, tracked),
    listed: ran(0, Object.keys(patches).join('\0')),
    untracked: (file) => {
      visited.push(file)
      return ran(1, patches[file] ?? '')
    }
  })
  assert(diff)
  return { bytes: await readFile(diff.path), omitted: diff.omitted, visited }
}

test('the diff budget counts UTF-8 bytes and keeps later whole patches that fit', async () => {
  const text = '界'.repeat(LONG_TEXT_LENGTH)
  const { bytes, omitted } = await capture(text, {
    small: '+ok\n',
    oversized: text,
    later: '+end\n'
  })
  expect(omitted).toStrictEqual(['oversized'])
  expect(bytes.equals(Buffer.from(text + '+ok\n+end\n'))).toBeTruthy()
})

test('a full artifact omits the remaining files without reading every patch', async () => {
  const patch = 'x'.repeat(PATCH_KIB * KIB)
  const files = Array.from({ length: 32 }, (_, i) => `file${i}`)
  const { bytes, omitted, visited } = await capture('', Object.fromEntries(files.map((file) => [file, patch])))
  expect(bytes.length).toBe(BYTE_BUDGET)
  expect(omitted).toStrictEqual(files.slice(OMITTED_AFTER))
  expect(visited.length < files.length).toBeTruthy()
})

test('nothing is saved when Git cannot diff the tracked files or list the untracked ones', async () => {
  const failed = ran(GIT_FAILURE, '')
  expect(await save({ ...readable, tracked: failed })).toStrictEqual({
    diff: undefined,
    written: []
  })
  expect(await save({ ...readable, listed: failed })).toStrictEqual({ diff: undefined, written: [] })
  const saved = await save(readable)
  expect(saved.written).toStrictEqual(['parent.diff'])
  expect(saved.diff?.base).toBe('HEAD')
})

test('a tracked diff larger than the budget is not saved in part', async () => {
  const oversized = ran(0, 'x'.repeat(BYTE_BUDGET + 1))
  const saved = await save({ ...readable, tracked: oversized })
  expect(saved).toStrictEqual({ diff: undefined, written: [] })
})

test('an untracked file that Git cannot diff is omitted, while unexpected probe rejections and aborts surface', async () => {
  const { diff } = await save({
    tracked: ran(0, ''),
    listed: ran(0, ['unreadable', 'fine'].join('\0')),
    untracked: (file) => (file === 'unreadable' ? ran(GIT_FAILURE, 'fatal') : ran(1, '+fine\n'))
  })
  assert(diff)
  expect(diff.omitted).toStrictEqual(['unreadable'])
  expect(await readFile(diff.path, 'utf8')).toBe('+fine\n')

  await expect(
    save({
      tracked: ran(0, ''),
      listed: ran(0, ['unstarted', 'fine'].join('\0')),
      untracked: (file) => {
        if (file === 'unstarted') throw Error('spawn git EAGAIN')
        return ran(1, '+fine\n')
      }
    })
  ).rejects.toThrow(/spawn git EAGAIN/)

  const controller = new AbortController()
  await expect(
    save(
      {
        tracked: ran(0, ''),
        listed: ran(0, ['first', 'second'].join('\0')),
        untracked: () => {
          controller.abort(new Error('cancelled diff'))
          return { code: 0, stdout: '', stderr: '', killed: true, truncated: false }
        }
      },
      controller.signal
    )
  ).rejects.toThrow(/cancelled diff/)
})

test('the parent diff includes root-relative tracked and untracked paths from a subdirectory', async () => {
  const cwd = await repo()
  const subdir = join(cwd, 'pkg')
  await mkdir(subdir)
  await writeFile(join(subdir, 'local.txt'), 'old\n')
  await writeFile(join(cwd, 'tracked.txt'), 'one\n')
  await git(cwd, 'add', '.')
  await commit(cwd, 'tracked')
  await git(cwd, 'config', 'diff.relative', 'true')
  await writeFile(join(subdir, 'local.txt'), 'new\n')
  await writeFile(join(cwd, 'tracked.txt'), 'two\n')
  await writeFile(join(cwd, 'fresh.txt'), 'brand new\n')
  const prompts: string[] = []
  const h = host({
    cwd: subdir,
    realGit: true,
    execute: async (_, args) => {
      prompts.push(args.at(-1) ?? '')
      return { code: 0, stdout: 'ok', stderr: '' }
    }
  })
  const output = delegated(await h.call('pstack_delegate', swarm))
  const diff = await readFile(join(output.dir, 'parent.diff'), 'utf8')
  expect(diff).toMatch(/diff --git a\/pkg\/local\.txt b\/pkg\/local\.txt/)
  expect(diff).toMatch(/\+two/)
  expect(diff).toMatch(/fresh\.txt/)
  expect(diff).toMatch(/\+brand new/)
  expect(nth(prompts, 0)).toMatch(/tracked changes and untracked files/)
  expect(nth(prompts, 0)).not.toMatch(/omitted/)
})

test('committed branch work since the default branch reaches reviewers in the parent diff', async () => {
  const cwd = await repo()
  const base = (await git(cwd, 'rev-parse', 'HEAD')).trim()
  await git(cwd, 'update-ref', 'refs/remotes/origin/main', base)
  await git(cwd, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  await git(cwd, 'switch', '-qc', 'feature')
  await writeFile(join(cwd, 'feature.txt'), 'committed work\n')
  await git(cwd, 'add', '.')
  await commit(cwd, 'feature')
  const prompts: string[] = []
  const h = host({
    cwd,
    realGit: true,
    execute: async (_, args) => {
      prompts.push(args.at(-1) ?? '')
      return { code: 0, stdout: 'ok', stderr: '' }
    }
  })
  const output = delegated(await h.call('pstack_delegate', swarm))
  const diff = await readFile(join(output.dir, 'parent.diff'), 'utf8')
  expect(diff).toMatch(/\+committed work/)
  expect(nth(prompts, 0)).toMatch(new RegExp(`changes since ${base}`))
})

test('uncommitted changes on a branch ahead of origin produce a separate git-apply patch against HEAD', async () => {
  const cwd = await repo()
  const base = (await git(cwd, 'rev-parse', 'HEAD')).trim()
  await git(cwd, 'update-ref', 'refs/remotes/origin/main', base)
  await git(cwd, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  await git(cwd, 'switch', '-qc', 'feature')
  await writeFile(join(cwd, 'feature.txt'), 'committed work\n')
  await git(cwd, 'add', '.')
  await commit(cwd, 'feature')
  await writeFile(join(cwd, 'feature.txt'), 'committed work\nworking tree edit\n')
  const prompts: string[] = []
  const h = host({
    cwd,
    realGit: true,
    execute: async (_, args) => {
      prompts.push(args.at(-1) ?? '')
      return { code: 0, stdout: 'ok', stderr: '' }
    }
  })
  const output = delegated(await h.call('pstack_delegate', swarm))
  const uncommitted = await readFile(join(output.dir, 'uncommitted.diff'), 'utf8')
  expect(uncommitted).toContain('+working tree edit')
  expect(uncommitted).not.toContain('+committed work')
  expect(nth(prompts, 0)).toContain(join(output.dir, 'uncommitted.diff'))
})
