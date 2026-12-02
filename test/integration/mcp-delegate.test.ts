import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, onTestFinished, test, vi } from 'vitest'

import { delegated, fulfilled, type Host, host, sandbox } from './host.ts'
import { commit, git, repo } from './repo.ts'
import { flag, loadedExtensions } from './support.ts'

const { workerArgs } = await import('../../src/internal/delegate.ts')

const stdio = { command: 'node', args: ['server.js', '--token', 'literal-secret'], exposure: 'direct' }
const writeWorker = { mode: 'single', role: 'general-purpose', readOnly: false, tasks: ['use the server'] }
const grantFlag = '--pstack-mcp-grant'
const permissionBits = 0o777
const unreviewableLength = 8000
const privateFile = 0o600
// Windows reports writable bits, not POSIX owner and group permissions.
const windowsRegularFile = 0o666
const grantMode = process.platform === 'win32' ? windowsRegularFile : privateFile

async function project(servers: unknown) {
  const cwd = await repo()
  await mkdir(join(cwd, '.pi'))
  await writeFile(join(cwd, '.pi', 'mcp.json'), JSON.stringify({ mcpServers: servers }))
  await git(cwd, 'add', '.')
  await commit(cwd, 'project MCP config')
  return cwd
}

interface Options {
  confirm?: boolean | ((message: string) => boolean | Promise<boolean>)
  mode?: 'tui' | 'print'
  trusted?: boolean
}
function operator(cwd: string, { confirm = true, mode = 'tui', trusted = true }: Options = {}) {
  const runs: { args: string[]; cwd: string | undefined; grant?: unknown; mode?: number }[] = []
  const prompts: string[] = []
  const h: Host = host({
    cwd,
    mode,
    realGit: true,
    confirm: (_title, message) => {
      prompts.push(message)
      return typeof confirm === 'function' ? confirm(message) : confirm
    },
    execute: async (_bin, args, options) => {
      const grant = args.includes(grantFlag) ? flag(args, grantFlag) : undefined
      runs.push({
        args,
        cwd: options?.cwd,
        ...(grant && {
          grant: JSON.parse(await readFile(grant, 'utf8')),
          mode: (await stat(grant)).mode & permissionBits
        })
      })
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      return { code: 0, stdout: `report ${runs.length}`, stderr: '' }
    }
  })
  h.ctx.isProjectTrusted = () => trusted
  return { h, runs, prompts }
}

test('an approved write worker starts with the grant extension and file, never with project trust', async () => {
  const cwd = await project({ fixture: stdio })
  const { h, runs, prompts } = operator(cwd)

  const worker = fulfilled(
    delegated(await h.call('pstack_delegate', { ...writeWorker, mcpServers: ['fixture'] })).outputs
  )

  const [run] = runs
  expect(runs).toHaveLength(1)
  expect(run?.cwd, 'a detached checkout, not the parent').toBe(worker.path)
  expect(worker.path).not.toBe(cwd)
  const args = run?.args ?? []
  expect(loadedExtensions(args)).toStrictEqual([
    'builtin:mcp',
    'builtin:codemode',
    'builtin:tool-search',
    expect.stringMatching(/src[\\/]jobs[\\/]mcp-grant\.ts$/)
  ])
  expect(args).toContain('--no-approve')
  expect(args).not.toContain('--approve')
  expect(args).not.toContain('--no-mcp')
  const grant = flag(args, grantFlag)
  expect(grant).toBe(join(worker.sessionDir, 'mcp-grant.json'))
  expect(run?.grant).toStrictEqual({ servers: { fixture: stdio } })
  expect(run?.mode, 'private mode bits on POSIX, the platform default on Windows').toBe(grantMode)
  await expect(stat(grant ?? '')).rejects.toMatchObject({ code: 'ENOENT' })
  expect(JSON.parse(await readFile(join(worker.sessionDir, 'worker.json'), 'utf8'))).toMatchObject({
    readOnly: false,
    detached: true,
    mcpServers: ['fixture']
  })
  expect(prompts).toHaveLength(1)
  expect(prompts[0], 'the operator is shown the exact entry').toContain(JSON.stringify(stdio, null, 2))
  expect(JSON.stringify(h.entries), 'the session holds a digest, never the entry').not.toContain('literal-secret')
  expect(h.entries).toMatchObject([
    {
      customType: 'pstack.authorization',
      data: { action: 'mcp-worker', servers: [{ name: 'fixture', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }] }
    },
    {
      customType: 'pstack.worker',
      data: { workers: [expect.objectContaining({ id: worker.id, sessionDir: worker.sessionDir, status: 'queued' })] }
    },
    {
      customType: 'pstack.worker',
      data: { workers: [expect.objectContaining({ id: worker.id, sessionDir: worker.sessionDir, status: 'done' })] }
    }
  ])
})

