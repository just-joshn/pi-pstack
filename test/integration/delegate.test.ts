import assert from 'node:assert/strict'
import { access, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { expect, onTestFinished, test } from 'vitest'

import { srcDir } from '../../src/lib/catalog.ts'
import { configFile, delegated, fulfilled, type Host, host, model, noRepository, sandbox, swarm } from './host.ts'
import { audited, git, repo } from './repo.ts'
import { flag, loadedExtensions, nth } from './support.ts'

// The fake host must register its worker-process mock before loading delegation.
const { workerArgs, workerRoles } = await import('../../src/delegate.ts')

const agentContractCount = 4
const defaultReviewerSeats = 3
const resumeStartDelayMs = 50

test('swarm preserves reports, errors, order and read-only tool restrictions', async () => {
  const cwd = sandbox
  const h = host({
    execute: async (bin, args) => {
      if (bin === 'git') {
        const stdout = args[0] === 'diff' ? 'parent diff' : args[0] === 'rev-parse' ? cwd : ''
        return { code: 0, stdout, stderr: '' }
      }
      expect(flag(args, '--tools')).toBe('read,grep,find,ls')
      expect(args.includes('--no-extensions')).toBeTruthy()
      expect(args.includes('--no-mcp')).toBeTruthy()
      expect(args.at(-2)).toBe('--')
      const failed = args.at(-1)?.includes('task failure')
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{"type":"session"}')
      return { code: failed ? 1 : 0, stdout: failed ? 'bad output' : 'good output', stderr: '' }
    }
  })
  const output = delegated(
    await h.call('pstack_delegate', {
      mode: 'swarm',
      tasks: ['task failure', 'task success'],
      concurrency: 2
    })
  )
  const [first] = output.outputs
  expect(first?.status === 'rejected' ? first.reason : '').toMatch(/failed \(1\)/)
  const second = fulfilled(output.outputs, 1)
  expect(await readFile(second.report, 'utf8')).toBe('good output')
  expect(await readFile(join(output.dir, 'parent.diff'), 'utf8')).toBe('parent diff')
  expect(second.transcript?.endsWith('session.jsonl')).toBeTruthy()
})

test('a worker that leaves several session files reports no single transcript', async () => {
  const h = host({
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      const sessionDir = flag(args, '--session-dir') ?? ''
      await Promise.all(['one.jsonl', 'two.jsonl'].map((name) => writeFile(join(sessionDir, name), '{}')))
      return { code: 0, stdout: 'worker report', stderr: '' }
    }
  })
  const output = delegated(await h.call('pstack_delegate', swarm))
  expect(fulfilled(output.outputs).transcript).toBe(null)
})

test("a write worker starts in a real detached worktree without asking, as upstream's do", async () => {
  const cwd = await repo()
  const launchedIn: (string | undefined)[] = []
  const h: Host = host({
    mode: 'print',
    cwd,
    realGit: true,
    confirm: () => assert.fail('reversible work proceeds without asking'),
    execute: async (_, args, options) => {
      launchedIn.push(options?.cwd)
      expect(flag(args, '--tools')).toBe('read,grep,find,ls,bash,edit,write,codemode,tool_search')
      return { code: 0, stdout: 'mock worker', stderr: '' }
    }
  })
  const task = { mode: 'single', tasks: ['write'], readOnly: false }
  const worker = fulfilled(delegated(await h.call('pstack_delegate', task)).outputs)
  expect(worker.path).not.toBe(cwd)
  expect(launchedIn).toStrictEqual([worker.path])
  expect(await git(worker.path, 'branch', '--show-current')).toBe('')
})

test("a running write worker's worktree is reported active and cannot be removed", async () => {
  const cwd = await repo()
  const seen: (boolean | undefined)[] = []
  const h: Host = host({
    mode: 'rpc',
    cwd,
    realGit: true,
    confirm: true,
    execute: async (_, _args, options) => {
      const path = options?.cwd ?? ''
      const audit = await h.call('pstack_worktree', { action: 'audit' })
      seen.push(audited(audit, path)?.activeWorker)
      const name = basename(path)
      await expect(() => h.call('pstack_worktree', { action: 'remove', name, base: 'HEAD' })).rejects.toThrow(
        /inactive/
      )
      return { code: 0, stdout: 'mock worker', stderr: '' }
    }
  })
  const task = { mode: 'single', tasks: ['write'], readOnly: false }
  const worker = fulfilled(delegated(await h.call('pstack_delegate', task)).outputs)
  expect(seen).toStrictEqual([true])
  const after = audited(await h.call('pstack_worktree', { action: 'audit' }), worker.path)
  expect(after?.activeWorker).toBe(false)
})

