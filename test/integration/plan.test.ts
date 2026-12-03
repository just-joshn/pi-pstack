import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { BuildSystemPromptOptions } from '@earendil-works/pi-coding-agent'
import { expect, onTestFinished, test, vi } from 'vitest'

import { packageRoot, potetoFileContext } from '../../src/lib/resources.ts'
import { playbookRoutes } from '../../src/lib/playbooks.ts'
import { ROOT_WAKE_SECONDS } from '../../src/lib/state.ts'
import { fixture } from './fixture.ts'
import { type Host, host, planned, readResult, type ToolResponse } from './host.ts'
import { nth } from './support.ts'

const woke = (response: ToolResponse) => fixture('Wake', readResult(response))
const WAKE_INTERVAL_MS = 5000
const HOUR_MS = 3_600_000
const SHA_LENGTH = 40
async function promptSection(h: Host, trigger: object = {}) {
  const base = h.ctx.getSystemPromptOptions()
  const systemPromptOptions: BuildSystemPromptOptions = {
    ...base,
    sections: { ...base.sections, 'other-extension': 'Retain this section' }
  }
  const replacement = await h.emit('before_agent_start', { ...trigger, systemPrompt: 'base', systemPromptOptions })
  return { replacement, sections: systemPromptOptions.sections }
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
  const task = nth(h.messages, 0)
  expect(task).toBe('fix the flaky smoke test')
  const { sections } = await promptSection(h, {
    messageType: 'custom',
    message: { customType: 'pstack.poteto-task', content: task }
  })
  expect(sections?.['pstack']).toMatch(/One-task poteto-mode/)
  expect(sections?.['pstack']).toMatch(/## Non-negotiables/)
  expect((await promptSection(h)).sections?.['pstack']).toBeUndefined()
  expect(h.entries.length).toBe(0)
})

test('/poteto-mode preserves workflow instructions when queued behind an active turn', async () => {
  const h = host()
  h.ctx.isIdle = () => false
  await h.cmd('poteto-mode', 'review the tests')
  expect(h.messages).toEqual([expect.stringMatching(/One-task poteto-mode[\s\S]*Operator request:\nreview the tests$/)])
  expect(h.entries).toStrictEqual([])
})

test('/poteto-mode accepts --on and --off without sending a model turn', async () => {
  const h = host()
  await h.cmd('poteto-mode', '--on')
  expect(h.state().mode).toBe(true)
  await h.cmd('poteto-mode', '--off')
  expect(h.state().mode).toBe(false)
  expect(h.messages).toStrictEqual([])
})

test('/poteto-mode keeps the legacy on and off aliases without sending a model turn', async () => {
  const h = host()
  await h.cmd('poteto-mode', ' on ')
  expect(h.state().mode).toBe(true)
  await h.cmd('poteto-mode', 'off')
  expect(h.state().mode).toBe(false)
  expect(h.messages).toStrictEqual([])
  expect(h.notifications).toStrictEqual([])
})

test('/poteto-mode new task starts fresh without dropping persistent mode', async () => {
  const h = host()
  await h.cmd('poteto-mode', '--on')
  await h.call('pstack_plan', { action: 'start', route: 'bug-fix', goal: 'old task' })
  await h.cmd('poteto-mode', 'new task trace the parser')
  expect(h.state()).toMatchObject({ mode: true, plan: null, wake: null })
  expect(h.messages.at(-1)).toBe('trace the parser')
})

test('/poteto-mode with missing or unknown arguments reports usage without asking for a prompt', async () => {
  const tui = host()
  await tui.cmd('poteto-mode', '--other')
  await tui.cmd('poteto-mode', 'new task')
  expect(tui.notifications).toEqual(['Use /poteto-mode <task>, --on, or --off.', 'Use /poteto-mode new task <task>.'])
  expect(tui.messages).toEqual([])
  const h = host({ mode: 'print' })
  let prompted = false
  h.ctx.ui.input = async () => {
    prompted = true
    return undefined
  }
  await h.cmd('poteto-mode')
  expect(h.messages).toStrictEqual(['Use /poteto-mode <task>, --on, or --off.'])
  expect(prompted).toBe(false)
})

