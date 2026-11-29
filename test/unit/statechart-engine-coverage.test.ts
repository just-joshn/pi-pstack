import { expect, test } from 'vitest'

import { report } from '../../src/skills/statechart/scripts/backends/report.ts'
import {
  type Bug,
  CHART_STATES,
  type Chart,
  type ChartState,
  type Graph,
  type Property,
  RERUN_STATES,
  type Rule,
  type Spec,
  type State,
  type Step,
  type Story,
  type Trace,
  type Vars,
  type Verdict,
  type View
} from '../../src/skills/statechart/scripts/ir.ts'
import { ask, labelGraph } from '../../src/skills/statechart/scripts/passes/label.ts'
import { loopCheck } from '../../src/skills/statechart/scripts/passes/loop-check.ts'
import { pathGraph } from '../../src/skills/statechart/scripts/passes/paths.ts'
import { bugs, drawOrder, walk } from '../../src/skills/statechart/scripts/passes/reach.ts'
import { drawRegions } from '../../src/skills/statechart/scripts/passes/regions.ts'
import { project } from '../../src/skills/statechart/scripts/pipeline.ts'

const OVER_BUDGET = 5

const LIVE: Rule = { kind: 'property', name: 'Live' }
const SAFE: Rule = { kind: 'invariant', name: 'Safe' }
const DEADLOCK: Rule = { kind: 'deadlock', name: 'NoDeadlock' }

type StateOver = {
  start?: boolean
  breaks?: Rule[]
  past?: true
  excluded?: boolean
  ends?: Rule[]
}

const graphState = (vars: Vars, over: StateOver = {}): State => {
  const base = { vars, start: over.start ?? false, breaks: over.breaks ?? [] }
  if (over.past) return { ...base, past: true, excluded: over.excluded ?? false, ends: over.ends ?? [] }
  return base
}

const graphOf = (entries: [string, State][], steps: Step[] = []): Graph => ({
  states: new Map(entries),
  steps
})

const move = (from: string, to: string, action = 'Next'): Step => ({ from, to, action })

