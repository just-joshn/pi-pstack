import { inspect } from 'node:util'
import { parseDot } from '../../../src/skills/statechart/scripts/frontends/dot.ts'
import { readMessages } from '../../../src/skills/statechart/scripts/frontends/messages.ts'
import { checkView } from '../../../src/skills/statechart/scripts/frontends/view.ts'
import type { CheckResult, Property, Rule, Verdict } from '../../../src/skills/statechart/scripts/ir.ts'
import { pathGraph } from '../../../src/skills/statechart/scripts/passes/paths.ts'
import { compile } from '../../../src/skills/statechart/scripts/pipeline.ts'
import { describe, expect, test } from 'vitest'

const DEADLOCK: Rule = { kind: 'deadlock', name: 'deadlock' }

const lightDot = (steps: [string, string, string][]) =>
  [
    String.raw`1 [label="/\\ light = \"red\"",style = filled]`,
    String.raw`2 [label="/\\ light = \"green\""]`,
    String.raw`3 [label="/\\ light = \"yellow\""]`,
    ...steps.map(([from, to, action]) => `${from} -> ${to} [label="${action}"];`)
  ].join('\n')

const result = (dot: string, rules: Verdict[], exit: CheckResult['exit'], properties: Property[] = []): CheckResult => {
  const graph = parseDot(dot)
  return {
    spec: {
      module: 'Light',
      variables: ['light'],
      invariants: [],
      properties: properties.map((p) => p.rule.name),
      deadlock: true,
      written: [],
      folder: '/specs'
    },
    graph,
    paths: undefined,
    rules,
    properties,
    exit,
    stop: undefined,
    drawing: undefined,
    states: { distinct: graph.states.size, initial: 1, complete: true, cut: false },
    messages: []
  }
}

const text = (files: Map<string, Iterable<string | Uint8Array>>, name: string) => {
  const parts = files.get(name)
  if (parts === undefined) throw new Error(`expected ${name} in ${[...files.keys()].join(', ')}`)
  return [...parts].join('')
}