test('the todo tool rejects an unknown route and reports the goal of a valid one', async () => {
  const h = host()
  await expect(
    h.call('pstack_plan', { action: 'start', route: 'no-such-route', goal: 'repair the pool' })
  ).rejects.toThrow(/known playbook/)
  expect(h.entries).toEqual([])
  await h.call('pstack_plan', { action: 'start', route: 'bug-fix', goal: 'repair the pool' })
  const status = fixture('Summary', readResult(await h.call('pstack_plan', { action: 'show' })))
  expect(status.plan).toMatchObject({ route: 'bug-fix', goal: 'repair the pool' })
  expect(status.wake).toBe(null)
  expect(status.complete).toBe(false)
})

test('/loop without arguments shows the loop, and stop halts it', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const h = host({ confirm: true })
  const shownLoop = () => fixture('Wake | null', JSON.parse(h.notifications.at(-1) ?? ''))
  await h.cmd('loop')
  expect(shownLoop()).toBe(null)
  await h.cmd('loop', '5 2 green')
  await h.cmd('loop')
  expect(shownLoop()).toStrictEqual({
    seconds: 5,
    max: 2,
    predicate: 'green',
    count: 0,
    running: true
  })
  await h.cmd('loop', 'stop')
  await h.cmd('loop')
  expect(shownLoop()?.running).toBe(false)
  vi.advanceTimersByTime(WAKE_INTERVAL_MS)
  expect(h.messages.length).toBe(0)
})

test('/loop stops an authorized wake that became due while Pi was busy', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const h = host({ confirm: true })
  h.ctx.isIdle = () => false
  await h.cmd('loop', '5 2 green')
  vi.advanceTimersByTime(WAKE_INTERVAL_MS)
  expect(h.messages).toStrictEqual([])
  const pending = { entries: [], outcome: 'completed', context: { canContinue: true } }
  const continuation = h.emit('agent_before_settle', pending)
  expect(continuation).toMatchObject({
    continue: true,
    entries: expect.arrayContaining([
      {
        type: 'custom_message',
        customType: 'pstack.wakeup',
        display: false,
        content: expect.stringContaining('Wake 1/2')
      }
    ])
  })
  expect(h.emit('agent_before_settle', pending)).toBeUndefined()

  await h.cmd('loop', '5 2 green')
  vi.advanceTimersByTime(WAKE_INTERVAL_MS)
  await h.cmd('loop', 'stop')
  expect(h.emit('agent_before_settle', pending)).toBeUndefined()
  expect(h.messages).toStrictEqual([])
  expect(woke(await h.call('pstack_wake', { action: 'show' })).running).toBe(false)
})

test('mode, run, todos and loop checkpoints restore only the selected branch', async () => {
  const h = host({ confirm: true })
  await h.cmd('poteto-mode', '--on')
  await h.call('pstack_plan', { action: 'start', route: 'feature', goal: 'verify both branches' })
  const fork = h.entries.length
  await h.call('pstack_plan', { action: 'update', task: 1, status: 'done', evidence: 'branch A only' })
  await h.cmd('poteto-mode', '--off')
  await h.cmd('loop', '5 1 green')
  const entryTypes = new Set(h.entries.map(({ customType }) => customType))
  expect(entryTypes).toEqual(
    new Set(['pstack.mode', 'pstack.run', 'pstack.todos', 'pstack.loop', 'pstack.authorization'])
  )
  expect(h.entries.find((entry) => entry.customType === 'pstack.authorization')?.data).toStrictEqual({
    action: 'start-loop',
    seconds: 5,
    max: 1,
    predicate: 'green'
  })
  h.entries.splice(fork)
  await h.emit('session_tree')
  const shown = fixture('Summary', readResult(await h.call('pstack_plan', { action: 'show' })))
  expect(shown.mode).toBe(true)
  expect(shown.plan?.tasks[0]).toMatchObject({ status: 'pending', evidence: '' })
  expect(shown.wake).toBe(null)
})

