import { fixture } from './fixture.ts'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, onTestFinished, test, vi } from 'vitest'

import { fileContext, routes, srcDir } from '../../src/lib/catalog.ts'
import { isRecord } from '../../src/lib/validation.ts'
import { host, planned, readResult, type ToolResponse } from './host.ts'
import { nth } from './support.ts'

const woke = (response: ToolResponse) => fixture('Wake', readResult(response))
const ROUTE_NOTICES = 3
const WAKE_INTERVAL_MS = 5000
const SHA_LENGTH = 40
function systemPrompt(started: unknown) {
  const prompt = isRecord(started) ? started['systemPrompt'] : undefined
  assert(typeof prompt === 'string')
  return prompt
}
async function finishedPlan() {
  const h = host()
  await h.call('pstack_plan', { action: 'custom', goal: 'verify', steps: ['check'] })
  await h.call('pstack_plan', { action: 'update', task: 1, status: 'done', evidence: 'passed' })
  const done = planned(await h.call('pstack_plan', { action: 'finish', evidence: 'green' }))
  return { h, done }
}

test('/poteto-mode with a goal runs the router once without saving the mode', async () => {
  const h = host()
  await h.cmd('poteto-mode', ' fix the flaky smoke test ')
  const prompt = nth(h.messages, 0)
  expect(prompt).toMatch(/^Execute the Pi-native workflow poteto-mode /)
  expect(prompt).toMatch(/\nOperator request:\nfix the flaky smoke test$/)
  expect(h.entries.length).toBe(0)
})

test('/poteto-mode off turns a saved mode back off and sends nothing', async () => {
  const h = host()
  await h.cmd('poteto-mode', 'on')
  expect(h.state().mode).toBe(true)
  await h.cmd('poteto-mode', 'off')
  expect(h.state().mode).toBe(false)
  expect(h.messages.length).toBe(0)
})

test('/poteto-mode without a goal asks for one and sends nothing when the prompt is dismissed', async () => {
  const h = host()
  const prompts: string[] = []
  let answer: string | undefined = 'ship the fix; done when CI is green'
  h.ctx.ui.input = async (title) => {
    prompts.push(title)
    return answer
  }
  await h.cmd('poteto-mode')
  answer = undefined
  await h.cmd('poteto-mode')
  expect(prompts).toStrictEqual(Array(2).fill('Goal and observable completion predicate'))
  expect(h.messages.length).toBe(1)
  expect(nth(h.messages, 0)).toMatch(/\nOperator request:\nship the fix; done when CI is green$/)
})

test('/poteto-mode without a goal explains its usage where there is no UI', async () => {
  const h = host({ mode: 'print' })
  let prompted = false
  h.ctx.ui.input = async () => {
    prompted = true
    return undefined
  }
  await h.cmd('poteto-mode')
  expect(h.messages).toStrictEqual(['Use /poteto-mode on or /poteto-mode <goal>.'])
  expect(prompted).toBe(false)
})

test('/pstack-run lists the routes instead of starting an unknown route or an empty goal', async () => {
  const h = host()
  await h.cmd('pstack-run')
  await h.cmd('pstack-run', 'bug-fix')
  await h.cmd('pstack-run', 'no-such-route repair the pool')
  expect(h.notifications).toStrictEqual(Array(ROUTE_NOTICES).fill(`Choose a route and goal:\n${routes.join(', ')}`))
  expect(h.entries.length).toBe(0)
  expect(h.messages.length).toBe(0)
})

test('/pstack-status shows the goal, the plan and the loop', async () => {
  const h = host()
  await h.cmd('pstack-goal', 'ship 0.2')
  await h.cmd('pstack-run', 'bug-fix repair the pool')
  await h.cmd('pstack-status')
  const status = fixture('Summary', JSON.parse(nth(h.notifications, 0)))
  expect(status.goal).toBe('ship 0.2')
  expect(status.plan?.route).toBe('bug-fix')
  expect(status.plan?.goal).toBe('repair the pool')
  expect(status.wake).toBe(null)
  expect(status.complete).toBe(false)
})

test('/pstack-goal shows, replaces and clears the branch goal', async () => {
  const h = host()
  await h.cmd('pstack-goal')
  await h.cmd('pstack-goal', ' ship 0.2 ')
  await h.cmd('pstack-goal')
  await h.cmd('pstack-goal', 'clear')
  await h.cmd('pstack-goal')
  expect(h.notifications).toStrictEqual(['No goal', 'ship 0.2', 'No goal'])
  expect(h.state().goal).toBe('')
})

