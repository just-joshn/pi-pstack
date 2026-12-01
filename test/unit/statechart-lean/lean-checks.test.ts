import { describe, expect, test } from 'vitest'
import type { Facts, Goal, ProofTree, Script } from '../../../src/skills/statechart/scripts/lean/ir.ts'
import { checkAxioms, checkTree } from '../../../src/skills/statechart/scripts/lean/passes/check.ts'
import { contract } from '../../../src/skills/statechart/scripts/lean/passes/contract.ts'
import { loadFacts } from './lean-fixtures.ts'

describe('checkAxioms', () => {
  const clean = () => loadFacts('Clean')

  test('accepts a drawn graph whose axioms agree with Lean', () => {
    const facts = clean()
    expect(() => checkAxioms({ facts, graph: contract(facts) })).not.toThrow()
  })

  test.each([
    ['one that Lean did not report', (facts: Facts) => ({ ...facts, axioms: ['propext'] }), /extra \[Quot\.sound\]\)/],
    [
      'one the graph does not draw',
      (facts: Facts) => ({ ...facts, axioms: [...facts.axioms, 'Missing.ax'] }),
      /missing \[Missing\.ax\]\)/
    ],
    [
      'both kinds at once',
      (facts: Facts) => ({ ...facts, axioms: ['Missing.ax'] }),
      /missing \[Missing\.ax\]; extra \[Quot\.sound, propext\]\)/
    ]
  ])('rejects %s', (_name, change, message) => {
    const facts = clean()
    expect(() => checkAxioms({ facts: change(facts), graph: contract(facts) })).toThrow(message)
  })
})

const goal = (id: number, overrides: Partial<Goal> = {}): Goal => ({
  id,
  tag: undefined,
  hyps: [],
  target: `G${id}`,
  final: 'assigned',
  closedBy: 'proof',
  ...overrides
})

const scriptOf = (goals: Goal[]): Script => ({
  bodyText: 'by ...',
  roots: [{ goal: 0, where: 'body' }],
  goals,
  hyps: [],
  steps: [],
  events: [],
  partial: false
})

const treeOf = (script: Script, closes: [number, number[]][]): ProofTree => ({
  roots: script.roots,
  closes: new Map(closes.map(([id, opens]) => [id, { step: id, opens }])),
  notes: []
})

describe('checkTree', () => {
  test.each([
    [
      'a tree that follows the final context',
      [goal(0), goal(1)],
      [
        [0, [1]],
        [1, []]
      ],
      undefined
    ],
    ['a leaf that Lean assigned without a proof step', [goal(0, { closedBy: 'sorry' })], [], undefined]
  ] as const)('accepts %s', (_name, goals, closes, expected) => {
    const script = scriptOf([...goals])
    const edges: [number, number[]][] = closes.map(([id, opens]) => [id, [...opens]])
    expect(checkTree({ script, tree: treeOf(script, edges) })).toBe(expected)
  })

  test.each([
    ['an unknown goal', [], [], /unknown goal 0/],
    ['a reachable goal that is gone', [goal(0, { final: 'gone' })], [], /reachable goal 0 is gone/],
    ['a cycle', [goal(0)], [[0, [0]]], /cycle through goal 0/],
    [
      'two parents for one goal',
      [goal(0), goal(1), goal(2)],
      [
        [0, [1, 2]],
        [1, [2]],
        [2, []]
      ],
      /goal 2 has multiple parents \(1 and 0\)/
    ],
    ['a closed goal that stays open', [goal(0, { final: 'open' })], [[0, []]], /closed by step 0 but remains open/],
    [
      'a proved leaf with no closing step',
      [goal(0)],
      [],
      /leaf goal 0 is proved in the root MetavarContext but has no closing step/
    ]
  ] as const)('rejects %s', (_name, goals, closes, message) => {
    const script = scriptOf([...goals])
    const edges: [number, number[]][] = closes.map(([id, opens]) => [id, [...opens]])
    expect(() => checkTree({ script, tree: treeOf(script, edges) })).toThrow(message)
  })
})

describe('contract', () => {
  test('rejects facts whose target is missing or not visible', () => {
    const facts = loadFacts('Clean')
    expect(() => contract({ ...facts, decls: [] })).toThrow(/Target declaration Clean\.main is missing from decls/)
    const hidden = facts.decls.map((d) => (d.name === facts.target ? { ...d, visible: false } : d))
    expect(() => contract({ ...facts, decls: hidden })).toThrow(/must be visible in decls/)
  })

  test('rejects a cycle between visible lemmas', () => {
    const facts = loadFacts('Clean')
    const cyclic = facts.decls.map((d) =>
      d.name === 'Clean.double_zero' ? { ...d, uses: [...d.uses, 'Clean.main'] } : d
    )
    expect(() => contract({ ...facts, decls: cyclic })).toThrow(
      /Cycle in visible lemma graph: Clean\.main -> .* -> Clean\.main/
    )
  })

  test('skips used declarations that are neither drawn nor known', () => {
    const facts = loadFacts('Clean')
    const extra = facts.decls.map((d) => (d.name === facts.target ? { ...d, uses: [...d.uses, 'Unknown.name'] } : d))
    expect([...contract({ ...facts, decls: extra }).lemmas.keys()]).toContain('Clean.main')
  })
})
