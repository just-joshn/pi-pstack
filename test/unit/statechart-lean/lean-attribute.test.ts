import { expect, test } from 'vitest'
import type { Event, Goal, Script, Step } from '../../../src/skills/statechart/scripts/lean/ir.ts'
import { attribute } from '../../../src/skills/statechart/scripts/lean/passes/attribute.ts'
import { checkTree } from '../../../src/skills/statechart/scripts/lean/passes/check.ts'
import { n3, n4 } from './lean-helpers.ts'

const goal = (id: number, overrides: Partial<Goal> = {}): Goal => ({
  id,
  tag: undefined,
  hyps: [],
  target: `G${id}`,
  final: 'assigned',
  closedBy: 'proof',
  ...overrides
})

const step = (id: number, text: string, line = id + 1): Step => ({
  id,
  kind: 'Lean.Parser.Tactic.tactic',
  text,
  span: { line, column: 2, endLine: line, endColumn: 2 + text.length },
  names: []
})

const ev = (stepId: number, fields: Partial<Omit<Event, 'step'>> = {}): Event => ({
  step: stepId,
  before: [],
  after: [],
  assigned: [],
  declared: [],
  reach: [],
  children: [],
  ...fields
})

test('linear tactic sequence attributes each step to its own goal', () => {
  const script: Script = {
    bodyText: 'by intro x; simp; rfl',
    roots: [{ goal: 0, where: 'body' }],
    goals: [goal(0), goal(1), goal(2)],
    hyps: [],
    steps: [step(0, 'intro x'), step(1, 'simp'), step(2, 'rfl')],
    events: [
      ev(0, { before: [0], after: [1], assigned: [0], declared: [1], reach: [[0, [1]]] }),
      ev(1, { before: [1], after: [2], assigned: [1], declared: [2], reach: [[1, [2]]] }),
      ev(2, { before: [2], after: [], assigned: [2], declared: [], reach: [[2, []]] })
    ]
  }

  const tree = attribute(script)
  checkTree({ script, tree })
  expect(tree.closes.get(0)).toStrictEqual({ step: 0, opens: [1] })
  expect(tree.closes.get(1)).toStrictEqual({ step: 1, opens: [2] })
  expect(tree.closes.get(2)).toStrictEqual({ step: 2, opens: [] })
})

test('cases with inline arms attributes parent split and child closes', () => {
  const script: Script = {
    bodyText: 'by cases n with | zero => rfl | succ k => omega',
    roots: [{ goal: 0, where: 'body' }],
    goals: [goal(0), goal(1, { tag: 'zero' }), goal(2, { tag: 'succ' })],
    hyps: [],
    steps: [step(0, 'cases n with'), step(1, 'rfl'), step(2, 'omega')],
    events: [
      ev(0, {
        before: [0],
        after: [],
        assigned: [0, 1, 2],
        declared: [1, 2],
        reach: [
          [0, [1, 2]],
          [1, []],
          [2, []]
        ],
        children: [
          ev(1, { before: [1], after: [], assigned: [1], reach: [[1, []]] }),
          ev(2, { before: [2], after: [], assigned: [2], reach: [[2, []]] })
        ]
      })
    ]
  }

  const tree = attribute(script)
  checkTree({ script, tree })
  expect(tree.closes.get(0)).toStrictEqual({ step: 0, opens: [1, 2] })
  expect(tree.closes.get(1)).toStrictEqual({ step: 1, opens: [] })
  expect(tree.closes.get(2)).toStrictEqual({ step: 2, opens: [] })
})

test('combinator <;> lets children own all closes without container stealing them', () => {
  const script: Script = {
    bodyText: 'by constructor <;> rfl',
    roots: [{ goal: 0, where: 'body' }],
    goals: [goal(0), goal(1), goal(2)],
    hyps: [],
    steps: [step(0, 'constructor <;> rfl'), step(1, 'constructor'), step(2, 'rfl'), step(n3, 'rfl')],
    events: [
      ev(0, {
        before: [0],
        after: [],
        assigned: [0, 1, 2],
        declared: [1, 2],
        reach: [
          [0, [1, 2]],
          [1, []],
          [2, []]
        ],
        children: [
          ev(1, {
            before: [0],
            after: [1, 2],
            assigned: [0],
            declared: [1, 2],
            reach: [[0, [1, 2]]]
          }),
          ev(2, { before: [1], after: [], assigned: [1], reach: [[1, []]] }),
          ev(n3, { before: [2], after: [], assigned: [2], reach: [[2, []]] })
        ]
      })
    ]
  }

  const tree = attribute(script)
  checkTree({ script, tree })
  expect(tree.closes.get(0)).toStrictEqual({ step: 1, opens: [1, 2] })
  expect(tree.closes.get(1)).toStrictEqual({ step: 2, opens: [] })
  expect(tree.closes.get(2)).toStrictEqual({ step: n3, opens: [] })
})