test('/pstack-loop without arguments shows the loop, and stop halts it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const h = host({ confirm: true })
  const shownLoop = () => fixture('Wake | null', JSON.parse(h.notifications.at(-1) ?? ''))
  await h.cmd('pstack-loop')
  expect(shownLoop()).toBe(null)
  await h.cmd('pstack-loop', '5 2 green')
  await h.cmd('pstack-loop')
  expect(shownLoop()).toStrictEqual({
    seconds: 5,
    max: 2,
    predicate: 'green',
    count: 0,
    running: true
  })
  await h.cmd('pstack-loop', 'stop')
  await h.cmd('pstack-loop')
  expect(shownLoop()?.running).toBe(false)
  vi.advanceTimersByTime(WAKE_INTERVAL_MS)
  expect(h.messages.length).toBe(0)
})

test('a plan update names both a task and a known status', async () => {
  const h = host()
  await h.call('pstack_plan', { action: 'custom', goal: 'verify', steps: ['check'] })
  const update = (change: object) => h.call('pstack_plan', { action: 'update', ...change })
  await expect(() => update({ status: 'done', evidence: 'x' })).rejects.toThrow(/task and status/)
  await expect(() => update({ task: 1 })).rejects.toThrow(/task and status/)
  await expect(() => update({ task: 1, status: 'finished' })).rejects.toThrow(/task and status/)
  expect(h.state().plan?.tasks[0]?.status).toBe('pending')
})

test('the plan tool starts nothing without a goal', async () => {
  const h = host()
  await expect(() => h.call('pstack_plan', { action: 'start', route: 'bug-fix' })).rejects.toThrow(/goal is required/)
  await expect(() => h.call('pstack_plan', { action: 'custom', steps: ['check'] })).rejects.toThrow(/goal is required/)
  expect(h.entries.length).toBe(0)
})

test('command activation, explicit plan, native tool update and restore', async () => {
  const h = host()
  await h.cmd('poteto-mode', 'on')
  expect(h.state().mode).toBe(true)
  const prompt = systemPrompt(await h.emit('before_agent_start', { systemPrompt: 'base' }))
  expect(prompt.includes(`Persistent poteto-mode. File: ${join(srcDir, 'skills/poteto-mode/SKILL.md')}\n`)).toBeTruthy()
  expect(prompt.includes(`other relative paths resolve from ${join(srcDir, 'skills/poteto-mode')}.`)).toBeTruthy()
  expect(prompt.includes('## Subagents')).toBeTruthy()
  await h.cmd('pstack-run', 'bug-fix repair')
  expect(h.messages.at(-1)?.includes('### Bug fix')).toBeTruthy()
  expect(h.state().plan?.route).toBe('bug-fix')
  await h.call('pstack_plan', {
    action: 'update',
    task: 1,
    status: 'done',
    evidence: 'red test'
  })
  expect(h.state().plan?.tasks[0]?.status).toBe('done')
  await expect(() => h.call('pstack_plan', { action: 'finish', evidence: 'not enough' })).rejects.toThrow()
  h.emit('session_tree')
  expect(h.state().plan?.tasks[0]?.evidence).toBe('red test')
  await h.cmd('pstack-clear')
  expect(h.state().plan).toBe(null)
})

test('timer does not start without confirmation, is cancelled on shutdown and denied headless', async () => {
  const h = host()
  await h.cmd('pstack-loop', '5 2 done')
  expect(h.entries.length).toBe(0)
  const yes = host({ confirm: true })
  await yes.cmd('pstack-loop', '5 2 done')
  expect(yes.state().wake?.running).toBe(true)
  await yes.cmd('pstack-loop', 'stop')
  expect(yes.state().wake?.running).toBe(false)
  yes.emit('session_shutdown')
  const headless = host({ mode: 'print' })
  await expect(() => headless.cmd('pstack-loop', '5 2 done')).rejects.toThrow()
})

for (const mode of ['print', 'json'] as const)
  test(`${mode} mode rejects merges and worktree removal before executing shell`, async () => {
    const h = host({ mode, confirm: true })
    await h.cmd('pstack-run', 'shipping Merge reviewed PR')
    await expect(() =>
      h.call('pstack_ship', {
        proofs: [{ number: 1, head: 'a'.repeat(SHA_LENGTH), evidence: 'proof', independent: true }]
      })
    ).rejects.toThrow(/interactive approval/)
    await expect(() => h.call('pstack_worktree', { action: 'remove', name: 'fixture', base: 'HEAD' })).rejects.toThrow(
      /Removal not authorized/
    )
    expect(h.executions.length).toBe(0)
  })

