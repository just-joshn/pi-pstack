import { fixture } from './fixture.ts'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { expect, test, vi } from 'vitest'

import { backgroundWorkers, listWorkers } from '../../src/internal/background.ts'
import * as fsLib from '../../src/lib/fs.ts'
import { busyPaths } from '../../src/internal/worktrees.ts'
import { host, noRepository, readResult } from './host.ts'
import { flag } from './support.ts'

const listedShape = '{ id: string; state: string; error?: string; report: string; lastActivity: string | null }[]'
const startedShape = '{ background: { id: string; sessionDir: string }[] }'
type Listed = ReturnType<typeof fixture<typeof listedShape>>[number]

const settleDelayMs = 20
const waitLimitMs = 4000
const settle = () => new Promise((resolve) => setTimeout(resolve, settleDelayMs))

function waitForWorkerStop(signal: AbortSignal | undefined): Promise<never> {
  assert(signal)
  return new Promise((_, reject) => {
    const stopped = () => reject(new Error('killed'))
    if (signal.aborted) stopped()
    else signal.addEventListener('abort', stopped, { once: true })
  })
}

function longRunningWorkers() {
  const release = new Map<string, () => void>()
  const timeouts: (number | undefined)[] = []
  const h = host({
    execute: async (bin, args, options) => {
      if (bin === 'git') return noRepository
      timeouts.push(options?.timeout)
      const released = new Promise<void>((resolve, reject) => {
        release.set(flag(args, '--session-id') ?? '', resolve)
        const signal = options?.signal
        const abort = () => reject(Error('killed'))
        if (signal?.aborted) abort()
        else signal?.addEventListener('abort', abort, { once: true })
      })
      released.catch(() => undefined)
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      await released
      return { code: 0, stdout: 'owner report', stderr: '' }
    }
  })
  const call = async <const Shape extends string>(shape: Shape, tool: string, params: object) =>
    fixture(shape, readResult(await h.call(tool, params)))
  const list = (action = 'list', id?: string) => call(listedShape, 'pstack_workers', { action, id })
  const finish = async (id: string) => {
    const deadline = Date.now() + waitLimitMs
    while (!release.has(id) && Date.now() < deadline) await settle()
    release.get(id)?.()
  }
  const waiting = (id: string) => release.has(id)
  return { h, call, list, finish, waiting, timeouts, artifacts: h.artifacts }
}

test('pausing the session settles running delegates before saving the resume note', async () => {
  const { h, call, list, waiting, finish, artifacts } = longRunningWorkers()
  h.ctx.ui.setWidget = vi.fn()
  await h.emit('session_start')
  const start = () => call(startedShape, 'pstack_delegate', { mode: 'single', tasks: ['observe'], background: true })
  const first = (await start()).background[0]
  assert(first)
  await vi.waitFor(() => expect(waiting(first.id)).toBe(true))
  expect(h.ctx.ui.setWidget).toHaveBeenLastCalledWith('pstack-workers', [`${first.id} running`])
  await h.cmd('pstack-pause')
  expect(h.ctx.ui.setWidget).toHaveBeenLastCalledWith('pstack-workers', undefined)
  expect(await list()).toEqual([expect.objectContaining({ id: first.id, state: 'stopped' })])
  const note = JSON.parse(await readFile(join(artifacts, 'resume.json'), 'utf8'))
  expect(note).toMatchObject({ workersSettled: true })
  expect(h.messages).toStrictEqual([])
  const later = (await start()).background[0]
  assert(later)
  const cancel = new AbortController()
  const wait = (signal?: AbortSignal) => h.call('pstack_workers', { action: 'wait', id: later.id }, signal)
  const cancelled = wait(cancel.signal)
  cancel.abort(Error('cancelled only the wait'))
  await expect(cancelled).rejects.toThrow('cancelled only the wait')
  const settled = wait()
  await finish(later.id)
  expect(readResult(await settled)).toMatchObject({ id: later.id, state: 'done', report: expect.any(String) })
  expect(h.messages).toEqual([expect.stringContaining(later.id)])
  await expect(h.call('pstack_workers', { action: 'wait', id: 'missing' })).rejects.toThrow(/No recorded worker/)
})

