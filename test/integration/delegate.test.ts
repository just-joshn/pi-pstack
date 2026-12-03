import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { expect, onTestFinished, test } from 'vitest'

import { initTheme } from '@earendil-works/pi-coding-agent'
import { packageRoot } from '../../src/lib/resources.ts'
import { isRecord } from '../../src/lib/validation.ts'
import type { WorkerUsage } from '../../src/lib/usage.ts'
import type { WorkerDetail } from '../../src/ui.ts'
import {
  configFile,
  delegated,
  fulfilled,
  type Host,
  host,
  model,
  noRepository,
  sandbox,
  swarm,
  readResult,
  type ToolResponse,
  type ToolUpdate
} from './host.ts'
import { audited, git, repo } from './repo.ts'
import { flag, loadedExtensions, nth } from './support.ts'

initTheme('dark', false)
const { workerArgs, workerRoles } = await import('../../src/internal/delegate.ts')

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
  const arenaResponse = await h.call('pstack_delegate', { mode: 'arena', tasks, rubric: 'quality' })
  const arena = delegated(arenaResponse)
  expect(workers(), 'the candidates run without a judge').toBe(runs + 2)
  expect(arena.judgment?.status ?? '').toMatch(/skipped: no available judge/)
  expect(h.render('pstack_delegate', arenaResponse, false).render(viewWidth).join('\n')).toContain(
    'Judgment: skipped: no available judge'
  )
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
  await Promise.all(contracts.map((contract) => access(join(packageRoot, 'agents', contract))))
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
  const worker = join(packageRoot, 'skills', 'poteto-mode', 'worker.md')
  expect(prompt.startsWith(`Read ${worker} before anything else.\n`)).toBeTruthy()
  expect(prompt.includes(await readFile(worker, 'utf8'))).toBeTruthy()
  expect(prompt.includes(`File: ${join(packageRoot, 'skills', 'poteto-mode', 'SKILL.md')}\n`)).toBeTruthy()
  expect(prompt.includes(await readFile(join(packageRoot, 'skills', 'poteto-mode', 'SKILL.md'), 'utf8'))).toBeTruthy()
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
  const outside = await mkdtemp(join(tmpdir(), 'pstack-outside-worker-'))
  onTestFinished(() => rm(outside, { recursive: true, force: true }))
  const linkPath = join(h.artifacts, 'workers', 'escape-link')
  await symlink(outside, linkPath)
  await expect(() => h.call('pstack_delegate', { mode: 'single', tasks: ['x'], resume: linkPath })).rejects.toThrow(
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

const isWorkerDetail = (value: unknown): value is WorkerDetail =>
  isRecord(value) && typeof value.id === 'string' && typeof value.model === 'string' && typeof value.status === 'string'

function workersOf(response: ToolResponse) {
  const details = response.details
  assert(isRecord(details) && Array.isArray(details.workers), 'the result carries no worker details')
  const workers = details.workers.filter(isWorkerDetail)
  assert(workers.length === details.workers.length, 'a worker row is malformed')
  return workers
}

const noUpdates = 0
const viewWidth = 100
const spendOutputTokens = 8
const spendInputStep = 100
const spendCostStep = 0.01
const spendPerWorker = { turns: 2, input: 40, cost: 0.5 }

const spend = (turns: number, input: number, cost: number): WorkerUsage => ({
  turns,
  input,
  output: spendOutputTokens,
  cacheRead: 0,
  cacheWrite: 0,
  cost,
  missingCost: false,
  contextTokens: input + spendOutputTokens
})

test('the result carries each worker’s usage, status and report in task order', async () => {
  const h = host({
    execute: async (bin) => (bin === 'git' ? noRepository : { code: 0, stdout: 'worker report', stderr: '' }),
    usage: (index) => spend(index + 1, spendInputStep * (index + 1), spendCostStep * (index + 1))
  })
  const response = await h.call('pstack_delegate', { mode: 'swarm', tasks: ['first', 'second'], concurrency: 1 })
  const workers = workersOf(response)
  expect(workers.map((worker) => worker.status)).toStrictEqual(['success', 'success'])
  const finished = workers.filter((worker) => worker.status === 'success')
  expect(finished.map((worker) => worker.usage.turns)).toStrictEqual([1, 2])
  expect(finished.map((worker) => worker.usage.cost)).toStrictEqual([spendCostStep, spendCostStep + spendCostStep])
  expect(finished.every((worker) => worker.summary === 'worker report')).toBeTruthy()
  expect(finished.every((worker) => worker.report.endsWith('.txt'))).toBeTruthy()
  expect(delegated(response).outputs.map((entry) => entry.status)).toStrictEqual(['fulfilled', 'fulfilled'])
})

test('a failed worker keeps its reason, partial usage and report while the model output stays JSON', async () => {
  const h = host({
    execute: async (bin) => (bin === 'git' ? noRepository : { code: 1, stdout: 'partial findings', stderr: 'crash' }),
    usage: () => spend(spendPerWorker.turns, spendPerWorker.input, spendPerWorker.cost)
  })
  const response = await h.call('pstack_delegate', { mode: 'single', tasks: ['review'] })
  const [worker] = workersOf(response)
  expect(worker?.status).toBe('failed')
  expect(worker?.status === 'failed' ? worker.reason : '').toBe('1')
  expect(worker?.status === 'failed' ? worker.summary : '').toBe('partial findings')
  expect(worker?.status === 'failed' ? worker.usage.cost : null).toBe(spendPerWorker.cost)
  expect(response.isError).toBe(true)
  expect(!JSON.stringify(delegated(response)).includes('partial findings')).toBeTruthy()
})

test('a foreground batch streams the finished worker without waiting for a held worker', async () => {
  const release = Promise.withResolvers<void>()
  const updates: ToolUpdate[] = []
  const h = host({
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      if (args.at(-1)?.includes('slow')) await release.promise
      return { code: 0, stdout: 'report', stderr: '' }
    }
  })
  const call = h.call(
    'pstack_delegate',
    { mode: 'swarm', tasks: ['slow', 'fast'], concurrency: 2 },
    { onUpdate: (update) => updates.push(update) }
  )
  try {
    await expect.poll(() => updates.length > noUpdates).toBe(true)
    const planned = workersOf(updates[0] ?? { content: [] })
    expect(planned.map((worker) => worker.status)).toStrictEqual(['queued', 'queued'])
    const slowId = planned[0]?.id
    const sawTool = () =>
      updates.some((update) =>
        workersOf(update).some(
          (worker) => worker.id === slowId && worker.status === 'running' && worker.activity.tool === 'bash'
        )
      )
    await expect.poll(sawTool).toBe(true)
    await expect
      .poll(() => workersOf(updates.at(-1) ?? { content: [] }).map((worker) => worker.status))
      .toStrictEqual(['running', 'success'])
  } finally {
    release.resolve()
  }
  const workers = workersOf(await call)
  expect(workers.map((worker) => worker.id)).toStrictEqual(
    workersOf(updates[0] ?? { content: [] }).map((worker) => worker.id)
  )
  expect(workers.map((worker) => worker.status)).toStrictEqual(['success', 'success'])
})

