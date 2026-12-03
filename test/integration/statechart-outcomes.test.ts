import type * as childProcess from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, test, vi } from 'vitest'

import { check } from '../../skills/statechart/scripts/run.ts'

const fixtures = fileURLToPath(new URL('../../tests/fixtures/statechart-check/', import.meta.url))

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof childProcess>()
  return {
    ...actual,
    spawn: (command: string, args: string[], options: childProcess.SpawnOptions) => {
      if (command !== 'fixture-java') return actual.spawn(command, args, options)
      return actual.spawn(process.execPath, [path.join(fixtures, 'fake-java.mjs'), ...args], options)
    }
  }
})

async function outcome(name: string, spec: string, config: string) {
  const folder = path.join(fixtures, 'outcomes', name)
  vi.stubEnv('JAVA', 'fixture-java')
  vi.stubEnv('TLA2TOOLS', path.join(fixtures, 'unused.jar'))
  vi.stubEnv('STATECHART_FIXTURE', folder)
  return check(path.join(folder, spec), path.join(folder, config))
}

const verdicts = (rules: { rule: unknown; outcome: unknown }[]) => rules.map(({ rule, outcome }) => ({ rule, outcome }))

async function rejection(run: Promise<unknown>): Promise<Error> {
  try {
    await run
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('the chart run was expected to reject')
}

const thirdSeen = 3

test('holds every rule and draws the whole graph when TLC finds no error', async () => {
  const result = await outcome('counter-pass', 'Counter.tla', 'Counter.cfg')
  expect(result.exit).toBe(0)
  expect(result.stop).toBe(undefined)
  expect(result.drawing).toBe(undefined)
  expect(result.spec.variables).toStrictEqual(['x'])
  expect(verdicts(result.rules)).toStrictEqual([{ rule: { kind: 'invariant', name: 'Parity' }, outcome: 'holds' }])
  expect(result.states).toStrictEqual({ distinct: 3, initial: 1, complete: true, cut: false })
  expect(
    result.properties.map(({ rule, outcome, bug, initialOnly }) => ({ rule, outcome, bug, initialOnly }))
  ).toStrictEqual([
    { rule: { kind: 'property', name: 'NeverThree' }, outcome: 'holds', bug: undefined, initialOnly: true }
  ])
  expect(result.paths).toBe(undefined)
  const states = [...result.graph.states.values()]
  expect(states.map((state) => state.vars.x)).toStrictEqual([0, 1, 2])
  expect(states[0]?.start).toBe(true)
  expect(states.map((state) => state.breaks)).toStrictEqual([[], [], []])
  expect(result.graph.steps.map((step) => step.action)).toStrictEqual(['Next', 'Next'])
})

test('marks the terminal state a deadlock ends on', async () => {
  const result = await outcome('deadlock', 'Counter.tla', 'Counter.cfg')
  expect(result.exit).toBe(1)
  expect(result.drawing).toBe(undefined)
  expect(verdicts(result.rules)).toStrictEqual([{ rule: { kind: 'deadlock', name: 'NoDeadlock' }, outcome: 'broken' }])
  const states = [...result.graph.states.values()]
  expect(states.map((state) => state.vars.x)).toStrictEqual([0, 1, 2])
  expect(states[2]?.breaks).toStrictEqual([{ kind: 'deadlock', name: 'NoDeadlock' }])
  expect(states[2]?.ends).toStrictEqual([{ kind: 'deadlock', name: 'NoDeadlock' }])
  expect(states[0]?.ends).toStrictEqual(undefined)
  expect(states[0]?.breaks).toStrictEqual([])
  expect(states[1]?.breaks).toStrictEqual([])
  expect(result.paths).toBe(undefined)
})

test('names a broken state property and its lasso on the graph', async () => {
  const result = await outcome('latch/property', '../Latch.tla', '../Latch.cfg')
  expect(result.exit).toBe(1)
  expect(result.stop).toBe(undefined)
  expect(result.rules).toStrictEqual([])
  expect(result.states).toStrictEqual({ distinct: 2, initial: 1, complete: false, cut: false })
  expect(result.paths).toBe(undefined)
  const x = (id: string | undefined) => (id === undefined ? undefined : result.graph.states.get(id)?.vars.x)
  const [property] = result.properties
  expect(property?.initialOnly).toBe(true)
  expect(property?.outcome).toBe('broken')
  expect({
    start: x(property?.bug?.start),
    loop: property?.bug?.loop,
    stutters: property?.bug?.stutters,
    path: property?.bug?.path.map((step) => ({ action: step.action, to: x(step.state) }))
  }).toStrictEqual({ start: 0, loop: 1, stutters: true, path: [{ action: 'Next', to: 1 }] })
  expect(result.graph.steps.map((step) => ({ from: x(step.from), to: x(step.to), action: step.action }))).toStrictEqual(
    [
      { from: 0, to: 1, action: 'Next' },
      { from: 1, to: 1, action: 'Next' }
    ]
  )
})

test('reruns a temporal property violation and keeps the loop from the trace', async () => {
  const result = await outcome('latch/temporal', '../Latch.tla', '../Latch.cfg')
  expect(result.exit).toBe(1)
  expect(result.rules).toStrictEqual([])
  expect(result.states).toStrictEqual({ distinct: 2, initial: 1, complete: true, cut: false })
  const x = (id: string | undefined) => (id === undefined ? undefined : result.graph.states.get(id)?.vars.x)
  const [property] = result.properties
  expect(property?.initialOnly).toBe(false)
  expect(property?.outcome).toBe('broken')
  expect({
    start: x(property?.bug?.start),
    loop: property?.bug?.loop,
    stutters: property?.bug?.stutters,
    path: property?.bug?.path.map((step) => ({ action: step.action, to: x(step.state) }))
  }).toStrictEqual({
    start: 0,
    loop: 1,
    stutters: false,
    path: [
      { action: 'Next', to: 1 },
      { action: 'Next', to: 1 }
    ]
  })
  expect(result.drawing).toBe(undefined)
})

test('cuts a bounded rerun and falls back to paths for a huge state space', async () => {
  const result = await outcome('multi', 'Counter.tla', 'Counter.cfg')
  expect(result.exit).toBe(1)
  expect(verdicts(result.rules)).toStrictEqual([
    { rule: { kind: 'invariant', name: 'Safe' }, outcome: 'broken' },
    { rule: { kind: 'invariant', name: 'Second' }, outcome: 'not checked' }
  ])
  expect(result.states).toStrictEqual({ distinct: 150_000, initial: 1, complete: false, cut: true })
  expect(result.drawing).toBe(undefined)
  expect(result.properties).toStrictEqual([])
  const states = [...result.graph.states.values()]
  expect(states.map((state) => state.vars.x)).toStrictEqual([0, 1, 2])
  expect(states[2]?.breaks).toStrictEqual([{ kind: 'invariant', name: 'Safe' }])
  const [bug] = result.paths ?? []
  expect(bug?.rule).toStrictEqual({ kind: 'invariant', name: 'Safe' })
  expect(
    bug?.path.map((step) => ({ action: step.action, to: result.graph.states.get(step.state)?.vars.x }))
  ).toStrictEqual([
    { action: 'Next', to: 1 },
    { action: 'Next', to: 2 }
  ])
})

test('reports the SANY errors when the spec cannot be read', async () => {
  const error = await rejection(outcome('sany-failure', 'Spec.tla', 'Spec.cfg'))
  expect(error.message).toMatch(/^SANY could not read .*Spec\.tla \(exit 1\):/)
  expect(error.message).toMatch(/\*\*\* Errors: 1 error\(s\) detected\./)
  expect(error.message).toMatch(/\.\.\. 6 more lines/)
})

test('reports the TLC error output when TLC fails to check the spec', async () => {
  const error = await rejection(outcome('tlc-error', 'Spec.tla', 'Spec.cfg'))
  expect(error.message).toMatch(/^TLC could not check .*Spec\.tla \(exit 1\):/)
  expect(error.message).toMatch(/Error: Invariant Safe is violated by the initial state\./)
})

test('refuses a failing TLC run that names no rule that broke', async () => {
  const error = await rejection(outcome('tlc-unnamed', 'Spec.tla', 'Spec.cfg'))
  expect(error.message).toMatch(/^TLC exited 11 on .*Spec\.tla, but its output names no rule that broke:/)
  expect(error.message).toMatch(/3 states generated, 3 distinct states found/)
  expect(error.message).toMatch(/Warning: Please run the Java VM/)
})

test('reports the chart run when it leaves no graph dump', async () => {
  const error = await rejection(outcome('chart-missing', 'Counter.tla', 'Counter.cfg'))
  expect(error.message).toMatch(/^TLC could not check .*Counter\.tla \(exit 0\):/)
  expect(error.message).toMatch(/Model checking completed\. No error has been found\./)
})

test('matches a property that TLC reports as a broken initial invariant', async () => {
  const result = await outcome('latch/property-initial', '../Latch.tla', '../Latch.cfg')
  expect(result.exit).toBe(1)
  expect(result.rules).toStrictEqual([])
  expect(result.states).toStrictEqual({ distinct: 2, initial: 1, complete: false, cut: false })
  const [property] = result.properties
  expect(property?.outcome).toBe('broken')
  expect(property?.initialOnly).toBe(true)
  const start = property?.bug?.start
  expect(start === undefined ? undefined : result.graph.states.get(start)?.vars.x).toBe(0)
  expect(property?.bug?.path).toStrictEqual([])
  expect(property?.bug?.loop).toBe(undefined)
  expect(property?.bug?.stutters).toBe(false)
})

test('splits a temporal violation into one run per property', async () => {
  const result = await outcome('temporal-group', 'Multi.tla', 'Multi.cfg')
  expect(result.exit).toBe(1)
  expect(verdicts(result.rules)).toStrictEqual([{ rule: { kind: 'invariant', name: 'Safe' }, outcome: 'holds' }])
  expect(result.states).toStrictEqual({ distinct: 3, initial: 1, complete: true, cut: false })
  expect(result.properties.map(({ rule, outcome, initialOnly }) => ({ rule, outcome, initialOnly }))).toStrictEqual([
    { rule: { kind: 'property', name: 'First' }, outcome: 'broken', initialOnly: false },
    { rule: { kind: 'property', name: 'Second' }, outcome: 'broken', initialOnly: false }
  ])
  const x = (id: string | undefined) => (id === undefined ? undefined : result.graph.states.get(id)?.vars.x)
  expect(result.properties.map((property) => property.bug?.path.map((step) => x(step.state)))).toStrictEqual([
    [1],
    [1, 2]
  ])
})

test('keeps every TLA+ value kind readable in a graph state', async () => {
  const result = await outcome('values', 'Values.tla', 'Values.cfg')
  expect(result.exit).toBe(1)
  expect(result.spec.variables).toStrictEqual(['x', 'ok', 'color', 'seen', 'tags', 'rec', 'tup', 'pairs', 'range'])
  expect(verdicts(result.rules)).toStrictEqual([{ rule: { kind: 'invariant', name: 'Types' }, outcome: 'broken' }])
  const [first, second] = [...result.graph.states.values()]
  expect(first?.vars).toStrictEqual({
    x: 0,
    ok: true,
    color: 'red',
    seen: { kind: 'set', members: [1, 2] },
    tags: { kind: 'set', members: ['a', 'b'] },
    rec: { kind: 'function', printedAs: 'record', keys: ['a', 'b'], values: [1, { kind: 'set', members: [2] }] },
    tup: { kind: 'function', printedAs: 'tuple', keys: [1, 2], values: [1, 'x'] },
    pairs: { kind: 'function', printedAs: 'pairs', keys: ['a', 'b'], values: [1, 2] },
    range: { kind: 'interval', lo: 1, hi: 3 }
  })
  expect(first?.start).toBe(true)
  expect(first?.breaks).toStrictEqual([])
  expect(second?.vars.ok).toBe(false)
  expect(second?.vars.seen).toStrictEqual({ kind: 'set', members: [1, 2, thirdSeen] })
  expect(second?.vars.range).toStrictEqual({ kind: 'interval', lo: 0, hi: 3 })
  expect(second?.breaks).toStrictEqual([{ kind: 'invariant', name: 'Types' }])
  expect(second?.ends).toStrictEqual([{ kind: 'invariant', name: 'Types' }])
  expect(result.graph.states.size).toBe(2)
  expect(result.paths).toBe(undefined)
  expect(result.graph.steps.map((step) => step.action)).toStrictEqual(['Next'])
})

test('says how to install TLC when mise is not on the path', async () => {
  const folder = path.join(fixtures, 'outcomes', 'counter-pass')
  vi.stubEnv('TLA2TOOLS', '')
  vi.stubEnv('PATH', path.join(fixtures, 'no-such-bin'))
  const error = await rejection(check(path.join(folder, 'Counter.tla'), path.join(folder, 'Counter.cfg')))
  expect(error.message).toMatch(/^Cannot find TLC: mise install failed:/)
  expect(error.message).toMatch(/Or set TLA2TOOLS to the path of tla2tools\.jar/)
})

test('reports the spawn error when the java command is missing', async () => {
  const folder = path.join(fixtures, 'outcomes', 'counter-pass')
  vi.stubEnv('JAVA', 'statechart-missing-java')
  vi.stubEnv('TLA2TOOLS', path.join(fixtures, 'unused.jar'))
  const error = await rejection(check(path.join(folder, 'Counter.tla'), path.join(folder, 'Counter.cfg')))
  expect(error.message).toMatch(/^SANY could not read .*Counter\.tla \(exit null\):/)
  expect(error.message).toMatch(/statechart-missing-java/)
})

test('streams bounded tail and SANY error lines without retaining unbounded output', async () => {
  const folder = path.join(fixtures, 'outcomes', 'counter-pass')
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'statechart-tail-'))
  const fakeJava = path.join(tmp, 'fake-java.sh')
  try {
    writeFileSync(
      fakeJava,
      '#!/bin/sh\n' +
        'echo ""\n' +
        'echo "  first line"\n' +
        'echo ""\n' +
        'i=1\n' +
        'while [ "$i" -le 45 ]; do\n' +
        '  echo "line $i"\n' +
        '  i=$((i + 1))\n' +
        'done\n' +
        'echo ""\n' +
        'exit 2\n',
      'utf8'
    )
    const executableMode = 0o755
    chmodSync(fakeJava, executableMode)
    vi.stubEnv('JAVA', fakeJava)
    vi.stubEnv('TLA2TOOLS', path.join(fixtures, 'unused.jar'))
    const error = await rejection(check(path.join(folder, 'Counter.tla'), path.join(folder, 'Counter.cfg')))
    expect(error.message).toContain('line 45')
    expect(error.message).not.toContain('line 1\n')
    expect(error.message).toMatch(/SANY could not read/)

    writeFileSync(
      fakeJava,
      '#!/bin/sh\n' +
        'echo "preamble"\n' +
        'echo "*** Errors:"\n' +
        'echo ""\n' +
        'i=1\n' +
        'while [ "$i" -le 45 ]; do\n' +
        '  echo "err $i"\n' +
        '  i=$((i + 1))\n' +
        'done\n' +
        'echo ""\n' +
        'echo "err 46"\n' +
        'exit 2\n',
      'utf8'
    )
    const sanyError = await rejection(check(path.join(folder, 'Counter.tla'), path.join(folder, 'Counter.cfg')))
    expect(sanyError.message).toContain('err 1')
    expect(sanyError.message).toMatch(/\.\.\. \d+ more lines/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