test('tree navigation cancels background workers from the discarded branch without waking the new branch', async () => {
  const { h, call, list, waiting } = longRunningWorkers()
  const started = await call(startedShape, 'pstack_delegate', { mode: 'single', tasks: ['observe'], background: true })
  const worker = started.background[0]
  assert(worker)
  await vi.waitFor(() => expect(waiting(worker.id)).toBe(true))
  await h.emit('session_tree')
  expect(await list()).toEqual([expect.objectContaining({ id: worker.id, state: 'running' })])
  h.ctx.sessionManager.getBranch = () => []
  await h.emit('session_tree')
  expect(await list()).toEqual([expect.objectContaining({ id: worker.id, state: 'stopped' })])
  expect(h.messages).toStrictEqual([])
})

test('a completed foreground batch releases its parent abort listener', async () => {
  const agents = backgroundWorkers()
  const { signal } = new AbortController()
  const dir = host().artifacts
  const ids = ['one', 'two']
  expect(await agents.foreground(dir, ids, 2, async (id) => id, { signal })).toStrictEqual(
    ids.map((value) => ({ status: 'fulfilled', value }))
  )
  expect(getEventListeners(signal, 'abort')).toStrictEqual([])
})

test.each(['background', 'foreground'] as const)('failed %s queue persistence leaves no live workers', async (mode) => {
  const workers = backgroundWorkers()
  const dir = host().artifacts
  await mkdir(join(dir, 'worker-bad.status.json'), { recursive: true })
  let calls = 0
  const run = async () => {
    calls++
  }
  const ids = ['worker-good', 'worker-bad']
  const started =
    mode === 'background'
      ? workers.start(
          dir,
          ids.map((id) => ({ id, run })),
          1
        )
      : workers.foreground(dir, ids, 1, run)
  await expect(started).rejects.toThrow()
  for (const id of ids) {
    expect(workers.state(id)).toBe(undefined)
    await expect(workers.stop(id)).rejects.toThrow(/No queued or running worker/)
  }
  expect(JSON.parse(await readFile(join(dir, 'worker-good.status.json'), 'utf8')).state).toBe('stopped')
  expect(calls).toBe(0)
})

test('stopAll settles queued workers without running them', async () => {
  const workers = backgroundWorkers()
  const dir = host().artifacts
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let secondCalls = 0
  const batch = await workers.start(
    dir,
    [
      {
        id: 'worker-first',
        run: async () => {
          started.resolve()
          await release.promise
        }
      },
      {
        id: 'worker-second',
        run: async () => {
          secondCalls++
        }
      }
    ],
    1
  )
  await started.promise
  const closing = workers.stopAll()
  try {
    await expect.poll(() => workers.state('worker-second')).toBeUndefined()
    expect(JSON.parse(await readFile(join(dir, 'worker-second.status.json'), 'utf8')).state).toBe('stopped')
  } finally {
    release.resolve()
    await closing
    await batch.done
  }
  expect(secondCalls).toBe(0)
})

test('shutdown waits for a running worker to finish stopping and save its status', async () => {
  const workers = backgroundWorkers()
  const dir = host().artifacts
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const id = 'worker-stopping'
  const batch = await workers.start(
    dir,
    [
      {
        id,
        async run(signal) {
          started.resolve()
          await release.promise
          signal.throwIfAborted()
        }
      }
    ],
    1
  )
  await started.promise
  let closed = false
  const closing = workers.stopAll().then(() => {
    closed = true
  })
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(closed).toBe(false)
  } finally {
    release.resolve()
    await closing
    await batch.done
  }
  expect(workers.state(id)).toBe(undefined)
  expect(JSON.parse(await readFile(join(dir, `${id}.status.json`), 'utf8')).state).toBe('stopped')
})

test('a stopped queue slot cannot affect a replacement with the same ID', async () => {
  const workers = backgroundWorkers()
  const dir = host().artifacts
  const firstStarted = Promise.withResolvers<void>()
  const firstRelease = Promise.withResolvers<void>()
  const replacementStarted = Promise.withResolvers<void>()
  const replacementRelease = Promise.withResolvers<void>()
  let staleCalls = 0
  const old = await workers.start(
    dir,
    [
      {
        id: 'first',
        async run() {
          firstStarted.resolve()
          await firstRelease.promise
        }
      },
      {
        id: 'reused',
        async run() {
          staleCalls++
        }
      }
    ],
    1
  )
  await firstStarted.promise
  await workers.stop('reused')
  const replacement = await workers.start(
    dir,
    [
      {
        id: 'reused',
        async run() {
          replacementStarted.resolve()
          await replacementRelease.promise
        }
      }
    ],
    1
  )
  try {
    await replacementStarted.promise
    firstRelease.resolve()
    await old.done
    expect(staleCalls).toBe(0)
    expect(workers.state('reused')).toBe('running')
    expect(JSON.parse(await readFile(join(dir, 'reused.status.json'), 'utf8')).state).toBe('queued')
  } finally {
    firstRelease.resolve()
    replacementRelease.resolve()
    await Promise.all([old.done, replacement.done])
  }
})