test('a worker is told when the parent diff could not be captured', async () => {
  const prompts: string[] = []
  const h = host({
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      prompts.push(args.at(-1) ?? '')
      return { code: 0, stdout: 'ok', stderr: '' }
    }
  })
  await h.call('pstack_delegate', swarm)
  expect(nth(prompts, 0)).toMatch(/Parent diff artifact unavailable/)
})

test('an arena with no usable judge skips the judge, as upstream does', async () => {
  onTestFinished(() => rm(configFile, { force: true }))
  const h = host({
    confirm: true,
    execute: async (bin) => (bin === 'git' ? noRepository : { code: 0, stdout: 'worker report', stderr: '' })
  })
  await h.cmd(
    'setup-pstack',
    JSON.stringify({
      roles: {
        'arena runners': ['auto', 'inherit-parent'],
        'arena cross-judge pool': ['openai/gpt']
      }
    })
  )
  h.ctx.scopedModels = [{ model: model('anthropic', 'claude') }]
  const tasks = ['review']
  const result = delegated(await h.call('pstack_delegate', { mode: 'single', tasks }))
  expect(fulfilled(result.outputs).model).toBe('anthropic/claude')
  const workers = () => h.executions.filter(([bin]) => bin !== 'git').length
  const runs = workers()
  const arena = delegated(await h.call('pstack_delegate', { mode: 'arena', tasks, rubric: 'quality' }))
  expect(workers(), 'the candidates run without a judge').toBe(runs + 2)
  expect(arena.judgment?.status ?? '').toMatch(/skipped: no available judge/)
})

test('worker flags disable nested extensions, MCP for readers, and writes for reviewers', () => {
  const base = {
    model: 'anthropic/claude',
    thinking: 'high' as const,
    sessionDir: '/tmp/pstack',
    sessionId: 'worker-1',
    prompt: '--not-a-flag'
  }
  const read = workerArgs({ ...base, readOnly: true }),
    write = workerArgs({ ...base, readOnly: false })
  expect(read.includes('--no-mcp')).toBeTruthy()
  expect(!write.includes('--no-mcp'), "a writing worker keeps MCP tools, as upstream's agent mode does").toBeTruthy()
  expect(write.includes('--no-extensions')).toBeTruthy()
  const builtins = loadedExtensions(write)
  expect(builtins, '--no-extensions also drops the built-in extensions that reach MCP tools').toStrictEqual([
    'builtin:mcp',
    'builtin:codemode',
    'builtin:tool-search'
  ])
  expect(read.includes('--no-extensions')).toBeTruthy()
  expect(flag(read, '--tools')).toBe('read,grep,find,ls')
  expect(flag(write, '--tools')).toBe('read,grep,find,ls,bash,edit,write,codemode,tool_search')
  expect(read.slice(-2)).toStrictEqual(['--', '--not-a-flag'])
  expect(!read.includes('-e')).toBeTruthy()
  const provided = workerArgs({ ...base, readOnly: true, extension: '/provider.ts' })
  expect(flag(provided, '-e')).toBe('/provider.ts')
  expect(provided.includes('--no-extensions')).toBeTruthy()
  expect(provided.indexOf('-e') < provided.indexOf('--')).toBeTruthy()
})

test('every worker role with a contract has its file in agents/', async () => {
  const contracts = [...workerRoles.values()].flatMap((role) => role.contract ?? [])
  expect(contracts.length).toBe(agentContractCount)
  await Promise.all(contracts.map((contract) => access(join(srcDir, 'agents', contract))))
})

function recordingHost() {
  const runs: { args: string[]; cwd: string | undefined }[] = []
  const h = host({
    execute: async (bin, args, options) => {
      if (bin === 'git') return noRepository
      runs.push({ args, cwd: options?.cwd })
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      return { code: 0, stdout: `report ${runs.length}`, stderr: '' }
    }
  })
  return { h, runs }
}

