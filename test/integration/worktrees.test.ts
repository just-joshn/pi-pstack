import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { busyPaths, parseWorktrees } from '../../src/internal/worktrees.ts'
import { type Host, host, sandbox } from './host.ts'
import { audited, audits, commit, created, git, removed, repo } from './repo.ts'
import { nth } from './support.ts'

const worktree = (h: Host, request: object) => h.call('pstack_worktree', request)
const fixture = { name: 'fixture', base: 'HEAD' }
const untrackedFilesSetting = ['status.show', 'UntrackedFiles'].join('')

test('a path stays busy until both overlapping workers finish', async () => {
  const active = busyPaths()
  const path = '/worktree'
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const failed = active.hold(path, () => first.promise)
  const running = active.hold(path, () => second.promise)
  const error = new Error('Worker stopped')
  try {
    first.reject(error)
    await expect(failed).rejects.toThrow(error)
    expect(active.has(path)).toBe(true)
  } finally {
    second.resolve()
    await running
  }
  expect(active.has(path)).toBe(false)
})

test('names and refs that Git could read as options or paths are refused before Git runs', async () => {
  const h = host({ confirm: true })
  const create = (request: object) => worktree(h, { action: 'create', ...request })
  const remove = (request: object) => worktree(h, { action: 'remove', ...request })
  await expect(() => create({ name: '../escape' })).rejects.toThrow(/Invalid worktree name/)
  await expect(() => create({})).rejects.toThrow(/Invalid worktree name/)
  await expect(() => create({ ...fixture, base: '--upload-pack=sh' })).rejects.toThrow(/Invalid base/)
  await expect(() => remove({ ...fixture, name: '-rf' })).rejects.toThrow(/Invalid name/)
  await expect(() => remove({ base: 'HEAD' })).rejects.toThrow(/Invalid name/)
  await expect(() => remove({ name: 'fixture' })).rejects.toThrow(/Specify merged target ref/)
  expect(h.executions.length).toBe(0)
})

test('removal is refused in a session that has created no worktree', async () => {
  const h = host({ confirm: true })
  await expect(() => worktree(h, { action: 'remove', ...fixture })).rejects.toThrow(
    /No package-owned worktrees in this session/
  )
  expect(h.executions.length).toBe(0)
})

test('an option-like ref is refused as an audit base and as a removal target', async () => {
  const cwd = await repo()
  const h = host({ cwd, realGit: true, confirm: true })
  const tree = created(await worktree(h, { action: 'create', name: 'fixture' }))
  await expect(() => worktree(h, { action: 'audit', base: '--all' })).rejects.toThrow(/Invalid base/)
  await expect(() => worktree(h, { action: 'remove', ...fixture, base: '--all' })).rejects.toThrow(/Invalid base/)
  expect((await git(tree.path, 'rev-parse', 'HEAD')).trim()).toBe(tree.base)
})

test('an audit tells an unmerged tree from a merged one and reports a missing one as uninspected', async () => {
  const cwd = await repo()
  const h = host({ cwd, realGit: true })
  const ahead = created(await worktree(h, { action: 'create', name: 'ahead' }))
  await commit(ahead.path, 'only in the worktree')
  const gone = created(await worktree(h, { action: 'create', name: 'gone' }))
  await rm(gone.path, { recursive: true })
  const audit = await worktree(h, { action: 'audit' })
  expect(audited(audit, ahead.path)?.merged).toBe(false)
  const missing = audited(audit, gone.path)
  expect(missing?.prunable).toBe(true)
  expect(missing?.merged).toBe(true)
  expect(missing?.dirty).toBe(null)
  expect(missing?.ignored).toBe(null)
})

test('a bare repository is listed in an audit without being inspected', async () => {
  const source = await repo()
  const bare = await mkdtemp(join(sandbox, 'bare-'))
  await git(source, 'clone', '-q', '--bare', source, bare)
  const h = host({ cwd: bare, realGit: true })
  const entries = audits(await worktree(h, { action: 'audit' }))
  expect(entries.length).toBe(1)
  const entry = nth(entries, 0)
  expect(entry.bare).toBe(true)
  expect(entry.merged).toBe(null)
  expect(entry.dirty).toBe(null)
  expect(entry.ignored).toBe(null)
})