test('the native todo widget reflects plan updates and clears on a fresh task', async () => {
  const h = host()
  h.ctx.ui.setWidget = vi.fn()
  await h.call('pstack_plan', { action: 'custom', goal: 'verify', steps: ['check'] })
  expect(h.ctx.ui.setWidget).toHaveBeenLastCalledWith('pstack-todos', [
    'pstack · figure-it-out · 0/1 steps',
    '',
    '[ ] 1. check',
    '',
    'Loop: inactive',
    'Verification: pending'
  ])
  await h.call('pstack_plan', { action: 'update', task: 1, status: 'done', evidence: 'verified' })
  expect(h.ctx.ui.setWidget).toHaveBeenLastCalledWith('pstack-todos', [
    'pstack · figure-it-out · 1/1 steps',
    '',
    '[x] 1. check',
    '',
    'Loop: inactive',
    'Verification: pending'
  ])
  await h.cmd('poteto-mode', 'new task check model setup')
  expect(h.ctx.ui.setWidget).toHaveBeenLastCalledWith('pstack-todos', undefined)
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
  await h.cmd('poteto-mode', '--on')
  expect(h.state().mode).toBe(true)
  const prompt = (await promptSection(h)).sections?.['pstack']
  assert(prompt)
  expect(
    prompt.includes(`Persistent poteto-mode. File: ${join(packageRoot, 'skills/poteto-mode/SKILL.md')}\n`)
  ).toBeTruthy()
  expect(prompt.includes(`other relative paths resolve from ${join(packageRoot, 'skills/poteto-mode')}.`)).toBeTruthy()
  expect(prompt.includes('## Subagents')).toBeTruthy()
  const started = await h.call('pstack_plan', { action: 'start', route: 'bug-fix', goal: 'repair' })
  expect(started.content[0]?.text).toContain('### Bug fix')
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
  await h.cmd('poteto-mode', 'new task inspect the parser')
  expect(h.state().plan).toBe(null)
})

test('timer does not start without confirmation, is cancelled on shutdown and denied headless', async () => {
  const h = host()
  await h.cmd('loop', '5 2 done')
  expect(h.entries.length).toBe(0)
  const yes = host({ confirm: true })
  await yes.cmd('loop', '5 2 done')
  expect(yes.state().wake?.running).toBe(true)
  await yes.cmd('loop', 'stop')
  expect(yes.state().wake?.running).toBe(false)
  yes.emit('session_shutdown')
  const headless = host({ mode: 'print' })
  await expect(() => headless.cmd('loop', '5 2 done')).rejects.toThrow()
})

for (const mode of ['print', 'json'] as const)
  test(`${mode} mode rejects merges and worktree removal before executing shell`, async () => {
    const h = host({ mode, confirm: true })
    await expect(() =>
      h.call('pstack_plan', { action: 'start', route: 'shipping', goal: 'Merge reviewed PR' })
    ).rejects.toThrow(/operator approval/)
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
  await h.cmd('loop', '5 1 green')
  await h.emit('session_tree')
  vi.advanceTimersByTime(WAKE_INTERVAL_MS)
  expect(h.messages.length).toBe(0)
  await h.cmd('loop', '5 1 green')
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
  expect((await promptSection(h)).sections?.['pstack']).toBeUndefined()
})