const specOf = (over: Partial<Spec> = {}): Spec & { folder: string } => ({
  module: 'M',
  variables: [],
  invariants: [],
  properties: [],
  deadlock: false,
  written: [],
  folder: '/specs',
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

const storyOf = (bug: Bug): Story => Array.from({ length: bug.path.length + 1 }, () => ({ state: { '': ['x'] } }))

const findings = (found: Bug[]): Map<Bug, Story> => new Map(found.map((b) => [b, storyOf(b)]))

const verdict = (rule: Rule, outcome: Verdict['outcome'], messages: Verdict['messages'] = undefined): Verdict => ({
  rule,
  outcome,
  messages
})

const propertyOf = (rule: Rule, over: Partial<Property> = {}): Property => ({
  rule,
  outcome: 'holds',
  messages: undefined,
  bug: undefined,
  initialOnly: false,
  ...over
})

type ReportInput = Parameters<typeof report>[0]

const render = (
  over: Partial<ReportInput>,
  found: Bug[] = [],
  chart: Chart | undefined = undefined,
  stories: Map<Bug, Story> = findings(found)
) =>
  report(
    {
      spec: specOf(),
      graph: graphOf([]),
      paths: undefined,
      rules: [],
      properties: [],
      stop: undefined,
      drawing: undefined,
      states: { distinct: 0, initial: 1, complete: true, cut: false },
      ...over
    },
    found,
    chart,
    stories
  )

test('a chart-budget run counts the states it drew and the ones it skipped', () => {
  const graph = graphOf(
    [
      ['0', graphState({ x: 0 }, { start: true })],
      ['1', graphState({ x: 1 })]
    ],
    [move('0', '1')]
  )
  const bug: Bug = { rule: SAFE, start: '0', path: [{ action: 'Next', state: '1', step: move('0', '1') }] }
  const chart = chartOf({ regions: [{ name: '', states: [chartState(['x0'])], steps: [], arrows: [] }] })
  const distinct = CHART_STATES + OVER_BUDGET
  const text = render(
    {
      graph,
      paths: [bug],
      states: { distinct, initial: 1, complete: true, cut: false }
    },
    [bug],
    chart
  )
  expect(text).toContain(`more than the chart budget of ${CHART_STATES}`)
  expect(text).toContain('the chart draws only the bug paths: 1 states and 0 arrows')
  expect(text).toContain(`TLC reached ${distinct.toLocaleString('en-US')} states, more than`)
})

test('a budget run without a chart says that it wrote no diagram', () => {
  const bug: Bug = { rule: SAFE, start: '0', path: [] }
  const text = render(
    { paths: [bug], states: { distinct: OVER_BUDGET, initial: 1, complete: false, cut: true } },
    [bug],
    undefined,
    new Map([[bug, [{ state: { '': ['x0'] } }]]])
  )
  expect(text).toContain(`more states than the chart budget of ${CHART_STATES}, so the command wrote no chart.mmd.`)
})

test('a stopped drawing run explains why the chart is partial, and names the deadlock it marks', () => {
  const graph = graphOf(
    [
      ['0', graphState({ x: 0 }, { start: true })],
      ['1', graphState({ x: 1 })]
    ],
    [move('0', '1')]
  )
  const text = render({
    graph,
    drawing: { status: 3 },
    rules: [verdict(DEADLOCK, 'broken', ['m'])]
  })
  expect(text).toContain('TLC stopped the drawing run with exit 3')
  expect(text).toContain('The chart marks only the deadlock that TLC reports, because the drawing run stopped')
})

test('a deadlock under a constraint explains why the chart marks only one state', () => {
  const graph = graphOf([['0', graphState({ x: 0 }, { start: true })]])
  const spec = specOf({ written: [{ key: 'CONSTRAINT', line: 1, tokens: ['Safe'] }] })
  const text = render({ graph, spec, rules: [verdict(DEADLOCK, 'broken', ['m'])] })
  expect(text).toContain('Under a CONSTRAINT or an ACTION_CONSTRAINT, a state with no step in the chart')
})

test('a run that explores nothing says whether the constraints or Init left it empty', () => {
  const outside = graphOf([['0', graphState({ x: 0 }, { past: true, ends: [] })]])
  expect(render({ graph: outside })).toContain('Every initial state is outside the constraints')
  expect(render({ graph: outside, states: { distinct: 0, initial: 0, complete: true, cut: false } })).toContain(
    'TLC found no state that satisfies Init, so no state can break a rule.'
  )
})

test('states the constraints hide are counted once each, with the singular wording', () => {
  const graph = graphOf([
    ['0', graphState({ x: 0 }, { start: true })],
    ['1', graphState({ x: 1 }, { past: true })],
    ['2', graphState({ x: 2 }, { excluded: true })]
  ])
  const chart = chartOf()
  const one = render({ graph }, [], chart)
  expect(one).toContain("1 state outside the constraints ends a rule's path, and the chart includes it.")
  const two = render(
    {
      graph: graphOf([
        ['0', graphState({ x: 0 }, { start: true })],
        ['1', graphState({ x: 1 }, { past: true })],
        ['2', graphState({ x: 2 }, { past: true })]
      ])
    },
    [],
    chart
  )
  expect(two).toContain("2 states outside the constraints each end a rule's path, and the chart includes them.")
  const excluded = render(
    {
      graph: graphOf([
        ['0', graphState({ x: 0 }, { start: true })],
        ['1', graphState({ x: 1 }, { past: true, excluded: true, ends: [] })]
      ])
    },
    [],
    chart
  )
  expect(excluded).toContain("1 step that the constraints exclude ends a rule's path, and the chart includes it.")
})

test('the summary repeats what the chart hid, and the sections that made it approximate', () => {
  const chart = chartOf({
    inside: 2,
    quiet: 3,
    lie: 'The regions chart cannot show both regions together.',
    notes: ['A note from the view.']
  })
  const spec = specOf({
    written: [
      { key: 'VIEW', line: 1, tokens: ['View'] },
      { key: 'SYMMETRY', line: 2, tokens: ['Sym'] }
    ]
  })
  const text = render({ spec }, [], chart)
  expect(text).toContain('The chart does not draw 2 steps that stay in one chart state.')
  expect(text).toContain('The view hides 3 steps, so the chart does not draw them.')
  expect(text).toContain(
    'The regions chart cannot show both regions together. So the chart draws parent states in place of regions.'
  )
  expect(text).toContain('A note from the view.')
  expect(text).toContain('With VIEW and SYMMETRY, TLC keeps one representative for each group')
})

test('rules that were not checked report the rerun bound, in singular and plural', () => {
  const found: Bug[] = [{ rule: SAFE, start: '0', path: [] }]
  const one = render(
    {
      states: { distinct: 1, initial: 1, complete: false, cut: true },
      rules: [verdict(SAFE, 'broken', ['m']), verdict(LIVE, 'not checked')]
    },
    found,
    undefined,
    new Map(found.map((bug): [Bug, Story] => [bug, [{ state: { '': ['x0'] } }]]))
  )
  expect(one).toContain('## Rules not checked\nLive')
  expect(one).toContain(`stops at ${RERUN_STATES.toLocaleString('en-US')} distinct states`)
  expect(one).toContain('before it checked this rule in every state.')
  const two = render({
    rules: [
      verdict(SAFE, 'broken', ['m']),
      verdict(LIVE, 'not checked'),
      verdict({ kind: 'invariant', name: 'Other' }, 'not checked')
    ],
    states: { distinct: 1, initial: 1, complete: false, cut: true }
  })
  expect(two).toContain('before it checked these rules in every state.')
})

test('a broken rule the chart could not draw points at its own TLC output', () => {
  const text = render({ rules: [verdict(SAFE, 'broken', ['m'])] })
  expect(text).toContain('## Safe breaks\nTLC found a counterexample. It is in tlc-Safe.out.')
})

test('TLC stopping is reported with and without rules left unchecked', () => {
  const plain = render({ stop: { status: 1, message: 'boom' } })
  expect(plain).toContain('## TLC stopped\nTLC stopped with exit 1:\n```\nboom\n```')
  const pending = render({
    stop: { status: 2, message: 'boom' },
    rules: [verdict(SAFE, 'not checked'), verdict(LIVE, 'not checked')]
  })
  expect(pending).toContain('TLC stopped with exit 2 before it checked these rules:')
})

test('a property TLC only checked at the start says how to check every state', () => {
  const text = render({
    properties: [propertyOf(LIVE, { initialOnly: true })]
  })
  expect(text).toContain(
    'TLC checked Live only in the initial states, because it has no [], <>, or ~>. List it as an INVARIANT to check every state.'
  )
})

test('a lasso names one state it stays in, or every state it loops through', () => {
  const graph = graphOf(
    [
      ['0', graphState({ x: 0 }, { start: true })],
      ['1', graphState({ x: 1 })]
    ],
    [move('0', '1', 'Inc')]
  )
  const stutter: Bug = { rule: LIVE, start: '1', path: [], loop: 0, stutters: true }
  expect(
    render(
      { graph },
      [stutter],
      undefined,
      new Map([[stutter, [{ state: { '': ['x1'] } }, { state: { '': ['x1'] } }]]])
    )
  ).toContain('The run stops in "x1" forever.')
  const stay: Bug = { rule: LIVE, start: '1', path: [], loop: 0 }
  expect(render({ graph }, [stay], undefined, new Map([[stay, [{ state: { '': ['x1'] } }]]]))).toContain(
    'The run stays in "x1" forever.'
  )
})

test('a trace without states, or with a state it cannot place, is refused', () => {
  const paths = pathGraph(['x'])
  expect(() => paths.bug(LIVE, [])).toThrow("TLC's trace for Live has no states.")
  const lasso = (trace: Trace) => paths.lasso(trace)
  expect(lasso({ seq: [], loop: undefined })).toBeUndefined()
  expect(() => lasso({ seq: [{ action: '', vars: undefined }], loop: 0 })).toThrow(
    "TLC's trace has a state with no values."
  )
})

test('a trace reuses the state and step it has already seen', () => {
  const paths = pathGraph(['x'])
  const first = paths.lasso({
    seq: [
      { action: '', vars: { x: 0 } },
      { action: 'Next', vars: { x: 1 } }
    ],
    loop: 1
  })
  expect(first?.loop).toBe(1)
  expect(first?.stutters).toBe(true)
  const second = paths.lasso({
    seq: [
      { action: '', vars: { x: 0 } },
      { action: 'Next', vars: { x: 1 } }
    ],
    loop: 0
  })
  expect(second?.path[0]?.step).toBe(first?.path[0]?.step)
  expect(paths.graph.states.size).toBe(2)
  expect(paths.graph.steps.length).toBe(1)
  expect([...paths.graph.states.values()][0]?.start).toBe(true)
  expect(paths.lasso({ seq: [{ action: '', vars: { x: 1 } }], loop: 0 })?.start).toBe('1')
})

test('a bug adds its rule to the state it ends on, without repeating it', () => {
  const paths = pathGraph(['x'])
  paths.bug(SAFE, [
    { action: '', vars: { x: 0 } },
    { action: 'Next', vars: { x: 1 } }
  ])
  paths.bug(SAFE, [{ action: '', vars: { x: 0 } }])
  const breaks = [...paths.graph.states.values()].map((s) => s.breaks.length)
  expect(breaks).toEqual([1, 1])
})

const loopGraph = () =>
  graphOf(
    [
      ['0', graphState({ x: 0 }, { start: true })],
      ['1', graphState({ x: 1 })]
    ],
    [move('0', '1', 'Inc'), move('1', '0', 'Dec')]
  )

const loopBug = (graph: Graph): Bug => {
  const [first, second] = graph.steps
  if (!first || !second) throw new Error('the fixture lost its steps')
  return {
    rule: LIVE,
    start: '0',
    path: [
      { action: first.action, state: first.to, step: first },
      { action: second.action, state: second.to, step: second }
    ],
    loop: 1
  }
}

function loopScenario(graph = loopGraph(), found: Bug[] = [loopBug(graph)]) {
  const view: View = { state: (vars: Vars) => [`x${vars.x}`] }
  const walked = walk(graph)
  const { order, rank } = drawOrder(walked)
  const labels = labelGraph(graph, walked, ask(graph, walked, view), rank, found)
  const chart = drawRegions(walked, labels, order, found, view)
  return { chart, labels, walked, found }
}

test('a chart that follows the loop it draws passes the loop check', () => {
  const { chart, labels, walked, found } = loopScenario()
  expect(chart.loops).toEqual(['Live'])
  expect(() => loopCheck(chart, labels, walked, found)).not.toThrow()
  const [region] = chart.regions
  expect(region?.arrows.length).toBe(2)
})

test('a chart that draws a step out of the loop is refused with the label that should stop it', () => {
  const { chart, labels, walked, found } = loopScenario()
  const [region] = chart.regions
  if (!region) throw new Error('the fixture lost its region')
  const key = labels.keys[0]?.[1]
  if (!key) throw new Error('the fixture lost its key')
  const rogue: Chart = {
    ...chart,
    regions: [
      {
        ...region,
        arrows: [
          ...region.arrows,
          { from: key, to: '["missing"]', label: 'Inc', condition: { kind: 'and', otherKeys: [] } }
        ]
      }
    ]
  }
  expect(() => loopCheck(rogue, labels, walked, found)).toThrow(
    'The chart draws the step Inc out of x1, but the Live loop cannot take it there. Show in a label what stops it.'
  )
  const named = { ...labels, names: ['Counter'] }
  expect(() => loopCheck(rogue, named, walked, found)).toThrow('out of Counter x1')
  const guarded: Chart = {
    ...chart,
    regions: [
      {
        ...region,
        arrows: [
          ...region.arrows,
          {
            from: key,
            to: '["missing"]',
            label: 'Inc',
            condition: { kind: 'tuples', otherTuples: new Set() }
          }
        ]
      }
    ]
  }
  expect(() => loopCheck(guarded, labels, walked, found)).not.toThrow()
})

test('a path that stops at an invariant violation does not run loop checks', () => {
  const path: Bug = { rule: SAFE, start: '0', path: [] }
  const { chart, labels, walked, found } = loopScenario(loopGraph(), [path])
  expect(chart.loops).toStrictEqual([])
  expect(() => loopCheck(chart, labels, walked, found)).not.toThrow()
})

test('a loop state can have an outgoing arrow if the graph really takes that step', () => {
  const graph = graphOf(
    [
      ['0', graphState({ x: 0 }, { start: true })],
      ['1', graphState({ x: 1 })],
      ['2', graphState({ x: 2 })]
    ],
    [move('0', '1', 'Inc'), move('1', '0', 'Dec'), move('1', '2', 'Stop')]
  )
  const { chart, labels, walked, found } = loopScenario(graph)
  expect(chart.regions[0]?.arrows.some((arrow) => arrow.label === 'Stop')).toBe(true)
  expect(() => loopCheck(chart, labels, walked, found)).not.toThrow()
})

const twoRegionGraph = () =>
  graphOf(
    [
      ['0', graphState({ a: 0, b: 0 }, { start: true })],
      ['1', graphState({ a: 1, b: 0 })],
      ['2', graphState({ a: 1, b: 1 })],
      ['3', graphState({ a: 2, b: 0 })],
      ['4', graphState({ a: 0, b: 1 })]
    ],
    [
      move('0', '1', 'Inc'),
      move('1', '2', 'Flip'),
      move('2', '3', 'Both'),
      move('3', '0', 'Reset'),
      move('0', '4', 'Reset')
    ]
  )

const twoRegionView: View = {
  state: (vars: Vars) => ({ left: [`a${vars.a}`], right: [`b${vars.b}`] }),
  title: 'Two regions'
}

test('a chart of two regions labels a move that needs the other region', () => {
  const graph = twoRegionGraph()
  const walked = walk(graph)
  const found = bugs(graph, walked)
  const { chart } = project(graph, walked, twoRegionView, found)
  const [left, right] = chart.regions
  expect(chart.title).toBe('Two regions')
  expect(left?.name).toBe('left')
  expect(right?.name).toBe('right')
  const inc = left?.arrows.find((arrow) => arrow.label === 'Inc')
  expect(inc?.to).toBe('["a1"]')
  expect(inc?.when).toBe('when b0')
  const both = left?.arrows.find((arrow) => arrow.label === 'Both')
  expect(both?.when).toBe('when b1')
  const flip = right?.arrows.find((arrow) => arrow.label === 'Flip')
  expect(flip?.when).toBe('when a1')
  expect(chart.notes).toContain('The step Both changes left and right at the same time.')
  expect(chart.notes).toContain('The step Reset changes only one of left and right at a time.')
})

test('a chart of two regions counts the step that stays inside one chart state', () => {
  const graph = graphOf(
    [
      ['0', graphState({ a: 0, b: 0 }, { start: true })],
      ['1', graphState({ a: 0, b: 1 })]
    ],
    [move('0', '1', 'Flip')]
  )
  const walked = walk(graph)
  const view: View = { state: () => ({ left: ['a0'], right: ['b'] }) }
  const { chart } = project(graph, walked, view, [])
  expect(chart.inside).toBe(1)
  expect(chart.regions[0]?.steps).toEqual([])
})

test('a view that makes one path both a state and a parent state is refused', () => {
  const graph = graphOf([
    ['0', graphState({ x: 0 }, { start: true })],
    ['1', graphState({ x: 1 })]
  ])
  const walked = walk(graph)
  const view: View = {
    state: (vars: Vars) => (vars.x === 0 ? { left: ['a', 'b'] } : { left: ['a'] })
  }
  expect(() => project(graph, walked, view, [])).toThrow(
    "The view's state() returned a both as a state and as a parent state in left. Give that state a child name of its own."
  )
})

test('a chart hides the combination where the only member that breaks a rule disagrees', () => {
  const graph = graphOf(
    [
      ['0', graphState({ a: 0, y: 1 }, { start: true, breaks: [SAFE] })],
      ['1', graphState({ a: 0, y: 2 })],
      ['2', graphState({ a: 1, y: 1 })]
    ],
    [move('0', '2', 'Next'), move('1', '2', 'Next')]
  )
  const walked = walk(graph)
  const view: View = { state: (vars: Vars) => [`a${vars.a}`] }
  const found = bugs(graph, walked)
  expect(found.map((bug) => bug.rule.name)).toEqual(['Safe'])
  const { chart } = project(graph, walked, view, found)
  const [region] = chart.regions
  const broken = region?.states.find((state) => state.path[0] === 'a0')
  expect(broken?.breaks).toEqual([{ rule: SAFE, always: false }])
  expect(broken?.works).toBe(false)
  expect(chart.paths).toEqual(['Safe'])
})

test('a repeated tuple from states the view does not tell apart is counted once', () => {
  const graph = graphOf(
    [
      ['0', graphState({ a: 0, b: 0, y: 1 }, { start: true })],
      ['1', graphState({ a: 0, b: 0, y: 2 })],
      ['2', graphState({ a: 1, b: 0, y: 1 })]
    ],
    [move('0', '2', 'Next'), move('1', '2', 'Next')]
  )
  const walked = walk(graph)
  const view: View = { state: (vars: Vars) => ({ left: [`a${vars.a}`], right: [`b${vars.b}`] }) }
  const { chart } = project(graph, walked, view, [])
  const [A] = chart.regions
  expect(A?.states.map((state) => state.path)).toEqual([['a0'], ['a1']])
  expect(A?.arrows.length).toBe(1)
})

test('a step label that ends with a condition drops the extra one', () => {
  const graph = twoRegionGraph()
  const walked = walk(graph)
  const view: View = {
    state: (vars: Vars) => ({ left: [`a${vars.a}`], right: [`b${vars.b}`] }),
    step: (action: string) => (action === 'Both' ? 'Both [forced]' : action)
  }
  const { chart } = project(graph, walked, view, [])
  const bothArrow = chart.regions[0]?.arrows.find((arrow) => arrow.label === 'Both [forced]')
  expect(bothArrow?.when).toBe('when b1')
  const both = chart.regions[0]?.steps.find((step) => step.label === 'Both [forced]')
  expect(both?.when).toBeUndefined()
  const inc = chart.regions[0]?.steps.find((step) => step.label === 'Inc')
  expect(inc?.when).toBe('when b0')
})

test('a lasso bug names the path it takes and the loop it repeats', () => {
  const graph = loopGraph()
  const walked = walk(graph)
  const view: View = { state: (vars: Vars) => [`x${vars.x}`] }
  const [first, second] = graph.steps
  if (!first || !second) throw new Error('the fixture lost its steps')
  const lasso: Bug = {
    rule: LIVE,
    start: '0',
    path: [
      { action: first.action, state: first.to, step: first },
      { action: second.action, state: second.to, step: second }
    ],
    loop: 0
  }
  const { chart } = project(graph, walked, view, [lasso])
  expect(chart.paths).toEqual([])
  expect(chart.loops).toEqual(['Live'])
})

const threeRegionGraph = (taken: [string, string][]) => {
  const states: [string, State][] = []
  const steps: Step[] = []
  const source = (b: string, c: string) => `0${b}${c}`
  for (const b of ['0', '1']) {
    for (const c of ['0', '1']) {
      states.push([source(b, c), graphState({ a: 0, b: Number(b), c: Number(c) }, { start: b === '0' && c === '0' })])
    }
  }
  for (const [b, c] of taken) {
    const target = `1${b}${c}`
    states.push([target, graphState({ a: 1, b: Number(b), c: Number(c) })])
    steps.push(move(source(b, c), target, 'Go'))
  }
  for (const b of ['0', '1']) {
    for (const c of ['0', '1']) {
      if (taken.some(([tb, tc]) => tb === b && tc === c)) continue
      const target = `2${b}${c}`
      states.push([target, graphState({ a: 2, b: Number(b), c: Number(c) })])
      steps.push(move(source(b, c), target, 'Other'))
    }
  }
  return graphOf(states, steps)
}

const threeRegionView: View = {
  state: (vars: Vars) => ({ left: [`a${vars.a}`], right: [`b${vars.b}`], third: [`c${vars.c}`] })
}

test('an arrow whose states a conjunction cannot name is drawn as a union of values', () => {
  const graph = threeRegionGraph([
    ['0', '0'],
    ['0', '1'],
    ['1', '0']
  ])
  const { chart } = project(graph, walk(graph), threeRegionView, [])
  const go = chart.regions[0]?.arrows.find((arrow) => arrow.label === 'Go')
  expect(go?.condition.kind).toBe('or')
  expect(go?.when).toBe('when right is b0 or third is c0')
})

test('an arrow that a conjunction and a union cannot name keeps its exact states', () => {
  const graph = threeRegionGraph([
    ['0', '0'],
    ['1', '1']
  ])
  const walked = walk(graph)
  const found: Bug[] = []
  const { order, rank } = drawOrder(walked)
  const labels = labelGraph(graph, walked, ask(graph, walked, threeRegionView), rank, found)
  const chart = drawRegions(walked, labels, order, found, threeRegionView)
  const go = chart.regions[0]?.arrows.find((arrow) => arrow.label === 'Go')
  expect(go?.condition.kind).toBe('tuples')
  expect(go?.when).toBeUndefined()
  const projected = project(graph, walked, threeRegionView, found)
  expect(projected.chart.lie).toContain(
    'depends on the other regions in a way that one "and" or "or" condition cannot say'
  )
  expect(projected.chart.regions.length).toBe(1)
  expect(projected.chart.regions[0]?.name).toBe('')
})