describe('compile', () => {
  test('draws a cycle where every rule holds and exits 0', () => {
    const dot = lightDot([
      ['1', '2', 'Go'],
      ['2', '3', 'Slow'],
      ['3', '1', 'Stop']
    ])
    const { report, files, exit } = compile(
      result(dot, [{ rule: DEADLOCK, outcome: 'holds', messages: undefined }], 0),
      checkView({}, inspect)
    )
    expect(exit).toBe(0)
    expect([...files.keys()]).toStrictEqual(['chart.mmd', 'report.md', 'tlc.out'])
    expect(text(files, 'report.md')).toBe(report)
    expect(report).toMatch(/^# Light\n/)
    expect(report).toMatch(/TLC reached 3 states and 3 steps\./)
    expect(report).toMatch(/## Rules that hold\ndeadlock/)
    expect(text(files, 'chart.mmd')).toBe(
      [
        'stateDiagram-v2',
        '  s0: "red"',
        '  s1: "green"',
        '  s2: "yellow"',
        '  [*] --> s0',
        '  s0 --> s1: Go',
        '  s1 --> s2: Slow',
        '  s2 --> s0: Stop'
      ].join('\n')
    )
  })
})

describe('compile: regions and paths', () => {
  test('reports the shortest path to a deadlock through the view and exits 1', () => {
    const dot = lightDot([
      ['1', '2', 'Go'],
      ['2', '3', 'Slow']
    ])
    const messages = [...readMessages('@!@!@STARTMSG 2114:1 @!@!@\nDeadlock reached.\n@!@!@ENDMSG 2114 @!@!@')]
    const checked = result(dot, [{ rule: DEADLOCK, outcome: 'broken', messages }], 1)
    checked.graph.states.get('3')?.breaks.push(DEADLOCK)
    checked.messages = messages
    const view = checkView({ state: (vars: { light: string }) => vars.light.toUpperCase(), title: 'Traffic' }, inspect)
    const { report, files, exit } = compile(checked, view)
    expect(exit).toBe(1)
    expect(report).toMatch(
      /## deadlock breaks\nThe shortest path has 2 steps:\n0\. RED\n1\. Go: GREEN\n2\. Slow: YELLOW/
    )
    const chart = text(files, 'chart.mmd')
    expect(chart).toMatch(/^---\ntitle: "Traffic"\n---\nstateDiagram-v2\n/)
    expect(chart).toMatch(/class s2 breaks/)
    expect(text(files, 'tlc.out')).toBe('Error: Deadlock reached.\n')
  })

  test('draws both regions and labels moves that depend on the other region', () => {
    const dot = [
      String.raw`1 [label="/\\ x = 0\n/\\ y = 0",style = filled]`,
      String.raw`2 [label="/\\ x = 1\n/\\ y = 0"]`,
      String.raw`3 [label="/\\ x = 1\n/\\ y = 1"]`,
      String.raw`4 [label="/\\ x = 0\n/\\ y = 1"]`,
      '1 -> 2 [label="FlipX"];',
      '2 -> 3 [label="FlipY"];',
      '3 -> 4 [label="FlipX"];',
      '4 -> 1 [label="FlipY"];'
    ].join('\n')
    const checked = result(dot, [{ rule: DEADLOCK, outcome: 'holds', messages: undefined }], 0)
    checked.spec = { ...checked.spec, module: 'XY', variables: ['x', 'y'] }
    const view = checkView(
      {
        state: ({ x, y }: { x: number; y: number }) =>
          Object.fromEntries([
            ['X', `x${x}`],
            ['Y', `y${y}`]
          ])
      },
      inspect
    )
    const { files, report } = compile(checked, view)
    const chart = text(files, 'chart.mmd')
    expect(chart).toMatch(/state "X" as r0/)
    expect(chart).toMatch(/state "Y" as r1/)
    expect(chart).toMatch(/FlipX \[when y0\]/)
    expect(chart).toMatch(/FlipY \[when x1\]/)
    expect(report).toMatch(/TLC reached 4 states and 4 steps\. The chart draws 4 states and 4 arrows\./)
  })
})

describe('compile: a temporal counterexample', () => {
  test('draws just the temporal counterexample after the model exceeds the chart budget', () => {
    const paths = pathGraph(['light'])
    const bug = paths.lasso({
      seq: [
        { action: '', vars: { light: 'red' } },
        { action: 'Go', vars: { light: 'green' } },
        { action: 'Slow', vars: { light: 'yellow' } },
        { action: 'Stop', vars: { light: 'red' } }
      ],
      loop: 0
    })
    expect(bug).toBeTruthy()
    const properties: Property[] = [
      {
        rule: { kind: 'property', name: 'Live' },
        outcome: 'broken',
        messages: [
          ...readMessages('@!@!@STARTMSG 2116:1 @!@!@\nTemporal properties were violated.\n@!@!@ENDMSG 2116 @!@!@')
        ],
        bug,
        initialOnly: false
      }
    ]
    const checked: CheckResult = {
      ...result('', [], 1, properties),
      graph: paths.graph,
      paths: [],
      states: { distinct: 1200, initial: 1, complete: true, cut: false }
    }
    const view = checkView({ state: (vars: { light: string }) => vars.light.toUpperCase() }, inspect)
    const { files, exit, report } = compile(checked, view)
    expect(exit).toBe(1)
    expect(report).toMatch(/TLC reached 1,200 states, more than the chart budget of 500/)
    expect(report).toMatch(/0\. RED\n1\. Go: GREEN\n2\. Slow: YELLOW\n3\. Stop: RED/)
    expect(report).toMatch(/The run loops through "RED", "GREEN" and "YELLOW" forever\./)
    const chart = text(files, 'chart.mmd')
    expect(chart).toMatch(/Repeats forever, so Live breaks/)
    expect(chart).not.toMatch(/bugPath/)
    expect(text(files, 'tlc-Live.out')).toMatch(/Temporal properties were violated/)
  })
})

describe('compile: traces and broken properties', () => {
  test('names the missing variable when a counterexample trace is incomplete', () => {
    const graph = pathGraph(['light', 'phase'])
    expect(() => graph.bug(DEADLOCK, [{ action: 'Init', vars: { light: 'red' } }])).toThrow(/has no variable phase/)
  })

  test("writes TLC's own output for a broken property it cannot draw", () => {
    const dot = lightDot([
      ['1', '2', 'Go'],
      ['2', '3', 'Slow'],
      ['3', '1', 'Stop']
    ])
    const live: Rule = { kind: 'property', name: 'Live' }
    const messages = [
      ...readMessages('@!@!@STARTMSG 2116:1 @!@!@\nTemporal properties were violated.\n@!@!@ENDMSG 2116 @!@!@')
    ]
    const { files, exit } = compile(
      result(dot, [{ rule: DEADLOCK, outcome: 'holds', messages: undefined }], 1, [
        { rule: live, outcome: 'broken', messages, bug: undefined, initialOnly: false }
      ]),
      checkView({}, inspect)
    )
    expect(exit).toBe(1)
    expect(text(files, 'tlc-Live.out')).toBe('Error: Temporal properties were violated.\n')
  })
})