test('Team Kit rules appear in their own system-prompt section only while poteto-mode is on', async () => {
  const h = host()
  expect((await promptSection(h)).sections?.['pstack']).toBeUndefined()
  await h.cmd('poteto-mode', '--on')
  const { replacement, sections } = await promptSection(h)
  expect(replacement).toBeUndefined()
  assert(sections)
  expect(sections['other-extension']).toBe('Retain this section')
  const prompt = sections['pstack']
  expect(prompt).toMatch(/# No inline imports/)
  expect(prompt).toMatch(/# Exhaustive TypeScript switches/)
  const [imports, switches, router] = await Promise.all(
    [
      'upstream/rules/no-inline-imports.md',
      'upstream/rules/typescript-exhaustive-switch.md',
      'skills/poteto-mode/SKILL.md'
    ].map((path) => readFile(join(packageRoot, path), 'utf8'))
  )
  expect(prompt).toBe(
    [
      ['Team Kit rules:', imports, switches].join('\n\n'),
      `Persistent poteto-mode. ${potetoFileContext(join(packageRoot, 'skills/poteto-mode/SKILL.md'))}\n\n${router}`
    ].join('\n\n')
  )
})

test('pause survives reopening and work resumes only after scoped confirmation', async () => {
  const h = host()
  await h.call('pstack_plan', { action: 'start', route: 'feature', goal: 'keep the same run' })
  const run = h.state().plan?.runId
  await h.cmd('pstack-pause')
  await h.emit('session_start')
  expect(h.state().plan).toMatchObject({ runId: run, phase: 'paused' })
  const change = { action: 'update', task: 1, status: 'active' }
  await expect(h.call('pstack_plan', change)).rejects.toThrow(/paused/)
  await expect(h.call('pstack_plan', { action: 'resume' })).rejects.toThrow(/not authorized/)
  expect(h.entries.filter((entry) => entry.customType === 'pstack.authorization')).toStrictEqual([])
  h.ctx.ui.confirm = async () => true
  await h.call('pstack_plan', { action: 'resume' })
  expect(h.entries.find((entry) => entry.customType === 'pstack.authorization')?.data).toStrictEqual({
    action: 'resume-run',
    route: 'feature',
    runId: run,
    goal: 'keep the same run'
  })
  await h.call('pstack_plan', change)
  expect(h.state().plan).toMatchObject({
    runId: run,
    phase: 'active',
    tasks: expect.arrayContaining([expect.objectContaining({ id: 1, status: 'active' })])
  })
})

test('a fresh task keeps the resume note written by a pause', async () => {
  const { h } = await finishedPlan()
  await h.cmd('pstack-pause')
  const history = fixture(
    '{ entries: unknown[]; artifacts: string }',
    readResult(await h.call('pstack_history', { limit: 1 }))
  )
  expect(history.entries.length).toBe(1)
  const path = join(history.artifacts, 'resume.json')
  const resumeGoal = async () => fixture('Summary', JSON.parse(await readFile(path, 'utf8'))).plan?.goal
  expect(await resumeGoal()).toBe('verify')
  await h.cmd('poteto-mode', 'new task another request')
  const shown = fixture('Summary', readResult(await h.call('pstack_plan', { action: 'show' })))
  expect(shown.plan).toBe(null)
  expect(await resumeGoal()).toBe('verify')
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
  await h.cmd('loop', '5 2 green')
  await expect(() => h.call('pstack_wake', { action: 'stop', evidence: ' ' })).rejects.toThrow(/evidence/)
  const stopped = woke(await h.call('pstack_wake', { action: 'stop', evidence: 'CI green on abc123' }))
  expect(stopped.running).toBe(false)
  expect(stopped.stopEvidence).toBe('CI green on abc123')
  expect(h.state().wake?.stopEvidence).toBe('CI green on abc123')
  await h.cmd('loop', '5 2 green')
  expect(h.state().wake?.running).toBe(true)
  expect(h.state().wake?.stopEvidence).toBe(undefined)
  h.emit('session_shutdown')
})

test('the approved Autopilot-full route accepts the original one-hour root wake without a fixed count', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const h = host({ confirm: true })
  await h.call('pstack_plan', { action: 'start', route: 'autopilot-full', goal: 'supervise the approved queue' })
  const start = await h.call('pstack_wake', { action: 'start', seconds: ROOT_WAKE_SECONDS })
  const wake = woke(start)
  expect(wake).toMatchObject({ seconds: ROOT_WAKE_SECONDS, max: null, running: true, count: 0 })
  expect(wake.nextAt).toBe(Date.now() + HOUR_MS)
  expect(h.entries.some((entry) => entry.customType === 'pstack.authorization')).toBe(true)
  vi.advanceTimersByTime(HOUR_MS)
  expect(h.messages.at(-1)).toContain('Autopilot-full root tick 1')
  await h.cmd('loop', 'stop')
  expect(h.state().plan?.phase).toBe('paused')
  expect(h.state().wake?.running).toBe(false)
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
      `File: ${join(packageRoot, 'skills/poteto-mode/playbooks/babysit.md')}\nA path starting with ../`
    )
  ).toBeTruthy()
})