test('shutdown waits for admission to persist stopped status', async () => {
  const workers = backgroundWorkers()
  const dir = host().artifacts
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const write = fsLib.atomicWrite
  vi.spyOn(fsLib, 'atomicWrite').mockImplementation(async (path, data) => {
    if (path.endsWith('worker-held.status.json')) {
      entered.resolve()
      await release.promise
    }
    return write(path, data)
  })
  let calls = 0
  let admitted = 0
  const starting = workers.start(
    dir,
    [
      {
        id: 'worker-held',
        async run() {
          calls++
        }
      }
    ],
    1,
    () => {
      admitted++
    }
  )
  await entered.promise
  let closed = false
  const closing = workers.stopAll().then(() => {
    closed = true
  })
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(closed).toBe(false)
    release.resolve()
    await expect(starting).rejects.toThrow(/shut down/)
    await closing
    expect(workers.state('worker-held')).toBeUndefined()
    expect(JSON.parse(await readFile(join(dir, 'worker-held.status.json'), 'utf8')).state).toBe('stopped')
    expect(calls).toBe(0)
    expect(admitted).toBe(0)
  } finally {
    release.resolve()
    await closing
    await starting.catch(() => undefined)
    vi.restoreAllMocks()
  }
})

test('shutdown waits for other workers when a terminal write fails', async () => {
  const workers = backgroundWorkers()
  const dir = host().artifacts
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const batch = await workers.start(
    dir,
    [
      {
        id: 'running',
        async run() {
          started.resolve()
          await release.promise
        }
      },
      {
        id: 'queued',
        async run() {
          throw new Error('should not run')
        }
      }
    ],
    1
  )
  await started.promise
  const write = fsLib.atomicWrite
  vi.spyOn(fsLib, 'atomicWrite').mockImplementation(async (path, data) => {
    if (path.endsWith('queued.status.json')) throw new Error('terminal write failed')
    return write(path, data)
  })
  let closed = false
  const closing = workers.stopAll().then(
    () => {
      closed = true
      return undefined
    },
    (error: unknown) => {
      closed = true
      return error
    }
  )
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(closed).toBe(false)
  } finally {
    release.resolve()
    await batch.done
    vi.restoreAllMocks()
  }
  expect(await closing).toMatchObject({ message: 'terminal write failed' })
})

test('rejects duplicate worker IDs before starting any work', async () => {
  const workers = backgroundWorkers()
  const run = vi.fn(async () => undefined)
  await expect(
    workers.start(
      host().artifacts,
      [
        { id: 'same', run },
        { id: 'same', run }
      ],
      1
    )
  ).rejects.toThrow(/same ID/)
  expect(run).not.toHaveBeenCalled()
})

test('stopping a queued foreground worker preserves its status fields', async () => {
  const workers = backgroundWorkers()
  const dir = host().artifacts
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const running = workers.foreground(
    dir,
    ['first', 'second'],
    1,
    async () => {
      started.resolve()
      await release.promise
    },
    { fields: { report: 'report.txt' } }
  )
  await started.promise
  await workers.stop('second')
  expect(workers.state('second')).toBe(undefined)
  const status = JSON.parse(await readFile(join(dir, 'second.status.json'), 'utf8'))
  expect(status.state).toBe('stopped')
  expect(status.report).toBe('report.txt')
  release.resolve()
  await running
})

const states = (listed: Listed[]) => new Map(listed.map((w) => [w.id, w.state]))

async function listedAs(list: () => Promise<Listed[]>, expected: Map<string, string>) {
  const deadline = Date.now() + waitLimitMs
  let actual = states(await list())
  while (!isDeepStrictEqual(actual, expected) && Date.now() < deadline) {
    await settle()
    actual = states(await list())
  }
  return actual
}