test('the removal prompt names ten ignored paths and counts the rest', async () => {
  const cwd = await repo()
  await writeFile(join(cwd, '.gitignore'), '*.log\n')
  await git(cwd, 'add', '.gitignore')
  await commit(cwd, 'ignore logs')
  const prompts: string[] = []
  const h = host({
    cwd,
    realGit: true,
    confirm: (_title, message) => {
      prompts.push(message)
      return false
    }
  })
  const tree = created(await worktree(h, { action: 'create', name: 'fixture' }))
  const logs = Array.from({ length: 12 }, (_, i) => `run-${String(i).padStart(2, '0')}.log`)
  await Promise.all(logs.map((log) => writeFile(join(tree.path, log), '')))
  await expect(() => worktree(h, { action: 'remove', ...fixture })).rejects.toThrow(/Removal not authorized/)
  const prompt = nth(prompts, 0)
  expect(prompt).toMatch(/deletes 12 ignored path\(s\)/)
  expect(logs.filter((log) => prompt.includes(`\n${log}\n`)).length).toBe(10)
  expect(prompt).toMatch(/\.log\n… and 2 more\n/)
  const kept = (await readdir(tree.path)).filter((file) => file.endsWith('.log'))
  expect(kept.toSorted()).toStrictEqual(logs)
})

test('a truncated Git worktree list is not accepted as complete', async () => {
  const h = host({
    execute: async () => ({ code: 0, truncated: true, stdout: '', stderr: '' })
  })
  await expect(() => h.call('pstack_worktree', { action: 'audit' })).rejects.toThrow(/git worktree.*truncated/)
})

test('real Git detached worktree audit and approved RPC removal; dirty tree is protected', async () => {
  const cwd = await repo()
  const h = host({ mode: 'rpc', confirm: true, cwd, realGit: true })
  const made = created(await h.call('pstack_worktree', { action: 'create', name: 'fixture' }))
  const clean = audited(await h.call('pstack_worktree', { action: 'audit' }), made.path)
  expect(clean?.merged).toBe(true)
  expect(clean?.dirty).toBe(false)
  const dirty = join(made.path, 'dirty.txt')
  await writeFile(dirty, 'keep')
  await git(cwd, 'config', untrackedFilesSetting, 'no')
  const changed = audited(await h.call('pstack_worktree', { action: 'audit' }), made.path)
  expect(changed?.dirty).toBe(true)
  await expect(() => h.call('pstack_worktree', { action: 'remove', name: 'fixture', base: 'HEAD' })).rejects.toThrow(
    /uncommitted/
  )
  await unlink(dirty)
  expect(removed(await h.call('pstack_worktree', { action: 'remove', name: 'fixture', base: 'HEAD' }))).toBe(made.path)
  expect(h.entries.at(-1)).toMatchObject({
    customType: 'pstack.authorization',
    data: { action: 'remove-worktree', path: made.path, head: made.base, ignored: 0 }
  })
})

test('worktree removal stops if the target ref changes during approval', async () => {
  const cwd = await repo()
  const h = host({
    cwd,
    realGit: true,
    confirm: async () => {
      await commit(cwd, 'new target after approval was requested')
      return true
    }
  })
  const tree = created(await h.call('pstack_worktree', { action: 'create', name: 'fixture' }))
  await expect(() => h.call('pstack_worktree', { action: 'remove', name: 'fixture', base: 'HEAD' })).rejects.toThrow(
    /target ref changed after approval/
  )
  expect((await git(tree.path, 'rev-parse', 'HEAD')).trim()).toBe(tree.base)
})

test('worktree removal will not delete a tree that is no longer detached', async () => {
  const cwd = await repo()
  const h = host({ cwd, realGit: true, confirm: true })
  const tree = created(await h.call('pstack_worktree', { action: 'create', name: 'fixture' }))
  await git(tree.path, 'switch', '-c', 'keep-this-branch')
  await expect(() => h.call('pstack_worktree', { action: 'remove', name: 'fixture', base: 'HEAD' })).rejects.toThrow(
    /detached tree/
  )
  expect((await git(tree.path, 'branch', '--show-current')).trim()).toBe('keep-this-branch')
})