test('the approval text shows control and invisible characters as escapes', async () => {
  const hidden = { ...stdio, args: ['safe.js', '\u202e', '\u009b', 'a\u2028b'] }
  const cwd = await project({ fixture: hidden })
  const { h, prompts } = operator(cwd)

  await h.call('pstack_delegate', { ...writeWorker, mcpServers: ['fixture'] })

  const [prompt = ''] = prompts
  expect(prompt).toContain('\\u202e')
  expect(prompt).toContain('\\u009b')
  expect(prompt).toContain('\\u2028')
  expect(prompt).not.toMatch(/[\u202e\u009b\u2028]/)
})

test('a write worker without mcpServers gets no grant and no prompt', async () => {
  const cwd = await project({ fixture: stdio })
  const { h, runs, prompts } = operator(cwd)

  await h.call('pstack_delegate', writeWorker)

  expect(runs[0]?.args).not.toContain(grantFlag)
  expect(prompts).toStrictEqual([])
})

test('a denied, unanswerable or untrusted request launches nothing', async () => {
  const cwd = await project({ fixture: stdio })
  const request = { ...writeWorker, mcpServers: ['fixture'] }
  const cases = [
    { options: { confirm: false }, failure: /not authorized/, asked: 1 },
    { options: { mode: 'print' as const }, failure: /interactive approval/, asked: 0 },
    { options: { trusted: false }, failure: /trusted project/, asked: 0 }
  ]
  for (const { options, failure, asked } of cases) {
    const { h, runs, prompts } = operator(cwd, options)
    await expect(h.call('pstack_delegate', request)).rejects.toThrow(failure)
    expect(runs).toStrictEqual([])
    expect(prompts).toHaveLength(asked)
    expect(h.entries).toStrictEqual([])
  }
})

test('read-only, Benny and over-long requests are refused before any approval is asked', async () => {
  const cwd = await project({ fixture: stdio, long: { ...stdio, args: ['x'.repeat(unreviewableLength)] } })
  const { h, runs, prompts } = operator(cwd)

  await expect(h.call('pstack_delegate', { ...writeWorker, readOnly: true, mcpServers: ['fixture'] })).rejects.toThrow(
    /need write workers/
  )
  await expect(
    h.call('pstack_delegate', { ...writeWorker, role: 'ci-watcher', mcpServers: ['fixture'] })
  ).rejects.toThrow(/need write workers/)
  await expect(h.call('pstack_delegate', { ...writeWorker, mcpServers: ['long'] })).rejects.toThrow(
    /too long to review/
  )
  vi.stubEnv('PSTACK_BENNY_RUN', '1')
  await expect(h.call('pstack_delegate', { ...writeWorker, mcpServers: ['fixture'] })).rejects.toThrow(/Benny/)
  await expect(h.call('pstack_delegate', { ...writeWorker, readOnly: true })).rejects.toThrow(/coordinator/)

  expect(runs).toStrictEqual([])
  expect(prompts).toStrictEqual([])
})

test('names that are not enabled project definitions are refused before any approval is asked', async () => {
  const cwd = await project({
    fixture: stdio,
    off: { ...stdio, enabled: false },
    override: { exposure: 'hidden' },
    login: { url: 'https://mcp.example.com/mcp', auth: { provider: 'anthropic' } },
    shadowed: stdio
  })
  const user = join(sandbox, 'mcp.json')
  await writeFile(user, JSON.stringify({ mcpServers: { shadowed: { command: 'user-level' } } }))
  onTestFinished(() => rm(user, { force: true }))
  const { h, runs, prompts } = operator(cwd)

  for (const name of ['missing', 'off', 'override', 'login', '__proto__']) {
    await expect(h.call('pstack_delegate', { ...writeWorker, mcpServers: [name] })).rejects.toThrow(
      /no enabled server definition/
    )
  }
  await expect(h.call('pstack_delegate', { ...writeWorker, mcpServers: ['shadowed'] })).rejects.toThrow(/user level/)
  await expect(h.call('pstack_delegate', { ...writeWorker, mcpServers: ['fixture', 'missing'] })).rejects.toThrow(
    /no enabled server definition/
  )

  expect(runs).toStrictEqual([])
  expect(prompts).toStrictEqual([])
})

