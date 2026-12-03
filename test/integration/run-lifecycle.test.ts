import { expect, onTestFinished, test, vi } from 'vitest'

import { checkpoints, ROOT_WAKE_SECONDS, startPlan } from '../../src/lib/state.ts'
import { host } from './host.ts'

test('an interactive session cannot arm unlimited wakes without an approved active run', async () => {
  const h = host()
  onTestFinished(async () => {
    await h.emit('session_shutdown')
  })
  const request = { action: 'start', seconds: ROOT_WAKE_SECONDS }
  await expect(h.call('pstack_wake', request)).rejects.toThrow(/approved Autopilot-full/)
  expect(h.state().wake).toBeNull()
  await h.call('pstack_plan', { action: 'start', route: 'bug-fix', goal: 'unrelated' })
  await expect(h.call('pstack_wake', request)).rejects.toThrow(/approved Autopilot-full/)
  expect(h.state().wake).toBeNull()
})

test('replacing a plan stops the timer for its previous predicate', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const h = host()
  onTestFinished(async () => {
    await h.emit('session_shutdown')
    vi.useRealTimers()
  })
  const run = (goal: string) => h.call('pstack_plan', { action: 'custom', goal, steps: ['inspect'] })
  await run('first')
  await h.call('pstack_wake', { action: 'start', seconds: 5, max: 3, predicate: 'first proof' })
  await run('replacement')
  vi.advanceTimersToNextTimer()
  expect(h.state().wake).toMatchObject({ running: false, predicate: 'first proof' })
  expect(h.messages).toEqual([])
})

test('a torn same-run resume keeps the last complete paused checklist and blocks tool actions', async () => {
  const h = host()
  const active = startPlan('figure-it-out', 'keep this held', ['check the paused run'])
  const plan = { ...active, phase: 'paused' as const }
  let widget: string[] | undefined
  h.ctx.ui.setWidget = (_id, value) => {
    widget = Array.isArray(value) ? value : undefined
  }
  const [todos] = checkpoints({ plan: active })
  const entries = [...checkpoints({ plan }), todos]
  for (const entry of entries) {
    if (entry) h.entries.push({ ...entry, id: String(h.entries.length), parentId: null, timestamp: '' })
  }
  await h.emit('session_start')
  expect(h.state().plan).toEqual(plan)
  expect(widget).toContain('[ ] 1. check the paused run')
  expect(widget?.[0]).toContain('paused')
  expect(await h.emit('tool_call', { toolName: 'pstack_ship', input: {} })).toMatchObject({ block: true })
  await expect(h.call('pstack_wake', { action: 'start', seconds: 5, max: 3, predicate: 'green' })).rejects.toThrow(
    /paused/
  )
})

test('a torn same-run checkpoint blocks resume before approval until a new task replaces it', async () => {
  const asked: string[] = []
  const h = host({
    confirm: (title) => {
      asked.push(title)
      return true
    }
  })
  const active = startPlan('figure-it-out', 'keep this held', ['check the paused run'])
  const [todos] = checkpoints({ plan: active })
  for (const entry of [...checkpoints({ plan: { ...active, phase: 'paused' } }), todos]) {
    if (entry) h.entries.push({ ...entry, id: String(h.entries.length), parentId: null, timestamp: '' })
  }
  await h.emit('session_start')
  expect(h.state().hold).toBe('incomplete-checkpoint')
  await expect(h.call('pstack_plan', { action: 'resume' })).rejects.toThrow(/checkpoint is incomplete/)
  expect(asked).toStrictEqual([])
  expect(h.entries.some((entry) => entry.customType === 'pstack.authorization')).toBe(false)
  expect(h.state()).toMatchObject({ hold: 'incomplete-checkpoint', plan: { phase: 'paused' } })

  await h.cmd('poteto-mode', 'new task start over')
  expect(h.state()).toMatchObject({ hold: null, plan: null })
  await h.call('pstack_plan', { action: 'custom', goal: 'start over', steps: ['check'] })
  expect(h.state().plan).toMatchObject({ goal: 'start over', phase: 'active' })
})
