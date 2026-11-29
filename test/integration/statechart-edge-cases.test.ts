import { describe, expect, test } from 'vitest'

import type { Chart, ChartState, ChartStep, Region, Rule, Spec, Value } from '../../src/skills/statechart/scripts/ir.ts'
import {
  count,
  defaultState,
  holds,
  key,
  list,
  nth,
  pastState,
  regionOf,
  show,
  sortBy,
  stateKey,
  stateRules,
  stateText,
  tupleKey,
  unkey,
  valuesOf
} from '../../src/skills/statechart/scripts/ir.ts'
import { lift, liftToParents } from '../../src/skills/statechart/scripts/passes/lift.ts'

const SAFE: Rule = { kind: 'invariant', name: 'Safe' }

const negativeInt = -4
const three = 3
const four = 4
const sortWidth = 5
const seven = 7
const nine = 9

const specOf = (over: Partial<Spec> = {}): Spec => ({
  module: 'M',
  variables: [],
  invariants: [],
  properties: [],
  deadlock: false,
  written: [],
  ...over
})

const chartState = (path: string[], over: Partial<ChartState> = {}): ChartState => ({
  path,
  start: false,
  members: [],
  works: true,
  lead: false,
  repeats: false,
  breaks: [],
  group: undefined,
  ...over
})

const chartStep = (from: string[], to: string[], label: string, when?: string): ChartStep => ({
  from,
  to,
  label,
  when
})

const region = (name: string, states: ChartState[], steps: ChartStep[] = []): Region => ({
  name,
  states,
  steps,
  arrows: []
})

const chartOf = (over: Partial<Chart> = {}): Chart => ({
  title: undefined,
  regions: [],
  notes: [],
  inside: 0,
  quiet: 0,
  colors: {},
  paths: [],
  loops: [],
  ...over
})

const model = (name: string): Value => ({ kind: 'model', name })
const setOf = (members: Value[]): Value => ({ kind: 'set', members })

describe('the values a chart writes', () => {
  test('writes every TLA+ value the way TLC prints it', () => {
    expect(show(true)).toBe('TRUE')
    expect(show(false)).toBe('FALSE')
    expect(show(negativeInt)).toBe('-4')
    expect(show('a"b\\c')).toBe('"a\\"b\\\\c"')
    expect(show(model('idle'))).toBe('idle')
    expect(show({ kind: 'interval', lo: 1, hi: three })).toBe('1..3')
    expect(show(setOf([true, setOf([])]))).toBe('{TRUE, {}}')
    expect(show({ kind: 'function', printedAs: 'tuple', keys: [1, 2], values: [1, 'x'] })).toBe('<<1, "x">>')
    expect(show({ kind: 'function', printedAs: 'record', keys: ['a', 'b'], values: [1, true] })).toBe(
      '[a |-> 1, b |-> TRUE]'
    )
    expect(show({ kind: 'function', printedAs: 'pairs', keys: [1, 2], values: ['x', 'y'] })).toBe(
      '(1 :> "x" @@ 2 :> "y")'
    )
  })

  test('names a value the same way whatever order its members arrive in', () => {
    expect(key(setOf([three, 1, 2]))).toBe('{1..3}')
    expect(key(setOf([model('b'), model('a'), model('a')]))).toBe('{a,b}')
    expect(key(setOf([1, 2, three, seven, nine, 10]))).toBe('{1..3,7,9..10}')
    expect(key({ kind: 'interval', lo: 5, hi: 2 })).toBe('{}')
    expect(key({ kind: 'function', printedAs: 'record', keys: [2, 1], values: ['b', 'a'] })).toBe('<<"a","b">>')
    expect(stateKey([1, 'a', model('m')])).toBe('1,"a",m')
  })

  test('names a state and lists names the way the report reads them', () => {
    expect(list([])).toBe('')
    expect(list(['a'])).toBe('a')
    expect(list(['a', 'b'])).toBe('a and b')
    expect(list(['a', 'b', 'c'], 'or')).toBe('a, b or c')
    expect(defaultState({})).toBe('')
    expect(defaultState({ x: 1 })).toBe('1')
    expect(defaultState({ x: 1, y: setOf([]) })).toBe('x=1 y={}')
    expect(stateText({ x: 1, y: model('m') })).toBe('x = 1 /\\ y = m')
  })

  test('sorts on several keys without losing the ties it already had', () => {
    const sorted = sortBy(count(sortWidth), [Int32Array.from([2, 0, 1, 2, 0]), Int32Array.from([nine, 1, 1, 0, three])])
    expect([...sorted]).toStrictEqual([1, four, 2, three, 0])
  })

  test('refuses a value or a region it cannot find again', () => {
    expect(() => nth([], 0)).toThrow(/The chart lost track of item 0 of 0\./)
    expect(() => valuesOf({ x: 1 }, ['y'])).toThrow(/The state x = 1 has no variable y\./)
    expect(() => unkey('{"a":1}')).toThrow(/The chart cannot read the key \{"a":1\}\./)
    expect(() => regionOf({}, 'r')).toThrow(/The chart lost track of the region r\./)
  })
})