test('background workers return at once, keep running, and can be listed and stopped', async () => {
  const { h, call, list, finish, timeouts } = longRunningWorkers()
  const started = await call(startedShape, 'pstack_delegate', {
    mode: 'swarm',
    tasks: ['own PR 1', 'own PR 2'],
    background: true
  })
  const [one = '', two = ''] = started.background.map((w) => w.id)
  const bothRunning = new Map([
    [one, 'running'],
    [two, 'running']
  ])
  expect(await listedAs(list, bothRunning)).toStrictEqual(bothRunning)
  expect(
    timeouts.every((t) => t === undefined),
    'no time limit'
  ).toBeTruthy()

  await list('stop', one)
  await finish(two)
  const stoppedAndDone = new Map([
    [one, 'stopped'],
    [two, 'done']
  ])
  const stopped = await listedAs(list, stoppedAndDone)
  const settlement = h.entries.filter((entry) => entry.customType === 'pstack.worker').at(-1)?.data
  expect(stopped, JSON.stringify(settlement)).toStrictEqual(stoppedAndDone)
  const after = await list()
  const done = after.find((w) => w.id === two)
  expect(await readFile(done?.report ?? '', 'utf8')).toBe('owner report')
  expect(done?.lastActivity).toBeTruthy()
  await expect(() => list('stop', two)).rejects.toThrow(/No queued or running worker/)
})

test('background is for single and swarm workers', async () => {
  const h = host()
  await expect(() =>
    h.call('pstack_delegate', { mode: 'interrogate', tasks: ['review'], background: true })
  ).rejects.toThrow(/Background workers take mode single or swarm/)
})

test('the list covers every worker of the session, foreground ones included', async () => {
  const h = host({
    execute: async (bin) => (bin === 'git' ? noRepository : { code: 0, stdout: 'r', stderr: '' })
  })
  const list = async () => fixture(listedShape, readResult(await h.call('pstack_workers', { action: 'list' })))
  expect(await list()).toStrictEqual([])
  await h.call('pstack_delegate', { mode: 'single', tasks: ['review'] })
  const [finished] = await list()
  expect(finished?.state).toBe('done')
  const empty = join(h.artifacts, 'workers', 'batch', 'worker-9-empty')
  await mkdir(empty, { recursive: true })
  const listed = await list()
  expect(listed.length).toBe(2)
  expect(listed.at(-1)?.lastActivity).toBe(null)
  await rm(join(h.artifacts, 'workers'), { recursive: true })
  await writeFile(join(h.artifacts, 'workers'), 'not a folder')
  await expect(list).rejects.toThrow(/ENOTDIR/)
})

test('a background swarm runs at most `concurrency` workers at once and lists the rest queued', async () => {
  const { call, list, finish } = longRunningWorkers()
  const started = await call(startedShape, 'pstack_delegate', {
    mode: 'swarm',
    tasks: ['first', 'second'],
    background: true,
    concurrency: 1
  })
  const [one = '', two = ''] = started.background.map((w) => w.id)
  const queuedBehind = new Map([
    [one, 'running'],
    [two, 'queued']
  ])
  expect(await listedAs(list, queuedBehind)).toStrictEqual(queuedBehind)
  await finish(one)
  const secondRunning = new Map([
    [one, 'done'],
    [two, 'running']
  ])
  expect(await listedAs(list, secondRunning)).toStrictEqual(secondRunning)
  await finish(two)
  const bothDone = new Map([
    [one, 'done'],
    [two, 'done']
  ])
  expect(await listedAs(list, bothDone)).toStrictEqual(bothDone)
})

test('a background worker that fails before its session exists is listed with its error', async () => {
  const { call, list } = longRunningWorkers()
  const started = await call(startedShape, 'pstack_delegate', {
    mode: 'single',
    tasks: ['edit'],
    readOnly: false,
    background: true
  })
  await expect
    .poll(async () => (await list())[0], { timeout: waitLimitMs })
    .toMatchObject({
      id: started.background[0]?.id,
      state: 'failed',
      error: expect.stringMatching(/git/)
    })
})

test('a running worker cannot be resumed until it exits', async () => {
  const { call, finish, waiting } = longRunningWorkers()
  const started = await call(startedShape, 'pstack_delegate', {
    mode: 'single',
    tasks: ['work'],
    background: true
  })
  const [worker] = started.background
  const id = worker?.id ?? ''
  const deadline = Date.now() + waitLimitMs
  while (!waiting(id) && Date.now() < deadline) await settle()
  const resume = { mode: 'single', tasks: ['more'], resume: worker?.sessionDir }
  await expect(() => call('unknown', 'pstack_delegate', resume)).rejects.toThrow(/is still running/)
  await finish(id)
})

