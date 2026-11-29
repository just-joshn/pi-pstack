import { describe, expect, test } from 'vitest'

import type { Graph, Rule, State, Step, Vars } from '../../src/skills/statechart/scripts/ir.ts'
import { pastState } from '../../src/skills/statechart/scripts/ir.ts'
import { addPast, deadEnds, lasso, mark } from '../../src/skills/statechart/scripts/passes/annotate.ts'

const SAFE: Rule = { kind: 'invariant', name: 'Safe' }
const DEADLOCK: Rule = { kind: 'deadlock', name: 'NoDeadlock' }

const unlistedTraceValue = 9

const graphState = (vars: Vars, start = false): State => ({ vars, start, breaks: [] })

const graphOf = (entries: [string, State][], steps: Step[] = []): Graph => ({
  states: new Map(entries),
  steps
})

const move = (from: string, to: string, action = 'Inc'): Step => ({ from, to, action })

describe('marking rules on the graph', () => {
  test('marks the state the dump lists and remembers one it leaves out', () => {
    const graph = graphOf(
      [
        ['0', graphState({ x: 0 }, true)],
        ['1', graphState({ x: 1 })]
      ],
      [move('0', '1')]
    )
    const past = mark(
      graph,
      [
        { values: [1], broken: ['Safe'] },
        { values: [unlistedTraceValue], broken: ['Safe'] }
      ],
      ['x'],
      [SAFE]
    )
    expect(graph.states.get('1')?.breaks).toStrictEqual([SAFE])
    expect([...past.entries()]).toStrictEqual([[String(unlistedTraceValue), new Set([SAFE])]])
    expect(() => mark(graph, [{ values: [1], broken: ['Nope'] }], ['x'], [SAFE])).toThrow(
      /The chart lost track of "Nope"\./
    )
  })
})

describe('marking the states no step leaves', () => {
  test('marks only the states that no step leaves, and never one outside the constraints', () => {
    const graph = graphOf(
      [
        ['0', graphState({ x: 0 }, true)],
        ['1', graphState({ x: 1 })],
        ['2', graphState({ x: 2 })]
      ],
      [move('0', '1')]
    )
    graph.states.set('3', pastState({ x: 3 }, false, [], false))
    graph.steps.push(move('1', '3'))
    deadEnds(graph, DEADLOCK)
    expect([...graph.states].map(([id, state]) => [id, state.breaks])).toStrictEqual([
      ['0', []],
      ['1', []],
      ['2', [DEADLOCK]],
      ['3', []]
    ])
  })
})

describe('marking a state outside the constraints', () => {
  test('adds a state outside the constraints when the trace takes a step TLC does not draw', () => {
    const graph = graphOf(
      [
        ['0', graphState({ x: 0 }, true)],
        ['1', graphState({ x: 1 })],
        ['2', graphState({ x: 2 })]
      ],
      [move('0', '1'), move('1', '2')]
    )
    addPast(
      graph,
      [
        { action: '', vars: { x: 0 } },
        { action: 'Jump', vars: { x: 2 } }
      ],
      ['x'],
      SAFE,
      new Map(),
      true
    )
    const added = graph.states.get('past 2 Jump 0')
    expect(added?.past).toBe(true)
    expect(added?.excluded).toBe(true)
    expect(added?.breaks).toStrictEqual([SAFE])
    expect(added?.ends).toStrictEqual([SAFE])
    expect(graph.steps.at(-1)).toStrictEqual({ from: '0', to: 'past 2 Jump 0', action: 'Jump' })
  })
})

describe('marking the state a trace reaches', () => {
  test('marks the drawn state when the trace takes a step the chart already has', () => {
    const graph = graphOf(
      [
        ['0', graphState({ x: 0 }, true)],
        ['1', graphState({ x: 1 })]
      ],
      [move('0', '1')]
    )
    addPast(
      graph,
      [
        { action: '', vars: { x: 0 } },
        { action: 'Inc', vars: { x: 1 } }
      ],
      ['x'],
      SAFE,
      new Map(),
      true
    )
    expect(graph.states.get('1')?.breaks).toStrictEqual([SAFE])
    expect(graph.states.get('1')?.ends).toStrictEqual([SAFE])
    expect(graph.states.size).toBe(2)
    expect(graph.steps.length).toBe(1)
  })
})

describe('marking a state the dump leaves out', () => {
  test('adds a state the dump does not list and calls it initial when the trace has one state', () => {
    const graph = graphOf([['0', graphState({ x: 0 }, true)]])
    addPast(graph, [{ action: '', vars: { x: 7 } }], ['x'], SAFE, new Map(), false)
    const added = graph.states.get('past 1')
    expect(added?.start).toBe(true)
    expect(added?.excluded).toBe(false)
    expect(added?.breaks).toStrictEqual([SAFE])
    expect(graph.steps.length).toBe(0)
  })
})

describe('marking a temporal counterexample', () => {
  test('walks a temporal counterexample into arrows and gives up when the chart has none', () => {
    const graph = graphOf(
      [
        ['0', graphState({ x: 0 }, true)],
        ['1', graphState({ x: 1 })]
      ],
      [move('0', '1', 'Up'), move('1', '0', 'Down')]
    )
    const found = lasso(
      graph,
      {
        seq: [
          { action: '', vars: { x: 0 } },
          { action: 'Up', vars: { x: 1 } },
          { action: 'Down', vars: { x: 0 } }
        ],
        loop: 0
      },
      ['x']
    )
    expect(found?.start).toBe('0')
    expect(found?.loop).toBe(0)
    expect(found?.stutters).toBe(false)
    expect(found?.path.map((step) => [step.action, step.state])).toStrictEqual([
      ['Up', '1'],
      ['Down', '0']
    ])
    const stuttering = lasso(
      graph,
      {
        seq: [
          { action: '', vars: { x: 0 } },
          { action: 'Up', vars: { x: 1 } }
        ],
        loop: 1
      },
      ['x']
    )
    expect(stuttering?.stutters).toBe(true)
    expect(
      lasso(
        graph,
        {
          seq: [
            { action: '', vars: { x: 0 } },
            { action: 'Hover', vars: { x: 1 } }
          ],
          loop: undefined
        },
        ['x']
      )
    ).toBe(undefined)
    expect(lasso(graph, { seq: [], loop: undefined }, ['x'])).toBe(undefined)
  })
})