test('the kickoff starts with worker.md and adds no rule that overrides it', async () => {
  const { h, runs } = recordingHost()
  await h.call('pstack_delegate', { mode: 'single', tasks: ['open the PR'] })
  const prompt = nth(runs, 0).args.at(-1) ?? ''
  const worker = join(srcDir, 'skills', 'poteto-mode', 'worker.md')
  expect(prompt.startsWith(`Read ${worker} before anything else.\n`)).toBeTruthy()
  expect(prompt.includes(await readFile(worker, 'utf8'))).toBeTruthy()
  expect(prompt.includes(await readFile(join(srcDir, 'skills', 'poteto-mode', 'SKILL.md'), 'utf8'))).toBeTruthy()
  expect(prompt).not.toMatch(/external side effects/)
})

test('a worker runs on the model and thinking level its caller passes; panels keep theirs', async () => {
  const { h, runs } = recordingHost()
  await h.call('pstack_delegate', {
    mode: 'swarm',
    tasks: ['a', 'b'],
    model: 'inherit-parent',
    thinking: 'low'
  })
  for (const { args } of runs) {
    expect(flag(args, '--model')).toBe('anthropic/claude')
    expect(flag(args, '--thinking')).toBe('low')
  }
  await Promise.all(
    [{ model: 'openai/gpt' }, { thinking: 'high' }].map((extra) =>
      expect(() => h.call('pstack_delegate', { mode: 'interrogate', tasks: ['review'], ...extra })).rejects.toThrow(
        /Panel seats use their configured models/
      )
    )
  )
  expect(runs.length).toBe(2)
})

test("resume continues a worker's own session in its own checkout with the follow-up only", async () => {
  const { h, runs } = recordingHost()
  const first = fulfilled(
    delegated(await h.call('pstack_delegate', { mode: 'single', tasks: ['start'], thinking: 'medium' })).outputs
  )
  const resumed = fulfilled(
    delegated(
      await h.call('pstack_delegate', {
        mode: 'single',
        tasks: ['now fix the failing test'],
        resume: first.sessionDir
      })
    ).outputs
  )
  const [start, follow] = [nth(runs, 0), nth(runs, 1)]
  for (const name of ['--session-dir', '--session-id', '--model', '--thinking', '--tools'])
    expect(flag(follow.args, name), name).toBe(flag(start.args, name))
  expect(follow.cwd).toBe(start.cwd)
  expect(follow.args.at(-1)).toBe('now fix the failing test')
  expect(await readFile(resumed.report, 'utf8')).toBe('report 2')
  expect(resumed.sessionDir).toBe(first.sessionDir)

  await expect(() => h.call('pstack_delegate', { mode: 'single', tasks: ['x'], resume: '/tmp' })).rejects.toThrow(
    /Resume a worker session under/
  )
  await Promise.all(
    [{ mode: 'swarm' }, { model: 'openai/gpt' }].map((bad) =>
      expect(() =>
        h.call('pstack_delegate', {
          mode: 'single',
          tasks: ['x'],
          resume: first.sessionDir,
          ...bad
        })
      ).rejects.toThrow(/Resume takes mode single/)
    )
  )
  expect(runs.length).toBe(2)
})

test('interrogate adversaries run in their own writable worktrees to prove findings', async () => {
  const cwd = await repo()
  const launched: { tools: string | undefined; cwd: string | undefined }[] = []
  const h: Host = host({
    cwd,
    realGit: true,
    execute: async (_, args, options) => {
      launched.push({ tools: flag(args, '--tools'), cwd: options?.cwd })
      return { code: 0, stdout: 'no verified findings', stderr: '' }
    }
  })
  await h.call('pstack_delegate', { mode: 'interrogate', tasks: ['break this change'] })
  expect(launched.length, 'one adversary per default reviewer seat').toBe(defaultReviewerSeats)
  for (const worker of launched) {
    expect(worker.tools).toBe('read,grep,find,ls,bash,edit,write,codemode,tool_search')
    expect(worker.cwd).not.toBe(cwd)
  }
  expect(new Set(launched.map((w) => w.cwd)).size).toBe(defaultReviewerSeats)
  launched.length = 0
  await h.call('pstack_delegate', { mode: 'interrogate', tasks: ['review'], readOnly: true })
  for (const worker of launched) {
    expect(worker.tools, 'an explicit readOnly: true is honored').toBe('read,grep,find,ls')
    expect(worker.cwd).toBe(cwd)
  }
})

