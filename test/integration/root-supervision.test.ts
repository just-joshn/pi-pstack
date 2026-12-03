import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, onTestFinished, test, vi } from 'vitest'

import { checkpoints, initialState, ROOT_WAKE_SECONDS, rootWake, startPlan, wakeConfig } from '../../src/lib/state.ts'
import { rootSupervisor } from '../../src/internal/supervision.ts'
import { host, readResult } from './host.ts'

const EXPIRED = 0
const OLD_PORT_SLOTS = 16_384

async function approvedRoot() {
  const home = await mkdtemp(join(tmpdir(), 'pstack-root-lease-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const path = join(home, 'session.jsonl')
  await writeFile(path, '')
  const plan = startPlan('autopilot-full', 'fenced queue')
  const state = { ...initialState(), plan, wake: { ...rootWake(plan.runId), nextAt: EXPIRED } }
  vi.stubEnv('PSTACK_SUPERVISE_RUN', plan.runId)
  const create = () => {
    const h = host({ mode: 'rpc' })
    h.ctx.sessionManager.getSessionFile = () => path
    const entry = (data: unknown, customType: string) => ({
      type: 'custom' as const,
      customType,
      data,
      id: customType,
      parentId: null,
      timestamp: new Date().toISOString()
    })
    h.entries.push(...checkpoints(state).map(({ data, customType }) => entry(data, customType)))
    h.entries.push(entry({ action: 'start-run', route: plan.route, runId: plan.runId }, 'pstack.authorization'))
    onTestFinished(async () => {
      await h.emit('session_shutdown')
    })
    return h
  }
  return { create, path, state }
}

test('an overdue approved root wakes once immediately after the authorized host restores its checkpoint', async () => {
  const { create } = await approvedRoot()
  const h = create()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  await h.emit('session_start')
  vi.advanceTimersToNextTimer()
  expect(h.messages).toEqual([expect.stringContaining('Autopilot-full root tick 1')])
  expect(readResult(await h.call('pstack_wake', { action: 'show' }))).toMatchObject({ count: 1, running: true })
  await h.emit('session_tree')
  expect(readResult(await h.call('pstack_wake', { action: 'show' }))).toMatchObject({ count: 1, running: false })
})

test('a second host is denied the same wake and may reclaim it after the first releases it', async () => {
  const { create, state } = await approvedRoot()
  const first = rootSupervisor()
  const second = rootSupervisor()
  const { ctx, notifications } = create()
  onTestFinished(() => {
    first.release()
    second.release()
  })
  expect(await first.restore(ctx, state)).toEqual(state.wake)
  expect(first.owns(ctx, state.plan)).toBe(true)
  expect(await second.restore(ctx, state)).toBeUndefined()
  expect(notifications.at(-1)).toContain('did not acquire')
  expect(second.owns(ctx, state.plan)).toBe(false)
  first.release()
  expect(await second.restore(ctx, state)).toEqual(state.wake)
})

test('two exact session files can be supervised even when their old port keys collide', async () => {
  const { create, state } = await approvedRoot()
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pstack-root-collision-')))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const first = rootSupervisor()
  const second = rootSupervisor()
  onTestFinished(() => {
    first.release()
    second.release()
  })
  const byPort = new Map<number, string>()
  for (let index = 0; index <= OLD_PORT_SLOTS; index++) {
    const path = join(directory, `session-${index}.jsonl`)
    const slot = createHash('sha256').update(path).digest().readUInt16BE() % OLD_PORT_SLOTS
    const other = byPort.get(slot)
    if (!other) {
      byPort.set(slot, path)
      continue
    }
    const a = create().ctx
    const b = create().ctx
    await Promise.all([writeFile(path, ''), writeFile(other, '')])
    a.sessionManager.getSessionFile = () => path
    b.sessionManager.getSessionFile = () => other
    expect(await first.restore(a, state)).toEqual(state.wake)
    expect(await second.restore(b, state)).toEqual(state.wake)
    return
  }
  throw Error('No collision in the old port mapping')
})

test('release during admission never leaves an armed wake', async () => {
  const { create, state } = await approvedRoot()
  const { ctx } = create()
  const root = rootSupervisor()
  const pending = root.restore(ctx, state)
  root.release()
  expect(await pending).toBeUndefined()
  expect(root.owns(ctx, state.plan)).toBe(false)
})

test('the grant, exact run id, RPC mode and saved hour policy are all required', async () => {
  const { create, path, state } = await approvedRoot()
  const { ctx, entries } = create()
  const root = rootSupervisor()
  expect(await root.restore({ ...ctx, mode: 'tui' }, state)).toBeUndefined()
  expect(await root.restore(ctx, { ...state, wake: null })).toBeUndefined()
  expect(await root.restore(ctx, { ...state, wake: wakeConfig(ROOT_WAKE_SECONDS, 1, 'bounded') })).toBeUndefined()
  ctx.sessionManager.getSessionFile = () => undefined
  expect(await root.restore(ctx, state)).toBeUndefined()
  ctx.sessionManager.getSessionFile = () => path
  entries.pop()
  expect(await root.restore(ctx, state)).toBeUndefined()
  vi.stubEnv('PSTACK_SUPERVISE_RUN', 'different-run')
  expect(await root.restore(ctx, state)).toBeUndefined()
})

test('contention without UI writes to stderr and unexpected lock errors are rethrown', async () => {
  const { create, path, state } = await approvedRoot()
  const first = rootSupervisor()
  const second = rootSupervisor()
  const { ctx } = create()
  const headless = create().ctx
  headless.hasUI = false
  onTestFinished(() => {
    first.release()
    second.release()
  })
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  expect(await first.restore(ctx, state)).toEqual(state.wake)
  expect(await second.restore(headless, state)).toBeUndefined()
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('Another host already owns this session.'))

  const broken = rootSupervisor()
  ctx.sessionManager.getSessionFile = () => `${path}.missing`
  await expect(broken.restore(ctx, state)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('reopen releases the SQLite root lock when canWake becomes false after restore', async () => {
  const { create, state } = await approvedRoot()
  const h = create()
  const originalSessionFile = h.ctx.sessionManager.getSessionFile
  let calls = 0
  h.ctx.sessionManager.getSessionFile = () => {
    calls++
    if (calls === 1) {
      queueMicrotask(() => {
        h.ctx.mode = 'print'
      })
    }
    return originalSessionFile()
  }
  await h.emit('session_start')
  const other = rootSupervisor()
  onTestFinished(() => other.release())
  const fresh = create()
  expect(await other.restore(fresh.ctx, state)).toEqual(state.wake)
})