test('one Ctrl+C aborts the workers instead of quitting Pi, and queued work never starts', async () => {
  const controller = new AbortController()
  const started: string[] = []
  const h = host({
    abort: () => controller.abort(),
    execute: async (bin, args, options) => {
      if (bin === 'git') return noRepository
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      const stop = options?.signal
      assert(stop, 'The worker must receive the cancellation signal')
      const cancelled = stop.aborted
        ? Promise.resolve()
        : new Promise<void>((resolve) => stop.addEventListener('abort', () => resolve(), { once: true }))
      started.push(args.at(-1)?.split('Assigned task: ')[1]?.split('\n')[0] ?? '')
      await cancelled
      return { code: 0, stdout: '', stderr: '' }
    }
  })
  const call = h.call(
    'pstack_delegate',
    { mode: 'swarm', tasks: ['one', 'two'], concurrency: 1 },
    {
      signal: controller.signal
    }
  )
  await expect.poll(() => started.length).toBe(1)
  const [handler] = [...h.terminalInputs]
  assert(handler, 'Ctrl+C is not subscribed while a foreground call runs')
  expect(handler('\u001b')).toBe(undefined)
  expect(handler('\u001b[99;5:3u')).toBe(undefined)
  expect(h.aborts).toStrictEqual([])
  expect(handler('\u0003')).toStrictEqual({ consume: true })
  expect(h.aborts).toStrictEqual(['aborted'])
  const workers = workersOf(await call)
  expect(workers.map((worker) => worker.status)).toStrictEqual(['stopped', 'stopped'])
  expect(started).toStrictEqual(['one'])
  expect(h.terminalInputs.size).toBe(0)
})