describe('the rules a spec asks TLC to check', () => {
  test('names the deadlock rule CHECK_DEADLOCK only when the spec already uses NoDeadlock', () => {
    expect(stateRules(specOf({ deadlock: true }))).toStrictEqual([{ kind: 'deadlock', name: 'NoDeadlock' }])
    expect(stateRules(specOf({ deadlock: true, invariants: ['NoDeadlock'] }))).toStrictEqual([
      { kind: 'invariant', name: 'NoDeadlock' },
      { kind: 'deadlock', name: 'CHECK_DEADLOCK' }
    ])
    expect(stateRules(specOf({ deadlock: true, properties: ['NoDeadlock'] }))).toStrictEqual([
      { kind: 'deadlock', name: 'CHECK_DEADLOCK' }
    ])
    expect(stateRules(specOf({ invariants: ['A'] }))).toStrictEqual([{ kind: 'invariant', name: 'A' }])
  })

  test('holds a move only when every other region matches an and, and when one matches an or', () => {
    const other = (...names: string[]) => names.map((name) => new Set([name]))
    expect(holds({ kind: 'and', otherKeys: other('a', 'b') }, ['a', 'b'])).toBe(true)
    expect(holds({ kind: 'and', otherKeys: other('a', 'b') }, ['a', 'c'])).toBe(false)
    expect(holds({ kind: 'or', otherKeys: other('a', 'b') }, ['c', 'b'])).toBe(true)
    expect(holds({ kind: 'or', otherKeys: other('a', 'b') }, ['c', 'c'])).toBe(false)
    expect(holds({ kind: 'or', otherKeys: [] }, [])).toBe(false)
    expect(holds({ kind: 'tuples', otherTuples: new Set([tupleKey(['a', 'b'])]) }, ['a', 'b'])).toBe(true)
    expect(holds({ kind: 'tuples', otherTuples: new Set() }, ['a', 'b'])).toBe(false)
  })

  test('keeps one copy of each rule that marks a state outside the constraints', () => {
    expect(pastState({ x: 1 }, true, [SAFE, SAFE], false)).toStrictEqual({
      vars: { x: 1 },
      start: true,
      breaks: [SAFE],
      ends: [],
      past: true,
      excluded: false
    })
  })
})

describe('lifting arrows to the parent state', () => {
  const parents = [chartState(['A']), chartState(['B'])]
  const children = [chartState(['A', 'x']), chartState(['A', 'y']), chartState(['B'])]

  test('lifts an arrow to the parent only when every child leaves the same way', () => {
    expect(
      liftToParents(children, [chartStep(['A', 'x'], ['B'], 'Go'), chartStep(['A', 'y'], ['B'], 'Go')])
    ).toStrictEqual([chartStep(['A'], ['B'], 'Go')])
    expect(liftToParents(children, [chartStep(['A', 'x'], ['B'], 'Go')])).toStrictEqual([
      chartStep(['A', 'x'], ['B'], 'Go')
    ])
    expect(
      liftToParents(children, [chartStep(['A', 'x'], ['B'], 'Go'), chartStep(['A', 'y'], ['B'], 'Stop')])
    ).toStrictEqual([chartStep(['A', 'x'], ['B'], 'Go'), chartStep(['A', 'y'], ['B'], 'Stop')])
  })

  test('keeps a step that stays inside the parent, and lifts the deepest parent first', () => {
    expect(
      liftToParents(children, [
        chartStep(['A', 'x'], ['A', 'y'], 'In'),
        chartStep(['A', 'x'], ['B'], 'Go'),
        chartStep(['A', 'y'], ['B'], 'Go')
      ])
    ).toStrictEqual([chartStep(['A', 'x'], ['A', 'y'], 'In'), chartStep(['A'], ['B'], 'Go')])
    expect(
      liftToParents(
        [chartState(['A', 'B', 'x']), chartState(['A', 'B', 'y']), chartState(['C'])],
        [chartStep(['A', 'B', 'x'], ['C'], 'Go'), chartStep(['A', 'B', 'y'], ['C'], 'Go')]
      )
    ).toStrictEqual([chartStep(['A'], ['C'], 'Go')])
  })

  test('keeps arrows apart when their guard differs', () => {
    expect(
      liftToParents(children, [chartStep(['A', 'x'], ['B'], 'Go', 'n=1'), chartStep(['A', 'y'], ['B'], 'Go', 'n=2')])
    ).toStrictEqual([chartStep(['A', 'x'], ['B'], 'Go', 'n=1'), chartStep(['A', 'y'], ['B'], 'Go', 'n=2')])
  })

  test('draws one arrow for two labels between the same states', () => {
    const steps = [chartStep(['A'], ['B'], 'Go'), chartStep(['A'], ['B'], 'Stop')]
    const lifted = lift(chartOf({ regions: [region('R', parents, steps)] }))
    expect(lifted.regions[0]?.steps).toStrictEqual([chartStep(['A'], ['B'], 'Go or Stop')])
    const guarded = lift(
      chartOf({
        regions: [region('R', parents, [chartStep(['A'], ['B'], 'Go', 'n=1'), chartStep(['A'], ['B'], 'Stop', 'n=2')])]
      })
    )
    expect(guarded.regions[0]?.steps).toStrictEqual([
      chartStep(['A'], ['B'], 'Go', 'n=1'),
      chartStep(['A'], ['B'], 'Stop', 'n=2')
    ])
  })
})
