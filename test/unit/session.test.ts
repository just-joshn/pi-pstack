import { expect, test } from 'vitest'

import { restore, startPlan } from '../../src/lib/state.ts'
import { createSession } from '../../src/session.ts'
import { testContext, testPi } from '../integration/pi-fixture.ts'
import { nth } from '../integration/support.ts'

const hasUiMember = 'hasUI'

test('branch state can change only through commit, which saves and shows it', () => {
  const saved: unknown[] = []
  const pi = testPi({
    on: () => () => undefined,
    appendEntry: (customType, data) => saved.push({ type: 'custom', customType, data })
  })
  const ctx = testContext({ [hasUiMember]: false })
  const session = createSession(pi)
  const plan = startPlan('bug-fix', 'repair')
  session.commit(ctx, { plan })
  const state = session.state()
  expect(() => Object.assign(state, { mode: true })).toThrow(TypeError)
  expect(() => state.plan?.tasks.push({ ...nth(plan.tasks, 0), id: 99 })).toThrow(TypeError)
  plan.goal = 'changed by the caller later'
  nth(plan.tasks, 0).text = 'unsaved'
  const savedPlan = restore(saved).plan
  expect(savedPlan).toEqual(session.state().plan)
  expect(savedPlan?.goal).toBe('repair')
  expect(savedPlan?.tasks[0]?.text).not.toBe('unsaved')
})
