import { describe, expect, test } from 'vitest'
import type { Event, Goal, Script } from '../../../src/skills/statechart/scripts/lean/ir.ts'
import { attribute } from '../../../src/skills/statechart/scripts/lean/passes/attribute.ts'
import { n3 } from './lean-helpers.ts'

const goal = (id: number): Goal => ({
  id,
  tag: undefined,
  hyps: [],
  target: `G${id}`,
  final: 'assigned',
  closedBy: 'proof'
})

const ev = (step: number, fields: Partial<Omit<Event, 'step'>>): Event => ({
  step,
  before: [],
  after: [],
  assigned: [],
  declared: [],
  reach: [],
  children: [],
  ...fields
})

const scriptOf = (goalCount: number, events: Event[], rootGoals = [0]): Script => ({
  bodyText: 'by ...',
  roots: rootGoals.map((id) => ({ goal: id, where: 'body' as const })),
  goals: Array.from({ length: goalCount }, (_, id) => goal(id)),
  hyps: [],
  steps: [],
  events
})

const opensOf = (script: Script) => [...attribute(script).closes].map(([id, close]) => [id, close.opens])

describe('attribute without reach information', () => {
  test('a single closed goal takes every declared subgoal', () => {
    const script = scriptOf(2, [
      ev(0, { before: [0], after: [1], assigned: [0], declared: [1] }),
      ev(1, { before: [1], assigned: [1] })
    ])
    expect(opensOf(script)).toStrictEqual([
      [0, [1]],
      [1, []]
    ])
  })

  test('several closed goals open nothing by reach, so the first one takes the leftovers quietly', () => {
    const script = scriptOf(n3, [ev(0, { before: [0, 1], after: [2], assigned: [0, 1], declared: [2] })], [0, 1])
    const tree = attribute(script)
    expect([...tree.closes].map(([id, close]) => [id, close.opens])).toStrictEqual([
      [0, [2]],
      [1, []]
    ])
    expect(tree.notes).toStrictEqual([])
  })
})

describe('attribute fallbacks', () => {
  test('leftover subgoals go to the first closed goal and the step says so when reach is known', () => {
    const script = scriptOf(
      n3 + 1,
      [ev(0, { before: [0, 1], after: [2, n3], assigned: [0, 1], declared: [2, n3], reach: [[0, [2]]] })],
      [0, 1]
    )
    const tree = attribute(script)
    expect([...tree.closes].map(([id, close]) => [id, close.opens])).toStrictEqual([
      [0, [2, n3]],
      [1, []]
    ])
    expect(tree.notes).toStrictEqual(['Step 0 attached 1 subgoal(s) via fallback to goal 0.'])
  })

  test('closed goals are ordered by where they entered the step, with unknown ones last', () => {
    const script = scriptOf(n3, [ev(0, { before: [1, 0, 1], assigned: [0, 1, 2] })], [0, 1, 2])
    expect([...attribute(script).closes.keys()]).toStrictEqual([1, 0, 2])
  })

  test('a try that a parent rolled back leaves no close for the goal it handed back', () => {
    const child = ev(1, { before: [1], assigned: [1] })
    const script = scriptOf(2, [
      ev(0, { before: [0], after: [1], assigned: [0], declared: [1], reach: [[0, [1]]], children: [child] })
    ])
    const tree = attribute(script)
    expect([...tree.closes.keys()]).toStrictEqual([0])
    expect(tree.closes.get(0)?.opens).toStrictEqual([1])
  })
})
