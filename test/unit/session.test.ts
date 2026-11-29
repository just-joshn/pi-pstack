import { expect, test } from 'vitest'

import { startPlan } from '../../src/lib/state.ts'
import { createSession } from '../../src/session.ts'
import { testContext, testPi } from '../integration/pi-fixture.ts'
import { nth } from '../integration/support.ts'

const hasUiMember = 'hasUI'

test('branch state can change only through commit, which saves and shows it', () => {
  const saved: unknown[] = []
  const pi = testPi({
    on: () => () => undefined,
    appendEntry: (_, data) => saved.push(data)
  })
  const ctx = testContext({ [hasUiMember]: false })
  const session = createSession(pi)
  const plan = startPlan('bug-fix', 'repair')
  session.commit(ctx, { plan })
  const state = session.state()
  expect(() => Object.assign(state, { goal: 'unsaved' })).toThrow(TypeError)
  expect(() => state.plan?.tasks.push({ ...nth(plan.tasks, 0), id: 99 })).toThrow(TypeError)
  expect(saved.length).toBe(1)
  plan.goal = 'changed by the caller later'
  expect(session.state().plan?.goal).toBe('repair')
})