test('backtracking first and try drop dead branches and gone goals cleanly', () => {
  const script: Script = {
    bodyText: 'by first | (constructor; fail) | exact h',
    roots: [{ goal: 0, where: 'body' }],
    goals: [goal(0), goal(1, { final: 'gone', closedBy: undefined }), goal(2, { final: 'gone', closedBy: undefined })],
    hyps: [],
    steps: [step(0, 'first'), step(1, 'constructor'), step(2, 'exact h')],
    events: [
      ev(0, {
        before: [0],
        after: [],
        assigned: [0],
        declared: [],
        reach: [[0, []]],
        children: [
          ev(1, {
            before: [0],
            after: [1, 2],
            assigned: [0],
            declared: [1, 2],
            reach: [[0, [1, 2]]]
          }),
          ev(2, { before: [0], after: [], assigned: [0], reach: [[0, []]] })
        ]
      })
    ]
  }

  const tree = attribute(script)
  checkTree({ script, tree })
  expect(tree.closes.get(0)).toStrictEqual({ step: 2, opens: [] })
})

test('try that rolls back a failing child leaves goal open instead of pointing to gone goals', () => {
  const script: Script = {
    bodyText: 'by try (constructor; fail)',
    roots: [{ goal: 0, where: 'body' }],
    goals: [
      goal(0, { final: 'open', closedBy: undefined }),
      goal(1, { final: 'gone', closedBy: undefined }),
      goal(2, { final: 'gone', closedBy: undefined })
    ],
    hyps: [],
    steps: [step(0, 'try'), step(1, 'constructor')],
    events: [
      ev(0, {
        before: [0],
        after: [0],
        assigned: [],
        declared: [],
        children: [
          ev(1, {
            before: [0],
            after: [1, 2],
            assigned: [0],
            declared: [1, 2],
            reach: [[0, [1, 2]]]
          })
        ]
      })
    ]
  }

  const tree = attribute(script)
  checkTree({ script, tree })
  expect(tree.closes.has(0)).toBe(false)
})

test('spawned sub-proof inside have attaches both sub-proof and continuation goals', () => {
  const script: Script = {
    bodyText: 'by have h := by simp; exact h',
    roots: [{ goal: 0, where: 'body' }],
    goals: [goal(0), goal(1), goal(2)],
    hyps: [],
    steps: [step(0, 'have h := by simp'), step(1, 'simp'), step(2, 'exact h')],
    events: [
      ev(0, {
        before: [0],
        after: [2],
        assigned: [0, 1],
        declared: [1, 2],
        reach: [
          [0, [1, 2]],
          [1, []]
        ],
        children: [ev(1, { before: [1], after: [], assigned: [1], reach: [[1, []]] })]
      }),
      ev(2, { before: [2], after: [], assigned: [2], reach: [[2, []]] })
    ]
  }

  const tree = attribute(script)
  checkTree({ script, tree })
  expect(tree.closes.get(0)).toStrictEqual({ step: 0, opens: [1, 2] })
  expect(tree.closes.get(1)).toStrictEqual({ step: 1, opens: [] })
  expect(tree.closes.get(2)).toStrictEqual({ step: 2, opens: [] })
})

test('multi-goal assignment splits subgoals cleanly by reach without creating multi-parent goals', () => {
  const script: Script = {
    bodyText: 'by all_goals constructor',
    roots: [{ goal: 0, where: 'body' }],
    goals: [goal(0), goal(1), goal(2), goal(n3), goal(n4)],
    hyps: [],
    steps: [step(0, 'constructor'), step(1, 'all_goals refine'), step(2, 'rfl'), step(n3, 'rfl')],
    events: [
      ev(0, { before: [0], after: [1, 2], assigned: [0], declared: [1, 2], reach: [[0, [1, 2]]] }),
      ev(1, {
        before: [1, 2],
        after: [n3, n4],
        assigned: [1, 2],
        declared: [n3, n4],
        reach: [
          [1, [n3]],
          [2, [n4]]
        ]
      }),
      ev(2, { before: [n3], after: [], assigned: [n3], reach: [[n3, []]] }),
      ev(n3, { before: [n4], after: [], assigned: [n4], reach: [[n4, []]] })
    ]
  }

  const tree = attribute(script)
  checkTree({ script, tree })
  expect(tree.closes.get(1)).toStrictEqual({ step: 1, opens: [n3] })
  expect(tree.closes.get(2)).toStrictEqual({ step: 1, opens: [n4] })
})

test('checkTree rejects gone reachable goals and multi-parent goals', () => {
  const scriptGone: Script = {
    bodyText: '',
    roots: [{ goal: 0, where: 'body' }],
    goals: [goal(0), goal(1, { final: 'gone', closedBy: undefined })],
    hyps: [],
    steps: [step(0, 'bad')],
    events: []
  }
  expect(() =>
    checkTree({
      script: scriptGone,
      tree: {
        roots: scriptGone.roots,
        closes: new Map([[0, { step: 0, opens: [1] }]]),
        notes: []
      }
    })
  ).toThrow(/is gone/)

  const scriptMulti: Script = {
    bodyText: '',
    roots: [{ goal: 0, where: 'body' }],
    goals: [goal(0), goal(1), goal(2), goal(n3)],
    hyps: [],
    steps: [step(0, 's0'), step(1, 's1'), step(2, 's2'), step(n3, 's3')],
    events: []
  }
  expect(() =>
    checkTree({
      script: scriptMulti,
      tree: {
        roots: scriptMulti.roots,
        closes: new Map([
          [0, { step: 0, opens: [1, 2] }],
          [1, { step: 1, opens: [n3] }],
          [2, { step: 2, opens: [n3] }],
          [n3, { step: n3, opens: [] }]
        ]),
        notes: []
      }
    })
  ).toThrow(/multiple parents/)
})