test('a restored or completed wake loop cannot enqueue another turn', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const h = host({ confirm: true })
  await h.cmd('pstack-loop', '5 1 green')
  h.emit('session_tree')
  vi.advanceTimersByTime(WAKE_INTERVAL_MS)
  expect(h.messages.length).toBe(0)
  await h.cmd('pstack-loop', '5 1 green')
  vi.advanceTimersByTime(WAKE_INTERVAL_MS)
  expect(h.messages.length).toBe(1)
  expect(h.messages[0] ?? '').toMatch(/Wake 1\/1/)
  h.emit('agent_settled', { aborted: false })
  vi.advanceTimersByTime(WAKE_INTERVAL_MS)
  expect(h.messages.length).toBe(1)
  expect(woke(await h.call('pstack_wake', { action: 'show' })).running).toBe(false)
})

test('the plan tool accepts custom steps only through the custom action', async () => {
  const h = host()
  await expect(() =>
    h.call('pstack_plan', {
      action: 'start',
      route: 'figure-it-out',
      goal: 'verify',
      steps: ['check']
    })
  ).rejects.toThrow(/known playbook/)
  expect(h.entries.length).toBe(0)
  const made = planned(await h.call('pstack_plan', { action: 'custom', goal: 'verify', steps: ['check'] }))
  expect(made.complete).toBe(false)
})

test('a finished plan records its evidence and leaves the system prompt alone', async () => {
  const { h, done } = await finishedPlan()
  expect(done.plan?.finishedEvidence).toBe('green')
  expect(await h.emit('before_agent_start', { systemPrompt: 'base' })).toBe(undefined)
})