test("worktree removal rejects a non-branch target such as the worktree's own commit", async () => {
  const cwd = await repo()
  const h = host({ cwd, realGit: true, confirm: true })
  const tree = created(await h.call('pstack_worktree', { action: 'create', name: 'fixture' }))
  await commit(tree.path, 'only in the worktree')
  const head = (await git(tree.path, 'rev-parse', 'HEAD')).trim()
  await git(cwd, 'tag', 'unique', head)
  const remove = (base: string) => h.call('pstack_worktree', { action: 'remove', name: 'fixture', base })
  await expect(() => remove(head)).rejects.toThrow(/must be a branch/)
  await expect(() => remove('unique')).rejects.toThrow(/must be a branch/)
  await expect(() => remove('HEAD')).rejects.toThrow(/merge-base failed/)
  expect((await git(tree.path, 'rev-parse', 'HEAD')).trim()).toBe(head)
})

test('worktree removal inventories ignored directory contents and rechecks after approval', async () => {
  const cwd = await repo()
  await writeFile(join(cwd, '.gitignore'), '.env*\nbuild/\n')
  await git(cwd, 'add', '.gitignore')
  await commit(cwd, 'ignore secrets')
  const prompts: string[] = []
  let approve: (() => boolean | Promise<boolean>) | undefined
  const h = host({
    cwd,
    realGit: true,
    confirm: (title, message) => {
      prompts.push(`${title}\n${message}`)
      return approve?.() ?? false
    }
  })
  const tree = created(await h.call('pstack_worktree', { action: 'create', name: 'fixture' }))
  const secret = join(tree.path, '.env')
  await mkdir(join(tree.path, 'build'))
  await writeFile(join(tree.path, 'build', 'first.txt'), 'first')
  const late = join(tree.path, 'build', 'second.txt')
  await writeFile(secret, 'SECRET')
  const entry = audited(await h.call('pstack_worktree', { action: 'audit' }), tree.path)
  expect(entry?.dirty).toBe(false)
  expect(entry?.ignored).toBe(2)
  const remove = () => h.call('pstack_worktree', { action: 'remove', name: 'fixture', base: 'HEAD' })
  await expect(remove).rejects.toThrow(/Removal not authorized/)
  const prompt = nth(prompts, 0)
  expect(prompt).toMatch(/ignored files\?/)
  expect(prompt).toMatch(/2 ignored path\(s\)[\s\S]*\.env/)
  expect(prompt).toMatch(/build\/first\.txt/)
  approve = async () => {
    await writeFile(late, 'LATE')
    return true
  }
  await expect(remove).rejects.toThrow(/changed after approval/)
  expect(h.entries.filter((entry) => entry.customType === 'pstack.authorization')).toStrictEqual([])
  expect(await readFile(secret, 'utf8')).toBe('SECRET')
  await unlink(late)
  approve = () => true
  expect(removed(await remove())).toBe(tree.path)
  expect(h.entries.at(-1)).toMatchObject({
    customType: 'pstack.authorization',
    data: { action: 'remove-worktree', path: tree.path, head: tree.base, ignored: 2 }
  })
  await expect(() => readFile(secret)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('worktree porcelain preserves spaces and locked status', () => {
  expect(
    parseWorktrees(
      'worktree /a b\nHEAD abc\nbranch refs/heads/main\n\nworktree /c\nHEAD def\ndetached\nlocked reason\n'
    )
  ).toStrictEqual([
    {
      path: '/a b',
      head: 'abc',
      branch: 'refs/heads/main',
      locked: false,
      prunable: false,
      bare: false
    },
    { path: '/c', head: 'def', branch: undefined, locked: true, prunable: false, bare: false }
  ])
})

test('NUL-delimited worktree output preserves newline and trailing space in paths', () => {
  const [tree] = parseWorktrees('worktree /a\nb \0HEAD abc\0detached\0\0')
  expect(tree?.path).toBe('/a\nb ')
  expect(tree?.head).toBe('abc')
})

test('bare Git worktree entries have no HEAD', () => {
  const [tree] = parseWorktrees('worktree /bare.git\0bare\0\0')
  expect(tree?.bare).toBe(true)
  expect(tree?.head).toBe(undefined)
})
