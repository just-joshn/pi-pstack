import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { type FixtureRequest, fixture } from '../helpers/model-fixture.mts'
import { createFixtureSession } from '../helpers/session.ts'

const exec = promisify(execFile)
const written = 'from worker'
const missingCommitWords = 5

function respond(request: FixtureRequest) {
  const first = JSON.stringify(request.messages.find((message) => message.role === 'user')?.content ?? '')
  const end = request.messages.at(-1)
  const tool = end?.role === 'tool' ? JSON.stringify(end.content) : undefined
  if (first.includes('worker.md before anything else'))
    return tool ? { text: tool } : { calls: [{ name: 'write', args: { path: 'notes/out.txt', content: written } }] }
  if (!tool) {
    const base = /base ([a-f0-9]{40})/.exec(JSON.stringify(end?.content ?? ''))?.[1]
    const args = { role: 'bug-fix', access: 'worktree', brief: 'Write notes/out.txt', ...(base ? { base } : {}) }
    return { calls: [{ name: 'pstack_delegate', args }] }
  }
  const id = /Started ([a-f0-9-]{36})/.exec(tool)?.[1]
  return id ? { calls: [{ name: 'pstack_workers', args: { action: 'wait', ids: [id] } }] } : { text: tool }
}

async function writableSession(cwd: string) {
  const fx = await fixture(respond)
  const confirmations: string[] = []
  const { session, ui } = await createFixtureSession({ ...fx, cwd: join(fx.cwd, cwd) }, 'rpc', true)
  await session.bindExtensions({
    mode: 'rpc',
    uiContext: {
      ...ui,
      confirm: async (title) => {
        confirmations.push(title)
        return true
      }
    }
  })
  return { fx, session, confirmations }
}

async function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  await exec('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, env })
}

it('starts a writable worker in the matching subdirectory of its checkout', async () => {
  const { fx: workspace, session } = await writableSession('pkg')
  try {
    await mkdir(join(workspace.cwd, 'pkg', 'notes'), { recursive: true })
    await writeFile(join(workspace.cwd, 'pkg', 'app.txt'), 'APP')
    await git(workspace.cwd, workspace.env, 'init', '-q')
    await git(workspace.cwd, workspace.env, 'add', '.')
    await git(workspace.cwd, workspace.env, 'commit', '-qm', 'pkg')
    await session.prompt('Delegate a write')
    const start = session.messages.find(
      (message) => message.role === 'toolResult' && message.toolName === 'pstack_delegate'
    )
    const details: unknown = start?.role === 'toolResult' ? start.details : undefined
    const cwd = details && typeof details === 'object' && 'cwd' in details ? String(details.cwd) : ''
    expect(cwd).toMatch(/[/\\]checkout[/\\]pkg$/)
    expect(session.getLastAssistantText()).toMatch(/complete/)
    expect(await readFile(join(cwd, 'notes', 'out.txt'), 'utf8')).toBe(written)
    await expect(readdir(join(cwd, '..', 'notes'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    session.dispose()
    await workspace.close()
  }
})

it('refuses writable delegation outside Git before asking and leaves no delegate directory', async () => {
  const { fx, session, confirmations } = await writableSession('.')
  try {
    await session.prompt('Delegate a write')
    expect(session.getLastAssistantText()).toContain(
      'Writable delegation needs a Git repository with at least one commit.'
    )
    expect(confirmations).toEqual([])
    await expect(readdir(join(fx.agent, 'pstack', 'delegates'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('refuses writable delegation in a repository without commits', async () => {
  const { fx, session, confirmations } = await writableSession('.')
  try {
    await git(fx.cwd, fx.env, 'init', '-q')
    await session.prompt('Delegate a write')
    expect(session.getLastAssistantText()).toContain(
      'Writable delegation needs a Git repository with at least one commit.'
    )
    expect(confirmations).toEqual([])
    await expect(readdir(join(fx.agent, 'pstack', 'delegates'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('names a base commit that is not in the repository before asking', async () => {
  const { fx, session, confirmations } = await writableSession('.')
  try {
    await git(fx.cwd, fx.env, 'init', '-q')
    await git(fx.cwd, fx.env, 'commit', '--allow-empty', '-qm', 'root')
    const missing = 'deadbeef'.repeat(missingCommitWords)
    await session.prompt(`Delegate a write from base ${missing}`)
    expect(session.getLastAssistantText()).toContain('The base commit is not in this Git repository.')
    expect(confirmations).toEqual([])
  } finally {
    session.dispose()
    await fx.close()
  }
})

it.each([
  ['missing from', false],
  ['a link out of', true]
])('refuses a start directory %s the base checkout and removes the worktree', async (_case, linked) => {
  const { fx, session } = await writableSession('pkg')
  const outside = join(fx.root, 'outside')
  try {
    await git(fx.cwd, fx.env, 'init', '-q')
    await mkdir(outside)
    if (linked) await symlink(outside, join(fx.cwd, 'pkg'))
    await git(fx.cwd, fx.env, 'add', '-A')
    await git(fx.cwd, fx.env, 'commit', '--allow-empty', '-qm', 'old')
    const base = (await exec('git', ['rev-parse', 'HEAD'], { cwd: fx.cwd, env: fx.env })).stdout.trim()
    await rm(join(fx.cwd, 'pkg'), { force: true })
    await mkdir(join(fx.cwd, 'pkg'))
    await session.prompt(`Delegate a write from base ${base}`)
    expect(session.getLastAssistantText()).toContain('The worker cannot start in pkg/')
    const worktrees = await exec('git', ['worktree', 'list', '--porcelain'], { cwd: fx.cwd, env: fx.env })
    expect(worktrees.stdout).not.toContain('checkout')
    expect(await readdir(outside)).toEqual([])
    await expect(readdir(join(fx.agent, 'pstack', 'delegates'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    session.dispose()
    await fx.close()
  }
})