test('stopping a queued worker through pstack_workers displays it as stopped', async () => {
  const release = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const updates: ToolUpdate[] = []
  const h = host({
    execute: async (bin) => {
      if (bin === 'git') return noRepository
      started.resolve()
      await release.promise
      return { code: 0, stdout: 'done', stderr: '' }
    }
  })
  const call = h.call(
    'pstack_delegate',
    { mode: 'swarm', tasks: ['one', 'two'], concurrency: 1 },
    { onUpdate: (update) => updates.push(update) }
  )
  await started.promise
  const queued = workersOf(updates[0] ?? { content: [] })[1]
  assert(queued)
  await h.call('pstack_workers', { action: 'stop', id: queued.id })
  release.resolve()
  expect(workersOf(await call).map((worker) => worker.status)).toStrictEqual(['success', 'stopped'])
})

test('Ctrl+C is subscribed only while a foreground TUI call runs, and released when delegation fails', async () => {
  const subscribed: number[] = []
  const h: Host = host({
    mode: 'tui',
    execute: async (bin) => {
      if (bin === 'git') return noRepository
      subscribed.push(h.terminalInputs.size)
      return { code: 0, stdout: 'ok', stderr: '' }
    }
  })
  await h.call('pstack_delegate', swarm)
  expect(subscribed).toStrictEqual([1])
  expect(h.terminalInputs.size).toBe(0)
  await expect(() => h.call('pstack_delegate', { mode: 'single', tasks: ['a', 'b'] })).rejects.toThrow(
    /one shared task/
  )
  expect(h.terminalInputs.size).toBe(0)
  expect(h.aborts).toStrictEqual([])
})

test('a non-TUI session and a background call subscribe to no terminal input', async () => {
  const subscribed: number[] = []
  const h: Host = host({
    mode: 'print',
    execute: async (bin) => {
      if (bin === 'git') return noRepository
      subscribed.push(h.terminalInputs.size)
      return { code: 0, stdout: 'ok', stderr: '' }
    }
  })
  await h.call('pstack_delegate', swarm)
  expect(subscribed).toStrictEqual([0])
  const background = await h.call('pstack_delegate', { ...swarm, background: true })
  expect(h.terminalInputs.size).toBe(0)
  expect(workersOf(background)).toStrictEqual([])
  const payload = readResult(background)
  expect(isRecord(payload) && Array.isArray(payload.background) && payload.background.length).toBe(1)
})

test('a resume reports only that invocation’s usage, not the resumed session total', async () => {
  const h = host({
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      return { code: 0, stdout: 'report', stderr: '' }
    },
    usage: (index) => spend(index + 1, spendInputStep, spendCostStep)
  })
  const first = fulfilled(delegated(await h.call('pstack_delegate', { mode: 'single', tasks: ['start'] })).outputs)
  const resumed = await h.call('pstack_delegate', { mode: 'single', tasks: ['more'], resume: first.sessionDir })
  const workers = workersOf(resumed)
  expect(workers.map((worker) => worker.id)).toStrictEqual([first.id])
  expect(workers.map((worker) => worker.status)).toStrictEqual(['success'])
  expect(workers[0]?.status === 'success' ? workers[0].usage.turns : 0).toBe(spendPerWorker.turns)
})

test('a failed resume preserves its tool error text and shows the current run’s usage', async () => {
  const h = host({
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      if (args.at(-1) === 'fail this follow-up') return { code: 1, stdout: 'partial report', stderr: '' }
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      return { code: 0, stdout: 'first report', stderr: '' }
    },
    usage: (index) => spend(index + 1, spendInputStep, spendCostStep)
  })
  const first = fulfilled(delegated(await h.call('pstack_delegate', { mode: 'single', tasks: ['start'] })).outputs)
  const response = await h.call('pstack_delegate', {
    mode: 'single',
    tasks: ['fail this follow-up'],
    resume: first.sessionDir
  })
  expect(response.isError).toBe(true)
  expect(response.content[0]?.text).toContain(`Worker ${first.id} failed (1); inspect`)
  const [worker] = workersOf(response)
  expect(worker).toMatchObject({ id: first.id, status: 'failed', summary: 'partial report', usage: { turns: 2 } })
})

