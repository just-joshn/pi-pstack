import type * as childProcess from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, test, vi } from 'vitest'

import { check } from '../../src/skills/statechart/scripts/run.ts'

const fixtures = fileURLToPath(new URL('../../tests/fixtures/statechart-check/', import.meta.url))

// Counter.tla walks x through 0, 1, and 2 before the broken invariant.
const counterStates = 3

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof childProcess>()
  return {
    ...actual,
    spawn: (command: string, args: string[], options: childProcess.SpawnOptions) => {
      if (command !== 'fixture-java') throw new Error(`the fixture expects fixture-java, not ${command}`)
      return actual.spawn(process.execPath, [path.join(fixtures, 'fake-java.mjs'), ...args], options)
    }
  }
})

// The transcripts and DOT were recorded from TLC 1.7.4 for Counter.tla and Counter.cfg.
test('checks a counter and marks the broken invariant on its graph', async () => {
  vi.stubEnv('JAVA', 'fixture-java')
  vi.stubEnv('TLA2TOOLS', path.join(fixtures, 'unused.jar'))
  const result = await check(path.join(fixtures, 'Counter.tla'), path.join(fixtures, 'Counter.cfg'))
  expect(result.exit).toBe(1)
  expect(result.rules.map(({ rule, outcome }) => ({ rule, outcome }))).toStrictEqual([
    { rule: { kind: 'invariant', name: 'Safe' }, outcome: 'broken' }
  ])
  expect(result.states.initial).toBe(1)
  expect(result.states.distinct).toBe(counterStates)
  const states = [...result.graph.states.values()]
  expect(states.map((state) => state.vars.x)).toStrictEqual([0, 1, 2])
  expect(states[0]?.start).toBe(true)
  expect(states[2]?.breaks).toStrictEqual([{ kind: 'invariant', name: 'Safe' }])
  expect(
    result.graph.steps.map((step) => ({
      from: result.graph.states.get(step.from)?.vars.x,
      to: result.graph.states.get(step.to)?.vars.x,
      action: step.action
    }))
  ).toStrictEqual([
    { from: 0, to: 1, action: 'Next' },
    { from: 1, to: 2, action: 'Next' }
  ])
  expect(result.paths).toBe(undefined)
})