test('Team Kit rules are appended to the system prompt only while poteto-mode is on', async () => {
  const h = host()
  expect(await h.emit('before_agent_start', { systemPrompt: 'base' })).toBe(undefined)
  await h.cmd('poteto-mode', 'on')
  const prompt = systemPrompt(await h.emit('before_agent_start', { systemPrompt: 'base' }))
  expect(prompt.startsWith('base\n\n')).toBeTruthy()
  expect(prompt).toMatch(/# No inline imports/)
  expect(prompt).toMatch(/# Exhaustive TypeScript switches/)
  const [imports, switches, router] = await Promise.all(
    [
      'reference/rules/no-inline-imports.md',
      'reference/rules/typescript-exhaustive-switch.md',
      'skills/poteto-mode/SKILL.md'
    ].map((path) => readFile(join(srcDir, path), 'utf8'))
  )
  expect(prompt).toBe(
    [
      'base',
      ['Team Kit rules:', imports, switches].join('\n\n'),
      `Persistent poteto-mode. ${fileContext(join(srcDir, 'skills/poteto-mode/SKILL.md'))}\n\n${router}`
    ].join('\n\n')
  )
})

test('clearing state keeps the resume note written by a pause', async () => {
  const { h } = await finishedPlan()
  await h.cmd('pstack-goal', 'keep progress')
  await h.cmd('pstack-pause')
  const history = fixture(
    '{ entries: unknown[]; artifacts: string }',
    readResult(await h.call('pstack_history', { limit: 1 }))
  )
  expect(history.entries.length).toBe(1)
  const path = join(history.artifacts, 'resume.json')
  const resumeGoal = async () => fixture('{ goal: string }', JSON.parse(await readFile(path, 'utf8'))).goal
  expect(await resumeGoal()).toBe('keep progress')
  await h.cmd('pstack-clear')
  const shown = fixture('Summary', readResult(await h.call('pstack_plan', { action: 'show' })))
  expect(shown.plan).toBe(null)
  expect(await resumeGoal()).toBe('keep progress')
})

test('the agent cannot select a merge-capable route without operator approval', async () => {
  const start = { action: 'start', route: 'shipping', goal: 'Merge reviewed PR' }
  for (const h of [host({ confirm: false }), host({ mode: 'print', confirm: true })]) {
    await expect(() => h.call('pstack_plan', start)).rejects.toThrow(/operator approval/)
    expect(h.entries.length).toBe(0)
  }
  const approved = host({ confirm: true })
  const made = planned(await approved.call('pstack_plan', start))
  expect(made.plan?.route).toBe('shipping')
  const confirmations: string[] = []
  const other = host({
    confirm: (title) => {
      confirmations.push(title)
      return true
    }
  })
  await other.call('pstack_plan', { action: 'start', route: 'bug-fix', goal: 'repair' })
  expect(confirmations).toStrictEqual([])
})

test('stopping a wake loop records why it stopped', async () => {
  const h = host({ confirm: true })
  await h.cmd('pstack-loop', '5 2 green')
  await expect(() => h.call('pstack_wake', { action: 'stop', evidence: ' ' })).rejects.toThrow(/evidence/)
  const stopped = woke(await h.call('pstack_wake', { action: 'stop', evidence: 'CI green on abc123' }))
  expect(stopped.running).toBe(false)
  expect(stopped.stopEvidence).toBe('CI green on abc123')
  expect(h.state().wake?.stopEvidence).toBe('CI green on abc123')
  await h.cmd('pstack-loop', '5 2 green')
  expect(h.state().wake?.running).toBe(true)
  expect(h.state().wake?.stopEvidence).toBe(undefined)
  h.emit('session_shutdown')
})

test('the agent arms the wake loop itself, as upstream arms /loop, and only in an open session', async () => {
  const h = host()
  await h.call('pstack_wake', { action: 'start', seconds: 3600, max: 24, predicate: 'CI green' })
  expect(h.state().wake).toStrictEqual({
    seconds: 3600,
    max: 24,
    predicate: 'CI green',
    count: 0,
    running: true
  })
  await expect(() => h.call('pstack_wake', { action: 'start', seconds: 1, max: 1, predicate: 'x' })).rejects.toThrow(
    /5–86400 seconds/
  )
  await h.call('pstack_wake', { action: 'stop', evidence: 'CI green at abc123' })
  expect(h.state().wake?.running).toBe(false)
  const headless = host({ mode: 'print' })
  await expect(() =>
    headless.call('pstack_wake', { action: 'start', seconds: 60, max: 1, predicate: 'x' })
  ).rejects.toThrow(/open interactive Pi session/)
})

test('a playbook step adds tasks to the open plan, as upstream adds todo items', async () => {
  const h = host()
  await h.call('pstack_plan', { action: 'start', route: 'feature', goal: 'ship it' })
  const before = h.state().plan?.tasks.length ?? 0
  const checkpoint = ['Blocking first steps', 'Independent workstreams']
  await h.call('pstack_plan', { action: 'add', steps: checkpoint })
  const tasks = h.state().plan?.tasks ?? []
  expect(tasks.slice(before).map(({ id, text, status }) => ({ id, text, status }))).toStrictEqual(
    checkpoint.map((text, i) => ({ id: before + i + 1, text, status: 'pending' }))
  )
  await expect(() => h.call('pstack_plan', { action: 'add', steps: [] })).rejects.toThrow(/Supply/)
  await expect(() => host().call('pstack_plan', { action: 'add', steps: ['x'] })).rejects.toThrow(/No active plan/)
})

test('added tasks go after the named task, as figure-it-out puts its steps between phases', async () => {
  const h = host()
  await h.call('pstack_plan', { action: 'custom', goal: 'g', steps: ['A', 'B', 'C', 'D'] })
  await h.call('pstack_plan', { action: 'update', task: 1, status: 'done', evidence: 'ok' })
  await h.call('pstack_plan', { action: 'add', steps: ['step 1', 'step 2'], task: 3 })
  const tasks = h.state().plan?.tasks ?? []
  expect(tasks.map(({ id, text, status }) => `${id}:${text}:${status}`)).toStrictEqual([
    '1:A:done',
    '2:B:pending',
    '3:C:pending',
    '4:step 1:pending',
    '5:step 2:pending',
    '6:D:pending'
  ])
  await expect(() => h.call('pstack_plan', { action: 'add', steps: ['x'], task: 9 })).rejects.toThrow(/Unknown task/)
})

test('starting a playbook plan returns where the playbook is, so its paths resolve', async () => {
  const h = host()
  const started = fixture(
    '{ location: string; instructions: string }',
    readResult(await h.call('pstack_plan', { action: 'start', route: 'babysit', goal: 'watch' }))
  )
  expect(
    started.location.includes(
      `File: ${join(srcDir, 'skills/poteto-mode/playbooks/babysit.md')}\nA path starting with ../`
    )
  ).toBeTruthy()
})