test('a project without a readable MCP file cannot grant anything', async () => {
  const empty = await repo()
  const unreadable = await repo()
  await mkdir(join(unreadable, '.pi'))
  await writeFile(join(unreadable, '.pi', 'mcp.json'), '{ not json')

  for (const [cwd, failure] of [
    [empty, /no enabled server definition/],
    [unreadable, /Invalid JSON/]
  ] as const) {
    const { h, runs, prompts } = operator(cwd)
    await expect(h.call('pstack_delegate', { ...writeWorker, mcpServers: ['fixture'] })).rejects.toThrow(failure)
    expect([runs, prompts]).toStrictEqual([[], []])
  }
})

test('a request cancelled while the operator decides launches nothing and records nothing', async () => {
  const cwd = await project({ fixture: stdio })
  const cancel = new AbortController()
  const { h, runs } = operator(cwd, {
    confirm: () => {
      cancel.abort()
      return true
    }
  })

  await expect(h.call('pstack_delegate', { ...writeWorker, mcpServers: ['fixture'] }, cancel.signal)).rejects.toThrow()

  expect(runs).toStrictEqual([])
  expect(h.entries).toStrictEqual([])
})

test('a resumed worker is approved again for the entry as it stands, and its grant follows', async () => {
  const cwd = await project({ fixture: stdio })
  let approve = true
  const { h, runs, prompts } = operator(cwd, { confirm: () => approve })
  const first = fulfilled(
    delegated(await h.call('pstack_delegate', { ...writeWorker, mcpServers: ['fixture'] })).outputs
  )
  const changed = { ...stdio, args: ['changed.js'] }
  await writeFile(join(cwd, '.pi', 'mcp.json'), JSON.stringify({ mcpServers: { fixture: changed } }))
  const resume = { mode: 'single', tasks: ['continue'], resume: first.sessionDir }

  approve = false
  await expect(h.call('pstack_delegate', resume)).rejects.toThrow(/not authorized/)
  expect(prompts[1], 'the operator is shown the changed entry').toContain('changed.js')
  expect(runs, 'the denied resume started no process').toHaveLength(1)

  approve = true
  await h.call('pstack_delegate', resume)
  expect(prompts[2]).toContain('changed.js')
  expect(flag(runs[1]?.args, grantFlag)).toBe(join(first.sessionDir, 'mcp-grant.json'))
  expect(runs[1]?.grant).toStrictEqual({ servers: { fixture: changed } })
  await expect(stat(join(first.sessionDir, 'mcp-grant.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('a resume cannot name servers, and a worker record cannot smuggle a bad name', async () => {
  const cwd = await project({ fixture: stdio })
  const { h, runs } = operator(cwd)
  const first = fulfilled(
    delegated(await h.call('pstack_delegate', { ...writeWorker, mcpServers: ['fixture'] })).outputs
  )
  const resume = { mode: 'single', tasks: ['continue'], resume: first.sessionDir }

  await expect(h.call('pstack_delegate', { ...resume, mcpServers: ['fixture'] })).rejects.toThrow(
    /omit readOnly, mcpServers/
  )
  const record = JSON.parse(await readFile(join(first.sessionDir, 'worker.json'), 'utf8'))
  await writeFile(join(first.sessionDir, 'worker.json'), JSON.stringify({ ...record, mcpServers: ['../escape'] }))
  await expect(h.call('pstack_delegate', resume)).rejects.toThrow(/Invalid worker record/)

  expect(runs).toHaveLength(1)
})

test('only a write worker outside a Benny run is given the grant extension', () => {
  const base = { model: 'anthropic/claude', thinking: 'high', sessionDir: '/s', sessionId: 'w', prompt: 'go' } as const
  const write = workerArgs({ ...base, readOnly: false, mcpGrant: '/s/mcp-grant.json' })
  expect(flag(write, grantFlag)).toBe('/s/mcp-grant.json')
  expect(write.indexOf(grantFlag)).toBeLessThan(write.indexOf('--'))
  expect(workerArgs({ ...base, readOnly: false })).not.toContain(grantFlag)

  const read = workerArgs({ ...base, readOnly: true, mcpGrant: '/s/mcp-grant.json' })
  expect(read).not.toContain(grantFlag)
  expect(read).toContain('--no-mcp')
  vi.stubEnv('PSTACK_BENNY_RUN', '1')
  const benny = workerArgs({ ...base, readOnly: false, mcpGrant: '/s/mcp-grant.json' })
  expect(benny).not.toContain(grantFlag)
  expect(benny).toContain('--no-mcp')
  expect(loadedExtensions(benny)).toStrictEqual([])
})