test('pause blocks pstack_ship and pstack_wake start at tool_call while allowing read-only wake show', async () => {
  const h = host()
  await h.call('pstack_plan', { action: 'start', route: 'feature', goal: 'hold' })
  await h.cmd('pstack-pause')
  expect(h.emit('tool_call', { toolName: 'pstack_ship', input: {} })).toMatchObject({ block: true })
  expect(h.emit('tool_call', { toolName: 'pstack_wake', input: { action: 'start' } })).toMatchObject({ block: true })
  expect(h.emit('tool_call', { toolName: 'pstack_wake', input: { action: 'show' } })).toBeUndefined()
})

test('compaction saves a workflow checkpoint and before_agent_start preserves active loop state', async () => {
  const h = host({ confirm: true })
  await h.emit('session_before_compact')
  await expect(readFile(join(h.artifacts, 'compaction-checkpoint.json'), 'utf8')).rejects.toMatchObject({
    code: 'ENOENT'
  })
  await h.call('pstack_plan', { action: 'start', route: 'bug-fix', goal: 'survive compaction' })
  await h.cmd('loop', '30 3 tests pass')
  await h.emit('session_before_compact')
  const saved: unknown = JSON.parse(await readFile(join(h.artifacts, 'compaction-checkpoint.json'), 'utf8'))
  expect(saved).toMatchObject({
    plan: expect.objectContaining({ route: 'bug-fix', goal: 'survive compaction' }),
    wake: expect.objectContaining({ seconds: 30, max: 3, predicate: 'tests pass', running: true })
  })
  const prompt = (await promptSection(h)).sections?.['pstack']
  expect(prompt).toContain('Active wake loop')
  expect(prompt).toContain('tests pass')
})

test('a due wake that cannot continue at agent_before_settle is delivered on agent_settled', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const h = host({ confirm: true })
  h.ctx.isIdle = () => false
  await h.cmd('loop', '5 2 green')
  vi.advanceTimersByTime(WAKE_INTERVAL_MS)
  expect(
    h.emit('agent_before_settle', { entries: [], outcome: 'completed', context: { canContinue: false } })
  ).toBeUndefined()
  expect(h.messages).toStrictEqual([])
  h.ctx.isIdle = () => true
  h.emit('agent_settled', { aborted: false })
  expect(h.messages).toHaveLength(1)
  expect(h.messages[0]).toContain('Wake 1/2')
})

test('the plan schema offers exactly the playbook ids as routes and asks for an update after each task', () => {
  const tool = host().tools.get('pstack_plan')
  const schema = fixture('{ parameters: { properties: { route: unknown } } }', tool).parameters.properties.route
  const routes = fixture('{ enum: string[] }', schema).enum
  expect(routes).toStrictEqual([...playbookRoutes])
  expect(routes).toContain('runtime-forensics')
  const { promptGuidelines } = fixture('{ promptGuidelines: string[] }', tool)
  expect(promptGuidelines.join('\n')).toMatch(/pstack_plan action update[\s\S]*before you start the next task/)
})

test('finish names the missing condition and the schema says it needs evidence', async () => {
  const h = host()
  const schema = fixture(
    '{ parameters: { properties: { evidence: { description: string } } } }',
    h.tools.get('pstack_plan')
  )
  expect(schema.parameters.properties.evidence.description).toMatch(/finish/)
  await h.call('pstack_plan', { action: 'custom', goal: 'verify', steps: ['check'] })
  await expect(h.call('pstack_plan', { action: 'finish', evidence: 'green' })).rejects.toThrow(
    /every task done or skipped/
  )
  await h.call('pstack_plan', { action: 'update', task: 1, status: 'done', evidence: 'passed' })
  await expect(h.call('pstack_plan', { action: 'finish' })).rejects.toThrow(/evidence that the goal is met/)
  expect(planned(await h.call('pstack_plan', { action: 'finish', evidence: 'green' })).plan?.finishedEvidence).toBe(
    'green'
  )
})

const playbook = (route: string) => readFile(join(packageRoot, `skills/poteto-mode/playbooks/${route}.md`), 'utf8')
const CAT_N_WIDTH = 6
const numbered = (text: string) =>
  text
    .split('\n')
    .map((line, i) => `${String(i + 1).padStart(CAT_N_WIDTH)}\t${line}`)
    .join('\n')