test("a caller picks a panel's seats or a race's per-arm models for one call", async () => {
  const { h, runs } = recordingHost()
  await h.call('pstack_delegate', {
    mode: 'swarm',
    tasks: ['arm A', 'arm B'],
    models: ['openai/gpt', 'google/gemini']
  })
  const arms = runs.map(({ args }) => {
    const task = args.at(-1)?.split('Assigned task: ')[1]?.split('\n')[0]
    return `${task} on ${flag(args, '--model')}`
  })
  expect(arms.toSorted((a, b) => a.localeCompare(b))).toStrictEqual(['arm A on openai/gpt', 'arm B on google/gemini'])
  const panel = delegated(
    await h.call('pstack_delegate', {
      mode: 'arena',
      tasks: ['design'],
      rubric: 'quality',
      models: ['openai/gpt', 'openai/gpt', 'inherit-parent']
    })
  )
  expect(panel.outputs.map((_, i) => fulfilled(panel.outputs, i).model)).toStrictEqual([
    'openai/gpt',
    'openai/gpt',
    'anthropic/claude'
  ])
  await Promise.all(
    [
      { mode: 'swarm', tasks: ['a'], models: ['x/y', 'z/w'] },
      { mode: 'single', tasks: ['a'], models: ['openai/gpt'] },
      { mode: 'swarm', tasks: ['a'], models: ['openai/gpt'], model: 'openai/gpt' },
      { mode: 'arena', tasks: ['a'], rubric: 'r', models: ['openai/gpt'] }
    ].map((bad) => expect(() => h.call('pstack_delegate', bad)).rejects.toThrow())
  )
})

test('two resumes of one read-only worker cannot run at once, and resume never runs in the background', async () => {
  const gate = Promise.withResolvers<void>()
  let calls = 0
  const h = host({
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      calls += 1
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      if (calls === 2) await gate.promise
      return { code: 0, stdout: 'report', stderr: '' }
    }
  })
  const first = fulfilled(delegated(await h.call('pstack_delegate', { mode: 'single', tasks: ['start'] })).outputs)
  const resume = { mode: 'single', tasks: ['more'], resume: first.sessionDir }
  const running = h.call('pstack_delegate', resume)
  await new Promise((resolve) => setTimeout(resolve, resumeStartDelayMs))
  await expect(() => h.call('pstack_delegate', resume)).rejects.toThrow(/is still running/)
  gate.resolve()
  await running
  await expect(() => h.call('pstack_delegate', { ...resume, background: true })).rejects.toThrow(
    /Resume runs in the foreground/
  )
  expect(calls).toBe(2)
})

test('a resume refuses options that would change the worker it continues', async () => {
  const { h, runs } = recordingHost()
  const first = fulfilled(delegated(await h.call('pstack_delegate', { mode: 'single', tasks: ['start'] })).outputs)
  for (const changed of [{ readOnly: true }, { role: 'comment-sicko' }, { base: 'main' }]) {
    await expect(() =>
      h.call('pstack_delegate', {
        mode: 'single',
        tasks: ['more'],
        resume: first.sessionDir,
        ...changed
      })
    ).rejects.toThrow(/Resume continues the worker as it was/)
  }
  expect(runs.length).toBe(1)
})

test('a worker whose first launch left no session cannot be resumed', async () => {
  const h = host({
    execute: async (bin) => (bin === 'git' ? noRepository : { code: 1, stdout: '', stderr: 'crashed at startup' })
  })
  const response = await h.call('pstack_delegate', { mode: 'single', tasks: ['x'] })
  expect(response.isError).toBe(true)
  const [failed] = delegated(response).outputs
  expect(failed?.status).toBe('rejected')
  expect(!JSON.stringify(response).includes('crashed at startup')).toBeTruthy()
  const [batch = ''] = await readdir(join(h.artifacts, 'workers'))
  const entries = await readdir(join(h.artifacts, 'workers', batch))
  const id = entries.find((f) => !f.includes('.')) ?? ''
  const sessionDir = join(h.artifacts, 'workers', batch, id)
  await expect(() =>
    h.call('pstack_delegate', { mode: 'single', tasks: ['more'], resume: sessionDir })
  ).rejects.toThrow(/has no session to resume/)
})

test('two resumes of one worker started together cannot both run', async () => {
  const { h, runs } = recordingHost()
  const first = fulfilled(delegated(await h.call('pstack_delegate', { mode: 'single', tasks: ['start'] })).outputs)
  const resume = { mode: 'single', tasks: ['more'], resume: first.sessionDir }
  const results = await Promise.allSettled([h.call('pstack_delegate', resume), h.call('pstack_delegate', resume)])
  expect(results.map((r) => r.status).toSorted()).toStrictEqual(['fulfilled', 'rejected'])
  expect(runs.length).toBe(2)
})
