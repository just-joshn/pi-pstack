import { inspect } from 'node:util'

import { describe, expect, test } from 'vitest'

import { checkView } from '../../src/skills/statechart/scripts/frontends/view.ts'
import type { CheckResult, Graph, Rule, Spec, State, Step, Vars } from '../../src/skills/statechart/scripts/ir.ts'
import { compile } from '../../src/skills/statechart/scripts/pipeline.ts'

const SAFE: Rule = { kind: 'invariant', name: 'Safe' }
const DEADLOCK: Rule = { kind: 'deadlock', name: 'NoDeadlock' }

const twoRegions = {
  state: (vars: { x: number; y: number }) =>
    Object.fromEntries([
      ['X', `x${vars.x}`],
      ['Y', `y${vars.y}`]
    ])
}

const invalidStep = 3

const specOf = (over: Partial<Spec> = {}): Spec => ({
  module: 'M',
  variables: [],
  invariants: [],
  properties: [],
  deadlock: false,
  written: [],
  ...over
})

const graphState = (vars: Vars, start = false): State => ({ vars, start, breaks: [] })

const graphOf = (entries: [string, State][], steps: Step[] = []): Graph => ({
  states: new Map(entries),
  steps
})

const move = (from: string, to: string, action = 'Inc'): Step => ({ from, to, action })

const checked = (graph: Graph, over: Partial<CheckResult> = {}): CheckResult => ({
  spec: { ...specOf({ deadlock: true }), folder: '/specs' },
  graph,
  paths: undefined,
  rules: [{ rule: DEADLOCK, outcome: 'holds', messages: undefined }],
  properties: [],
  exit: 0,
  stop: undefined,
  drawing: undefined,
  states: { distinct: graph.states.size, initial: 1, complete: true, cut: false },
  messages: [],
  ...over
})

const sync = () =>
  graphOf(
    [
      ['0', graphState({ x: 0, y: 0 }, true)],
      ['1', graphState({ x: 1, y: 1 })]
    ],
    [move('0', '1', 'Sync')]
  )

const specWith = (variables: string[]) => ({ ...specOf({ deadlock: true, variables }), folder: '/specs' })

describe('projecting a view onto a chart', () => {
  test('names a step that changes two regions at once and draws the regions side by side', () => {
    const { report: text, files } = compile(
      checked(sync(), { spec: specWith(['x', 'y']) }),
      checkView(twoRegions, inspect)
    )
    expect(text).toMatch(/^The step Sync changes X and Y at the same time\.$/m)
    const chart = [...(files.get('chart.mmd') ?? [])].join('')
    expect(chart).toMatch(/direction LR/)
    expect(chart).toMatch(/state "At the same time" as all \{/)
    expect(chart).toMatch(/state "X" as r0 \{/)
    expect(chart).toMatch(/s0 --> s1: Sync/)
    expect(chart).toMatch(/s2 --> s3: Sync/)
  })

  test('says a step changes one region at a time when both regions move on their own', () => {
    const graph = graphOf(
      [
        ['0', graphState({ x: 0, y: 0 }, true)],
        ['1', graphState({ x: 1, y: 1 })],
        ['2', graphState({ x: 1, y: 0 })],
        ['3', graphState({ x: 0, y: 1 })]
      ],
      [move('0', '2', 'Move'), move('2', '1', 'Move'), move('1', '3', 'Move'), move('3', '0', 'Move')]
    )
    const { report: text } = compile(checked(graph, { spec: specWith(['x', 'y']) }), checkView(twoRegions, inspect))
    expect(text).toMatch(/The step Move changes only one of X and Y at a time\./)
  })
})

describe('projecting a view that cannot show a move', () => {
  test('draws parent states in place of regions when the regions cannot show a move', () => {
    const graph = graphOf(
      [
        ['0', graphState({ x: 0, y: 0 }, true)],
        ['1', graphState({ x: 1, y: 0 })],
        ['2', graphState({ x: 1, y: 1 })]
      ],
      [move('0', '1', 'Both'), move('1', '2', 'Both'), move('0', '2', 'Both')]
    )
    const { report: text, files } = compile(
      checked(graph, { spec: specWith(['x', 'y']) }),
      checkView(twoRegions, inspect)
    )
    expect(text).toMatch(/which the regions chart cannot show\. So the chart draws parent states in place of regions\./)
    expect([...(files.get('chart.mmd') ?? [])].join('')).toMatch(/state "X x0" as s0 \{/)
  })

  test('counts a step the view returns null for as hidden', () => {
    const graph = graphOf(
      [
        ['0', graphState({ x: 0 }, true)],
        ['1', graphState({ x: 1 })]
      ],
      [move('0', '1')]
    )
    const { report: text, files } = compile(
      checked(graph, { spec: specWith(['x']) }),
      checkView(
        {
          state: (vars: { x: number }) => [`x${vars.x}`],
          step: () => null
        },
        inspect
      )
    )
    expect(text).toMatch(/The view hides 1 steps, so the chart does not draw them\./)
    expect([...(files.get('chart.mmd') ?? [])].join('')).not.toMatch(/s0 --> s1/)
  })
})

describe('refusing a view whose labels would leave the chart unreadable', () => {
  test('refuses a view whose labels would leave the chart unreadable', () => {
    const graph = graphOf(
      [
        ['0', graphState({ x: 0 }, true)],
        ['1', graphState({ x: 1 })],
        ['2', graphState({ x: 2 })]
      ],
      [move('0', '1'), move('1', '2')]
    )
    graph.states.get('2')?.breaks.push(SAFE)
    const projection = (view: { readonly [name: string]: unknown }) =>
      compile(checked(graph, { spec: specWith(['x']) }), checkView(view, inspect))
    const shapes = [0, [], '', 'undefined', '[object Object]', ['NaN']]
    for (const shape of shapes)
      expect(() => projection({ state: () => shape })).toThrow(
        /The view's state\(\) returned .+ for the state x = 0\. Return a string, an array of strings, or an object of those\./
      )
    expect(() =>
      projection({ state: (vars: { x: number }) => (vars.x ? ['x'] : Object.fromEntries([['X', ['x']]])) })
    ).toThrow(
      /The view's state\(\) returned the regions X for one state and {2}for the state x = 1\. Return the same regions for every state\./
    )
    expect(() => projection({ state: () => ['x'], step: () => invalidStep })).toThrow(
      /The view's step\(\) returned 3 for the step Inc\./
    )
    expect(() =>
      projection({
        state: (vars: { x: number }) => [`x${vars.x}`],
        step: (action: string) => (action === 'Inc' ? null : action)
      })
    ).toThrow(
      /The view's step\(\) returned null for the step Inc that changes x\. It is on the path to the Safe bug, so label it\./
    )
  })
})