test('workers a closed session left queued or running are listed as interrupted', async () => {
  const { call, artifacts } = longRunningWorkers()
  await call(startedShape, 'pstack_delegate', {
    mode: 'swarm',
    tasks: ['one', 'two'],
    background: true,
    concurrency: 1
  })
  await settle()
  const after = await listWorkers(join(artifacts, 'workers'), backgroundWorkers(), busyPaths())
  expect(after.map((w) => w.state)).toStrictEqual(['interrupted', 'interrupted'])
})

test('a running foreground worker is listed as running, and arena folders are not workers', async () => {
  const gate = Promise.withResolvers<void>()
  const h = host({
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      await gate.promise
      return { code: 0, stdout: 'r', stderr: '' }
    }
  })
  const list = async () => fixture(listedShape, readResult(await h.call('pstack_workers', { action: 'list' })))
  const running = h.call('pstack_delegate', { mode: 'single', tasks: ['work'] })
  const deadline = Date.now() + waitLimitMs
  while ((await list())[0]?.state !== 'running' && Date.now() < deadline) await settle()
  expect((await list()).map((w) => w.state)).toStrictEqual(['running'])
  gate.resolve()
  await running
  const [batch = ''] = await readdir(join(h.artifacts, 'workers'))
  await mkdir(join(h.artifacts, 'workers', batch, 'blinded'))
  expect((await list()).map((w) => w.state)).toStrictEqual(['done'])
})

test('a queued worker that is stopped leaves the queue at once and never starts', async () => {
  const { call, list, finish, waiting } = longRunningWorkers()
  const started = await call(startedShape, 'pstack_delegate', {
    mode: 'swarm',
    tasks: ['first', 'second'],
    background: true,
    concurrency: 1
  })
  const [one = '', two = ''] = started.background.map((w) => w.id)
  const queuedBehind = new Map([
    [one, 'running'],
    [two, 'queued']
  ])
  expect(await listedAs(list, queuedBehind)).toStrictEqual(queuedBehind)
  await list('stop', two)
  expect(states(await list()).get(two)).toBe('stopped')
  await finish(one)
  const doneAndStopped = new Map([
    [one, 'done'],
    [two, 'stopped']
  ])
  expect(await listedAs(list, doneAndStopped)).toStrictEqual(doneAndStopped)
  expect(!waiting(two), 'the stopped worker never started').toBeTruthy()
})

test('a foreground worker is listed done or failed, with its error', async () => {
  let code = 0
  const h = host({
    execute: async (bin) => (bin === 'git' ? noRepository : { code, stdout: 'report', stderr: 'boom' })
  })
  const list = async () => fixture(listedShape, readResult(await h.call('pstack_workers', { action: 'list' })))
  await h.call('pstack_delegate', { mode: 'single', tasks: ['works'] })
  const failureCode = 3
  code = failureCode
  await h.call('pstack_delegate', { mode: 'single', tasks: ['breaks'] })
  const listed = await list()
  expect(listed.map((w) => w.state).toSorted()).toStrictEqual(['done', 'failed'])
  expect(listed.find((w) => w.state === 'failed')?.error ?? '').toMatch(new RegExp(`failed \\(${failureCode}\\)`))
})

test("a resume's outcome and report replace the run it continued", async () => {
  let code = 0
  const h = host({
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      return { code, stdout: `report ${code}`, stderr: '' }
    }
  })
  const list = async () => fixture(listedShape, readResult(await h.call('pstack_workers', { action: 'list' })))
  const first = fixture(
    '{ outputs: { value: { sessionDir: string } }[] }',
    readResult(await h.call('pstack_delegate', { mode: 'single', tasks: ['start'] }))
  ).outputs[0]?.value.sessionDir
  const resumeCode = 4
  code = resumeCode
  const failed = await h.call('pstack_delegate', { mode: 'single', tasks: ['more'], resume: first })
  expect(failed.isError).toBe(true)
  expect(failed.content[0]?.text).toContain(`failed (${resumeCode})`)
  const [worker] = await list()
  expect(worker?.state).toBe('failed')
  expect(worker?.report ?? '').toMatch(/resume-.*\.txt$/)
  expect(await readFile(worker?.report ?? '', 'utf8')).toBe(`report ${resumeCode}`)
})

