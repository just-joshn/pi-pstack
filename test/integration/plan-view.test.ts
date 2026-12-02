import { fixture } from './fixture.ts'
import { expect, test } from 'vitest'

import { type Plan, startPlan, updateTask } from '../../src/lib/state.ts'
import { planCall, planChecklist, planResult, planWidget } from '../../src/ui.ts'
import { host } from './host.ts'
const theme = { fg: (color: string, text: string) => `<${color}>${text}` }
const RENDER_WIDTH = 200
const BLOCKED_TASK = 3
const SKIPPED_TASK = 4
const drawn = (plan: unknown) =>
  planChecklist(plan, theme)
    .render(RENDER_WIDTH)
    .map((l) => l.trimEnd())

test("the checklist shows each task's state and the plan's progress", () => {
  let plan: Plan = startPlan('figure-it-out', 'ship', ['one', 'two', 'three', 'four', 'five'])
  plan = updateTask(plan, 1, 'done', 'proof')
  plan = updateTask(plan, 2, 'active')
  plan = updateTask(plan, BLOCKED_TASK, 'blocked', 'waiting')
  plan = updateTask(plan, SKIPPED_TASK, 'skipped', 'not needed')
  expect(drawn(plan)).toStrictEqual([
    '<toolTitle>figure-it-out 2/5',
    '<success>[x] 1. one',
    '<accent>[>] 2. two',
    '<error>[!] 3. three',
    '<dim>[-] 4. four',
    '<muted>[ ] 5. five'
  ])
  expect(drawn({ ...plan, phase: 'finished', finishedEvidence: 'all green' }).at(-1)).toBe('<success>Finished')
  expect(drawn(null)).toStrictEqual(['<muted>No plan'])
  expect(drawn(undefined), 'older results carry no plan').toStrictEqual(['<muted>No plan'])
})

test('pstack_plan returns the plan it changed for the conversation to draw', async () => {
  const h = host()
  const started = await h.call('pstack_plan', { action: 'custom', goal: 'g', steps: ['a', 'b'] })
  expect(fixture('{ details: { tasks: unknown[] } }', started).details.tasks.length).toBe(2)
  const shown = await h.call('pstack_plan', { action: 'show' })
  expect(fixture('{ details: unknown }', shown).details).toStrictEqual(fixture('{ details: unknown }', started).details)
  const rendered = h.render('pstack_plan', started, false).render(RENDER_WIDTH)
  expect(rendered[0]?.trimEnd()).toBe('figure-it-out 0/2')
})

const line = (args: Parameters<typeof planCall>[0]) => planCall(args, theme).render(RENDER_WIDTH)[0]?.trimEnd()

test('the call header names the change in one line', () => {
  expect(line({ action: 'update', task: 2, status: 'done' })).toBe('<toolTitle>pstack_plan update <dim>2 → done')
  expect(line({ action: 'update' })).toBe('<toolTitle>pstack_plan update <dim>? → ?')
  expect(line({ action: 'start', route: 'bug-fix', goal: 'parser' })).toBe(
    '<toolTitle>pstack_plan start <dim>bug-fix: parser'
  )
  expect(line({ action: 'show' })).toBe('<toolTitle>pstack_plan show')
})

test('a failed plan change shows its error, not an empty plan', () => {
  const failed = { content: [{ type: 'text' as const, text: 'Unknown task' }], details: undefined }
  const lines = planResult(failed, true, theme)
    .render(RENDER_WIDTH)
    .map((l) => l.trimEnd())
  expect(lines).toStrictEqual(['<error>Unknown task'])
  const plan = startPlan('figure-it-out', 'g', ['a'])
  const shown = planResult({ content: [], details: plan }, false, theme).render(RENDER_WIDTH)
  expect(shown[0]?.trimEnd()).toBe('<toolTitle>figure-it-out 0/1')
})

const LONG_PLAN_STEPS = 10

test('the todo widget truncates past eight steps and points to pstack_plan show', () => {
  const steps = Array.from({ length: LONG_PLAN_STEPS }, (_, i) => `step ${i + 1}`)
  const plan = startPlan('figure-it-out', 'long run', steps)
  const lines = planWidget(plan, {
    workers: [{ id: 'worker-1', state: 'running' }],
    loop: true,
    verification: 'READY'
  })
  expect(lines).toStrictEqual([
    'pstack · figure-it-out · 0/10 steps · 1 worker',
    '',
    '[ ] 1. step 1',
    '[ ] 2. step 2',
    '[ ] 3. step 3',
    '[ ] 4. step 4',
    '[ ] 5. step 5',
    '[ ] 6. step 6',
    '[ ] 7. step 7',
    '[ ] 8. step 8',
    '2 more steps in pstack_plan show',
    '',
    'Workers',
    '  worker-1           running',
    '',
    'Loop: active',
    'Verification: READY'
  ])
  expect(planWidget(null)).toBeUndefined()
})