test('a worker that could not get a worktree still ends with a failed row and its reason', async () => {
  const h = host({ execute: async (bin) => (bin === 'git' ? noRepository : { code: 0, stdout: '', stderr: '' }) })
  const response = await h.call('pstack_delegate', { mode: 'single', tasks: ['edit'], readOnly: false })
  const [worker] = workersOf(response)
  expect(worker?.status).toBe('failed')
  expect(worker?.status === 'failed' ? worker.reason : '').toMatch(/git/)
  expect(response.isError).toBe(true)
})

test('status persistence failure after a successful child is rendered as failure', async () => {
  const h = host({
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      const session = flag(args, '--session-dir') ?? ''
      const status = join(dirname(session), `${basename(session)}.status.json`)
      await rm(status)
      await mkdir(status)
      return { code: 0, stdout: 'finished work', stderr: '' }
    }
  })
  const response = await h.call('pstack_delegate', { mode: 'single', tasks: ['review'] })
  const [worker] = workersOf(response)
  expect(delegated(response).outputs[0]?.status).toBe('rejected')
  expect(worker?.status).toBe('failed')
  expect(worker?.status === 'failed' && worker.summary).toBe('finished work')
  expect(response.isError).toBe(true)
})

test('status persistence failure after cancellation is rendered as failure', async () => {
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const h = host({
    execute: async (bin, args, options) => {
      if (bin === 'git') return noRepository
      started.resolve()
      await new Promise((resolve) => options?.signal?.addEventListener('abort', resolve, { once: true }))
      const session = flag(args, '--session-dir') ?? ''
      const status = join(dirname(session), `${basename(session)}.status.json`)
      await rm(status)
      await mkdir(status)
      return { code: 0, stdout: 'partial', stderr: '' }
    }
  })
  const call = h.call('pstack_delegate', { mode: 'single', tasks: ['review'] }, controller.signal)
  await started.promise
  controller.abort()
  const response = await call
  expect(delegated(response).outputs[0]?.status).toBe('rejected')
  expect(workersOf(response)[0]?.status).toBe('failed')
})

test('a transcript read failure after a successful child is rendered as failure', async () => {
  const h = host({
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      await rm(flag(args, '--session-dir') ?? '', { recursive: true })
      return { code: 0, stdout: 'finished work', stderr: '' }
    }
  })
  const response = await h.call('pstack_delegate', { mode: 'single', tasks: ['review'] })
  expect(delegated(response).outputs[0]?.status).toBe('rejected')
  expect(workersOf(response)[0]?.status).toBe('failed')
})

test('the registered renderer draws usage and a Markdown report for the final result', async () => {
  const h = host({
    execute: async (bin) => (bin === 'git' ? noRepository : { code: 0, stdout: '## Verdict\n\n- checked', stderr: '' }),
    usage: () => spend(spendPerWorker.turns, spendPerWorker.input, spendPerWorker.cost)
  })
  const response = await h.call('pstack_delegate', { mode: 'single', tasks: ['review'] })
  const collapsed = h
    .render('pstack_delegate', response, false)
    .render(viewWidth)
    .map((line) => stripTerminalSequences(line).trimEnd())
    .join('\n')
  expect(collapsed).toContain('2 turns')
  expect(collapsed).toContain('Verdict')
  expect(collapsed).toContain('custom-key to expand')
  expect(collapsed).not.toContain('.txt')
  const expanded = h
    .render('pstack_delegate', response, true)
    .render(viewWidth)
    .map((line) => stripTerminalSequences(line).trimEnd())
    .join('\n')
  expect(expanded).toContain('report')
  expect(expanded).toContain('.txt')
  expect(expanded).not.toContain('(Ctrl+O to expand)')
  expect(h.entries).toContainEqual(
    expect.objectContaining({
      customType: 'pstack.worker',
      data: expect.objectContaining({
        workers: [expect.objectContaining({ model: expect.any(String), role: 'poteto-agent', status: 'queued' })]
      })
    })
  )
  expect(h.entries).toContainEqual(
    expect.objectContaining({
      customType: 'pstack.worker',
      data: expect.objectContaining({
        workers: [
          expect.objectContaining({
            model: expect.any(String),
            role: 'poteto-agent',
            status: 'done',
            report: expect.stringMatching(/\.txt$/)
          })
        ]
      })
    })
  )
})