test("a foreground swarm's waiting workers are listed as queued", async () => {
  const gate = Promise.withResolvers<void>()
  const h = host({
    execute: async (bin, args) => {
      if (bin === 'git') return noRepository
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      await gate.promise
      return { code: 0, stdout: 'r', stderr: '' }
    }
  })
  const list = async () => fixture(listedShape, readResult(await h.call('pstack_workers', { action: 'list' })))
  const tasks = ['one', 'two', 'three']
  const running = h.call('pstack_delegate', { mode: 'swarm', tasks, concurrency: 1 })
  const sortedStates = async () =>
    (await list())
      .map((w) => w.state)
      .toSorted()
      .join()
  const deadline = Date.now() + waitLimitMs
  while ((await sortedStates()) !== 'queued,queued,running' && Date.now() < deadline) await settle()
  expect(await sortedStates()).toBe('queued,queued,running')
  gate.resolve()
  await running
  expect((await list()).map((w) => w.state)).toStrictEqual(['done', 'done', 'done'])
})

test('a running foreground worker or resume can be stopped, and is listed as stopped', async () => {
  let calls = 0
  const h = host({
    execute: async (bin, args, options) => {
      if (bin === 'git') return noRepository
      calls += 1
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      if (calls === 1) return { code: 0, stdout: 'r', stderr: '' }
      return waitForWorkerStop(options?.signal)
    }
  })
  const list = async (action = 'list', id?: string) =>
    fixture(listedShape, readResult(await h.call('pstack_workers', { action, id })))
  const first = fixture(
    '{ outputs: { value: { id: string; sessionDir: string } }[] }',
    readResult(await h.call('pstack_delegate', { mode: 'single', tasks: ['start'] }))
  ).outputs[0]?.value
  const resumed = h.call('pstack_delegate', {
    mode: 'single',
    tasks: ['more'],
    resume: first?.sessionDir
  })
  const deadline = Date.now() + waitLimitMs
  while ((await list())[0]?.state !== 'running' && Date.now() < deadline) await settle()
  expect((await list())[0]?.state).toBe('running')
  await list('stop', first?.id)
  const stopped = await resumed
  expect(stopped.isError).toBe(true)
  expect(stopped.content[0]?.text).toMatch(/killed/)
  expect((await list())[0]?.state).toBe('stopped')
})

test('a foreground worker whose tool call is cancelled is listed as stopped', async () => {
  const started = Promise.withResolvers<void>()
  const h = host({
    execute: async (bin, args, options) => {
      if (bin === 'git') return noRepository
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      started.resolve()
      return waitForWorkerStop(options?.signal)
    }
  })
  const cancel = new AbortController()
  const call = h.call('pstack_delegate', { mode: 'single', tasks: ['work'] }, cancel.signal)
  const listed = async () => fixture(listedShape, readResult(await h.call('pstack_workers', { action: 'list' })))
  await started.promise
  cancel.abort()
  await call
  expect((await listed())[0]?.state).toBe('stopped')
})

test('cancelling a foreground swarm stops the workers still waiting for a slot', async () => {
  const started = Promise.withResolvers<void>()
  const h = host({
    execute: async (bin, args, options) => {
      if (bin === 'git') return noRepository
      await writeFile(join(flag(args, '--session-dir') ?? '', 'session.jsonl'), '{}')
      started.resolve()
      return waitForWorkerStop(options?.signal)
    }
  })
  const listed = async () => fixture(listedShape, readResult(await h.call('pstack_workers', { action: 'list' })))
  const cancel = new AbortController()
  const tasks = ['one', 'two']
  const call = h.call('pstack_delegate', { mode: 'swarm', tasks, concurrency: 1 }, cancel.signal)
  await started.promise
  cancel.abort()
  await call
  expect((await listed()).map((w) => w.state)).toStrictEqual(['stopped', 'stopped'])
})

test('stopping one worker in a multi-worker background batch still wakes the parent when the rest settle', async () => {
  const { h, call, list, finish, waiting } = longRunningWorkers()
  const started = await call(startedShape, 'pstack_delegate', {
    mode: 'swarm',
    tasks: ['first', 'second'],
    background: true
  })
  const [one = '', two = ''] = started.background.map((w) => w.id)
  await vi.waitFor(() => expect(waiting(one) && waiting(two)).toBe(true))
  await list('stop', one)
  await finish(two)
  await vi.waitFor(() => expect(h.messages).toHaveLength(1))
  expect(h.messages[0]).toContain(`${one}: stopped`)
  expect(h.messages[0]).toContain(`${two}: done`)
  expect(h.entries).toContainEqual(
    expect.objectContaining({
      customType: 'pstack.worker',
      data: expect.objectContaining({
        workers: expect.arrayContaining([
          expect.objectContaining({ id: one, status: 'stopped' }),
          expect.objectContaining({ id: two, status: 'done' })
        ])
      })
    })
  )
})