const toolResult = (h: Host, toolName: string, input: Record<string, unknown>, text: string) =>
  h.emit('tool_result', { toolName, input, isError: false, content: [{ type: 'text', text }] })
const reminderOf = (patch: unknown) =>
  patch === undefined ? undefined : fixture('{ content: { text: string }[] }', patch).content.at(-1)?.text

test('a playbook shown in a poteto run with no active plan asks for pstack_plan start before its steps', async () => {
  const h = host()
  await h.cmd('poteto-mode', 'fix the parser')
  await promptSection(h, {
    messageType: 'custom',
    message: { customType: 'pstack.poteto-task', content: 'fix the parser' }
  })
  const bugFix = await playbook('bug-fix')
  const viaRead = await toolResult(h, 'read', { path: 'playbooks/bug-fix.md' }, bugFix)
  expect(fixture('{ content: { text: string }[] }', viaRead).content[0]?.text).toBe(bugFix)
  expect(reminderOf(viaRead)).toMatch(/pstack_plan action start/)
  const command = 'P=/pkg/skills/poteto-mode; cat -n $P/playbooks/trace-forensics.md'
  const viaShell = await toolResult(h, 'bash', { command }, numbered(await playbook('trace-forensics')))
  expect(reminderOf(viaShell)).toMatch(/pstack_plan action start/)
  const failedLater = await h.emit('tool_result', {
    toolName: 'bash',
    input: { command: 'cat $P/playbooks/authoring-a-skill.md; ls -R .pi' },
    isError: true,
    content: [{ type: 'text', text: `${await playbook('authoring-a-skill')}\nls: .pi: No such file or directory` }]
  })
  expect(reminderOf(failedLater)).toMatch(/pstack_plan action start/)
  const source = 'export function parseQuery(input) {\n  return input\n}'
  expect(await toolResult(h, 'read', { path: 'src/query-parser.mjs' }, source)).toBeUndefined()
  await h.call('pstack_plan', { action: 'start', route: 'bug-fix', goal: 'fix the parser' })
  expect(await toolResult(h, 'read', { path: 'playbooks/bug-fix.md' }, bugFix)).toBeUndefined()
})

test('a playbook shown outside poteto-mode or during a paused run is left alone', async () => {
  const h = host()
  const bugFix = await playbook('bug-fix')
  await promptSection(h)
  expect(await toolResult(h, 'read', { path: 'playbooks/bug-fix.md' }, bugFix)).toBeUndefined()
  await h.cmd('poteto-mode', '--on')
  await h.call('pstack_plan', { action: 'start', route: 'bug-fix', goal: 'fix the parser' })
  await h.cmd('pstack-pause')
  await promptSection(h)
  expect(h.state().plan?.phase).toBe('paused')
  expect(await toolResult(h, 'read', { path: 'playbooks/bug-fix.md' }, bugFix)).toBeUndefined()
})

test('starting Pause safely during an active run pauses that run instead of replacing it', async () => {
  const h = host()
  let aborted = false
  h.ctx.isIdle = () => false
  h.ctx.abort = () => {
    aborted = true
  }
  await h.call('pstack_plan', { action: 'start', route: 'autonomous-run', goal: 'drive the eval to green' })
  await h.call('pstack_plan', { action: 'update', task: 1, status: 'done', evidence: 'predicate written' })
  await h.call('pstack_wake', { action: 'start', seconds: 3600, max: 24, predicate: 'eval green' })
  const run = h.state().plan?.runId
  const started = await h.call('pstack_plan', { action: 'start', route: 'pause-safely', goal: 'stop for the night' })
  expect(started.content[0]?.text).toContain('### Pause safely')
  expect(h.state().plan).toMatchObject({ runId: run, route: 'autonomous-run', phase: 'paused' })
  expect(h.state().plan?.tasks[0]).toMatchObject({ status: 'done', evidence: 'predicate written' })
  expect(h.state().wake?.running).toBe(false)
  expect(aborted, 'the agent finishes its own safe stop').toBe(false)
  await expect(readFile(join(h.artifacts, 'resume.json'), 'utf8')).resolves.toContain(run ?? 'missing run')
})
