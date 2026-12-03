import assert from 'node:assert/strict'

import { expect, test } from 'vitest'

import {
  checkpoints,
  initialState,
  planComplete,
  restore,
  startPlan,
  updateTask,
  wakeConfig
} from '../../src/lib/state.ts'
import { tsvRow } from '../../src/internal/support.ts'

const wakeSeconds = 5
const wakeIterations = 3
const unknownTaskId = 100
const belowMinimumWakeSeconds = 4
const aboveMaximumWakeSeconds = 86401
const aboveMaximumWakeIterations = 101
const invalidWakeSeconds = [0, belowMinimumWakeSeconds, aboveMaximumWakeSeconds, NaN]

function completedPlan() {
  const plan = startPlan('bug-fix', 'repair')
  const [first, ...rest] = plan.tasks
  assert(first)
  return rest.reduce(
    (p, task) => updateTask(p, task.id, 'skipped', 'not applicable'),
    updateTask(plan, first.id, 'done', 'red test output')
  )
}
const savedState = (data: unknown) => ({ type: 'custom', customType: 'pstack-state', id: 'legacy', data })

test('a plan needs a goal and known or custom steps', () => {
  expect(() => startPlan('unknown', 'goal')).toThrow()
  expect(() => startPlan('bug-fix', ' ')).toThrow()
  expect(() => startPlan('figure-it-out', 'goal', [])).toThrow()
  expect(startPlan('figure-it-out', 'goal', ['custom']).tasks.length).toBe(1)
})

test('closing a task requires evidence and a known task', () => {
  const plan = startPlan('bug-fix', 'repair')
  expect(!planComplete(plan)).toBeTruthy()
  expect(() => updateTask(plan, 1, 'done')).toThrow()
  expect(() => updateTask(plan, unknownTaskId, 'done', 'proof')).toThrow()
  expect(() => updateTask(null, 1, 'done', 'proof')).toThrow()
  expect(planComplete(completedPlan())).toBeTruthy()
})

test('final evidence survives re-recording a task but not a changed status', () => {
  const finished = { ...completedPlan(), phase: 'finished' as const, finishedEvidence: 'green' }
  expect(updateTask(finished, 1, 'done', 'rerun').finishedEvidence).toBe('green')
  expect(updateTask(finished, 1, 'skipped', 'never ran').finishedEvidence).toBe(undefined)
  const reopened = updateTask(finished, 1, 'active')
  expect(!planComplete(reopened)).toBeTruthy()
  expect(reopened.finishedEvidence).toBe(undefined)
})

test('restore reads a legacy checkpoint including its recorded wake policy', () => {
  const state = {
    ...initialState(),
    mode: true,
    plan: completedPlan(),
    wake: wakeConfig(wakeSeconds, wakeIterations, 'green')
  }
  const saved = savedState(state)
  expect(restore([saved]).mode).toBe(true)
  expect(restore([saved]).wake).toEqual(state.wake)
  expect(state.wake.running).toBe(true)
  expect(restore([]).plan).toBe(null)
  const unrelated = { type: 'custom', customType: 'other', data: { version: 1 } }
  expect(restore([saved, null, unrelated]).plan?.goal).toBe('repair')
})

test('restore keeps recorded stop evidence and rejects a malformed one', () => {
  const state = {
    ...initialState(),
    plan: completedPlan(),
    wake: wakeConfig(wakeSeconds, wakeIterations, 'green')
  }
  const withEvidence = (stopEvidence: unknown) => savedState({ ...state, wake: { ...state.wake, stopEvidence } })
  expect(restore([withEvidence('green')]).wake?.stopEvidence).toBe('green')
  expect(restore([withEvidence(1)]).plan).toBe(null)
})

test('an invalid latest state cannot resurrect an earlier shipping plan', () => {
  const data = { ...initialState(), plan: startPlan('shipping', 'previous plan') }
  for (const invalid of [{ ...data, plan: {} }, { ...data, version: 2 }, null]) {
    expect(restore([savedState(data), savedState(invalid)])).toStrictEqual(initialState())
  }
})

test('an interrupted or mismatched run checkpoint cannot reuse todos from a different plan', () => {
  const firstRun = startPlan('shipping', 'old')
  const nextRun = startPlan('shipping', 'new')
  const before = checkpoints({ plan: firstRun })
  const [tasks, run] = checkpoints({ plan: nextRun })
  expect(restore([...before, tasks]).plan).toBeNull()
  expect(restore([...before, run]).plan).toBeNull()
  expect(restore([...before, tasks, run]).plan).toEqual(nextRun)
  expect(restore([...before, checkpoints({ plan: null })[0]]).plan).toBeNull()
})

test('matching run ids alone cannot commit todos from another checkpoint generation', () => {
  const active = startPlan('figure-it-out', 'reconcile', ['verify'])
  const paused = { ...active, phase: 'paused' as const }
  const [todos] = checkpoints({ plan: updateTask(active, 1, 'done', 'new evidence') })
  const [, resume] = checkpoints({ plan: active })
  const state = restore([...checkpoints({ plan: paused }), todos, resume])
  expect(state).toMatchObject({ hold: 'incomplete-checkpoint', plan: paused })
  expect(restore([...checkpoints({ plan: paused }), ...checkpoints({ plan: active })])).toMatchObject({
    hold: null,
    plan: active
  })
})

test('bounded wakes and TSV escaping', () => {
  expect(wakeConfig(wakeSeconds, 1, 'done').count).toBe(0)
  for (const v of invalidWakeSeconds) expect(() => wakeConfig(v, 1, 'done')).toThrow()
  expect(() => wakeConfig(wakeSeconds, aboveMaximumWakeIterations, 'done')).toThrow()
  expect(tsvRow(['a\tb', 'c\nd', 'e\rf'])).toBe('a b\tc d\te f\n')
})

test('checkpoints emits loopEntry when plan is cleared alongside a wake and restore recovers it', () => {
  const plan = startPlan('shipping', 'old')
  const stoppedWake = {
    ...wakeConfig(wakeSeconds, wakeIterations, 'green'),
    running: false,
    stopEvidence: 'Plan changed'
  }
  const cleared = checkpoints({ plan: null, wake: stoppedWake })
  expect(cleared.map((entry) => entry.customType)).toStrictEqual(['pstack.run', 'pstack.loop'])
  const restored = restore([...checkpoints({ plan }), ...cleared])
  expect(restored.plan).toBeNull()
  expect(restored.wake).toStrictEqual(stoppedWake)

  const activeWake = wakeConfig(wakeSeconds, wakeIterations, 'still watching')
  const withActiveWake = restore([...checkpoints({ plan }), ...checkpoints({ plan: null, wake: activeWake })])
  expect(withActiveWake.plan).toBeNull()
  expect(withActiveWake.wake).toStrictEqual(activeWake)
})
