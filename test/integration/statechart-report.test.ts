import { describe, expect, test } from 'vitest'

import { mermaid } from '../../src/skills/statechart/scripts/backends/mermaid.ts'
import { report } from '../../src/skills/statechart/scripts/backends/report.ts'
import type {
  Bug,
  Chart,
  ChartState,
  ChartStep,
  CheckResult,
  Graph,
  Lasso,
  Region,
  Rule,
  Spec,
  State,
  Step,
  Story,
  Vars
} from '../../src/skills/statechart/scripts/ir.ts'

const SAFE: Rule = { kind: 'invariant', name: 'Safe' }
const LIVE: Rule = { kind: 'property', name: 'Live' }
const DEADLOCK: Rule = { kind: 'deadlock', name: 'NoDeadlock' }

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

const graph = graphOf(
  [
    ['0', graphState({ x: 0 }, true)],
    ['1', graphState({ x: 1 })]
  ],
  [move('0', '1')]
)
const bug: Bug = { rule: LIVE, start: '0', path: [{ action: 'Inc', state: '1', step: move('0', '1') }], loop: 1 }
const story: Story = [{ state: { '': ['x0'] } }, { step: 'Inc', state: { '': ['x1'] } }]
const lassoOf = (found: Bug): Lasso => ({
  start: found.start,
  path: found.path,
  loop: found.loop,
  stutters: found.stutters ?? false
})
const rendering = (broken: Bug) =>
  report(
    checked(graph, {
      rules: [],
      properties: [{ rule: LIVE, outcome: 'broken', messages: ['m'], bug: lassoOf(broken), initialOnly: false }]
    }),
    [broken],
    undefined,
    new Map([[broken, story]])
  )

const arrow = (label: string) => {
  const lines = mermaid(
    chartOf({ regions: [region('M', [chartState(['a']), chartState(['b'])], [chartStep(['a'], ['b'], label)])] })
  )
  return lines
    .split('\n')
    .find((line) => line.includes('-->'))
    ?.trim()
}

describe("the report's wording for a counterexample", () => {
  test('says a run that loops stays in the state, and a stuttering run stops in it', () => {
    expect(rendering(bug)).toMatch(
      /## Live breaks\nTLC's counterexample is in tlc-Live\.out\. It has 1 step:\n0\. x0\n1\. Inc: x1\nThe run stays in "x1" forever\./
    )
    expect(rendering({ ...bug, stutters: true })).toMatch(/The run stops in "x1" forever\./)
  })
})

describe('naming the states a counterexample loops through', () => {
  test('names each state the loop passes through', () => {
    const looping: Bug = {
      ...bug,
      loop: 0,
      path: [
        { action: 'Inc', state: '1', step: move('0', '1') },
        { action: 'Dec', state: '0', step: move('1', '0', 'Dec') }
      ]
    }
    const twoStates: Story = [
      { state: { '': ['x0'] } },
      { step: 'Inc', state: { '': ['x1'] } },
      { step: 'Dec', state: { '': ['x0'] } }
    ]
    const text = report(
      checked(graph, {
        rules: [],
        properties: [{ rule: LIVE, outcome: 'broken', messages: ['m'], bug: lassoOf(looping), initialOnly: false }]
      }),
      [looping],
      undefined,
      new Map([[looping, twoStates]])
    )
    expect(text).toMatch(
      /It has 2 steps:\n0\. x0\n1\. Inc: x1\n2\. Dec: x0\nThe run loops through "x0" and "x1" forever\./
    )
  })
})

describe('drawing a chart as Mermaid', () => {
  test('codes only the characters that would change how Mermaid reads a label', () => {
    for (const [label, drawn] of [
      ['plain', 's0 --> s1: plain'],
      ['a: b', 's0 --> s1: a: b'],
      ['a::b', 's0 --> s1: a#58;:b'],
      ['back\\nslash', 's0 --> s1: back#92;nslash'],
      ['50% off', 's0 --> s1: 50% off'],
      ['[[x', 's0 --> s1: #91;[x'],
      ['C4Container', 's0 --> s1: C#52;Container'],
      ['direction LR', 's0 --> s1: direction#32;LR'],
      ['_lead', 's0 --> s1: #95;lead'],
      ['trail_', 's0 --> s1: trail#95;'],
      ['a\nb', 's0 --> s1: a b'],
      ['an emoji 😀', 's0 --> s1: an emoji #128512;'],
      ['a\u0001b', 's0 --> s1: a#1;b']
    ] as const)
      expect(arrow(label), label).toBe(drawn)
  })
})

describe('drawing nested parents and regions as Mermaid', () => {
  test('draws nested parents, regions side by side, and a legend for the marks it used', () => {
    const chart = chartOf({
      title: 'Light <b>',
      regions: [
        region(
          'Time',
          [chartState(['a', 'x']), chartState(['a', 'y'], { start: true })],
          [chartStep(['a', 'x'], ['a', 'y'], 'Tick')]
        ),
        region('Mode', [chartState(['b'], { start: true, group: 'g' })])
      ],
      colors: { g: 'teal' },
      paths: ['Safe']
    })
    expect(mermaid(chart)).toBe(`---
title: "Light ﬂ°°60¶ßb>"
---
stateDiagram-v2
  direction LR
  state "Legend" as legend {
    lg0: g
  }
  class lg0 teal
  state "At the same time" as all {
    state "Time" as r0 {
      state "a" as s0 {
        s1: x
        s2: y
        [*] --> s2
      }
      [*] --> s0
      s1 --> s2: Tick
    }
    --
    state "Mode" as r1 {
      s3: b
      [*] --> s3
    }
  }
  class s3 teal`)
  })
})

describe('using a legend only for the marks the chart drew', () => {
  test('uses a legend only for the marks the chart actually drew', () => {
    const chart = chartOf({
      regions: [
        region('M', [
          chartState(['a'], { lead: true, repeats: true, breaks: [{ rule: LIVE, always: false }] }),
          chartState(['b'], { works: false, breaks: [{ rule: SAFE, always: true }] })
        ])
      ],
      paths: ['Safe'],
      loops: ['Live']
    })
    expect(mermaid(chart)).toBe(`stateDiagram-v2
  state "Legend" as legend {
    lg0: Breaks Safe
    lg1: Path to the Safe bug
    lg2: Repeats forever, so Live breaks
  }
  class lg0 breaks
  class lg1 bugPath
  class lg2 repeats
  s0: a
  s1: b
  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834
  class s0 bugPath
  class s0 repeats
  class s1 breaks`)
  })
})
