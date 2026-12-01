import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, onTestFinished, test, vi } from 'vitest'

import { checkpoints, initialState, rootWake, startPlan } from '../../src/lib/state.ts'
import { rootSupervisor } from '../../src/internal/supervision.ts'
import { host, readResult } from './host.ts'

const EXPIRED = 0

async function approvedRoot() {
  const home = await mkdtemp(join(tmpdir(), 'pstack-root-lease-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const path = join(home, 'session.jsonl')
  await writeFile(path, '')
  const plan = startPlan('autopilot-full', 'fenced queue')
  const state = { ...initialState(), plan, wake: { ...rootWake(), nextAt: EXPIRED } }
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
  expect(await root.restore(ctx, { ...state, wake: { ...state.wake, count: 1, max: 1 } })).toBeUndefined()
  ctx.sessionManager.getSessionFile = () => undefined
  expect(await root.restore(ctx, state)).toBeUndefined()
  ctx.sessionManager.getSessionFile = () => path
  entries.pop()
  expect(await root.restore(ctx, state)).toBeUndefined()
  vi.stubEnv('PSTACK_SUPERVISE_RUN', 'different-run')
  expect(await root.restore(ctx, state)).toBeUndefined()
})
