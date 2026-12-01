import { expect, test } from 'vitest'
import { parseFacts } from '../../../src/skills/statechart/scripts/lean/frontends/facts.ts'
import {
  type Decl,
  type Facts,
  FORMAT_VERSION,
  type Outside,
  SUPPORTED_LEAN
} from '../../../src/skills/statechart/scripts/lean/ir.ts'
import { budgetLemmas } from '../../../src/skills/statechart/scripts/lean/passes/budget.ts'
import { checkAxioms } from '../../../src/skills/statechart/scripts/lean/passes/check.ts'
import { contract } from '../../../src/skills/statechart/scripts/lean/passes/contract.ts'
import { reduceLemmas } from '../../../src/skills/statechart/scripts/lean/passes/reduce.ts'
import { analyzeTrust } from '../../../src/skills/statechart/scripts/lean/passes/trust.ts'
import { compileLean } from '../../../src/skills/statechart/scripts/lean/pipeline.ts'
import {
  assertSupportedLean,
  miseLeanTool,
  parseLeanToolchain
} from '../../../src/skills/statechart/scripts/lean/toolchain.ts'
import { n3, n4, n5, need } from './lean-helpers.ts'

const makeDecl = (name: string, overrides: Partial<Decl> = {}): Decl => ({
  name,
  userName: name,
  kind: 'theorem',
  visible: true,
  isUserDef: false,
  module: 'M',
  line: 1,
  doc: undefined,
  statement: 'True',
  group: [name],
  uses: [],
  sorries: [],
  ...overrides
})

const makeFacts = (input: { target: string; axioms?: string[]; decls: Decl[]; outside?: Outside[] }): Facts => ({
  format: FORMAT_VERSION,
  lean: SUPPORTED_LEAN,
  file: 'M.lean',
  module: 'M',
  package: 'pkg',
  target: input.target,
  targetSpan: { line: 1, column: 0, endLine: 1, endColumn: 10 },
  axioms: input.axioms ?? [],
  decls: input.decls,
  outside: input.outside ?? [],
  script: undefined,
  messages: []
})

test('contract bridges compiler auxiliaries solidly and user defs with dotted edges', () => {
  const facts = makeFacts({
    target: 'M.top',
    axioms: ['Classical.choice', 'propext'],
    decls: [
      makeDecl('M.top', { uses: ['M.top._proof_1', 'M.myDef'] }),
      makeDecl('M.top._proof_1', {
        visible: false,
        isUserDef: false,
        uses: ['M.fromProof', 'Classical.propDecidable']
      }),
      makeDecl('M.myDef', {
        kind: 'def',
        visible: false,
        isUserDef: true,
        uses: ['M.fromDef']
      }),
      makeDecl('M.fromProof'),
      makeDecl('M.fromDef')
    ],
    outside: [
      {
        name: 'Classical.propDecidable',
        kind: 'def',
        home: 'Init.Classical',
        axioms: ['Classical.choice', 'propext']
      }
    ]
  })

  const graph = contract(facts)
  checkAxioms({ facts, graph })
  const top = need(graph.lemmas.get('M.top'))
  expect(top.to).toStrictEqual([
    { name: 'M.fromDef', through: 'definition' },
    { name: 'M.fromProof', through: 'proof' }
  ])
  expect(top.axioms).toStrictEqual(['Classical.choice', 'propext'])
})

test('contract bridges cycles among hidden inductives and constructors without looping', () => {
  const facts = makeFacts({
    target: 'M.top',
    decls: [
      makeDecl('M.top', { uses: ['M.Tree'] }),
      makeDecl('M.Tree', {
        kind: 'inductive',
        visible: false,
        isUserDef: true,
        uses: ['M.Tree.node']
      }),
      makeDecl('M.Tree.node', {
        kind: 'constructor',
        visible: false,
        isUserDef: false,
        uses: ['M.Tree', 'M.leafLemma']
      }),
      makeDecl('M.leafLemma')
    ]
  })

  const graph = contract(facts)
  expect(graph.lemmas.get('M.top')?.to).toStrictEqual([{ name: 'M.leafLemma', through: 'definition' }])
})

test('contract rejects theorem-to-theorem cycles', () => {
  const facts = makeFacts({
    target: 'M.a',
    decls: [makeDecl('M.a', { uses: ['M.b'] }), makeDecl('M.b', { uses: ['M.a'] })]
  })
  expect(() => contract(facts)).toThrow(/Cycle in visible lemma graph/)
})

test('trust distinguishes sorry, synthetic error, native axioms, custom axioms, and standard axioms', () => {
  const facts = makeFacts({
    target: 'M.top',
    axioms: ['propext', 'sorryAx', 'Lean.ofReduceBool', 'M.top._native.decide.ax_1', 'M.customAx'],
    decls: [
      makeDecl('M.top', {
        uses: ['M.hasSorry', 'M.hasErr', 'M.top._native.decide.ax_1', 'M.customAx', 'propext']
      }),
      makeDecl('M.hasSorry', {
        uses: ['sorryAx'],
        sorries: [{ synthetic: false, at: { line: 12, column: n4 } }]
      }),
      makeDecl('M.hasErr', {
        uses: ['sorryAx'],
        sorries: [{ synthetic: true, at: { line: 20, column: 2 } }]
      }),
      makeDecl('M.top._native.decide.ax_1', {
        kind: 'axiom',
        uses: ['Lean.ofReduceBool']
      }),
      makeDecl('M.customAx', { kind: 'axiom' })
    ],
    outside: [
      { name: 'propext', kind: 'axiom', home: 'Init.Core', axioms: ['propext'] },
      { name: 'sorryAx', kind: 'axiom', home: 'Init.Prelude', axioms: ['sorryAx'] },
      {
        name: 'Lean.ofReduceBool',
        kind: 'axiom',
        home: 'Init.Data.Bool',
        axioms: ['Lean.ofReduceBool']
      }
    ]
  })

  const graph = contract(facts)
  checkAxioms({ facts, graph })
  const trust = analyzeTrust(graph)
  const kinds = trust.paths.map((p) => p.doubt.kind).sort()
  expect(kinds).toStrictEqual(['axiom', 'error', 'native', 'native', 'sorry'])
  expect(trust.paths.some((p) => p.doubt.kind === 'axiom' && p.doubt.name === 'propext')).toBe(false)
})

test('reduce removes same-through transitive edges while preserving doubt paths and cross-kind edges', () => {
  const facts = makeFacts({
    target: 'M.top',
    axioms: ['M.badAx'],
    decls: [
      makeDecl('M.top', { uses: ['M.a', 'M.b', 'M.bad', 'M.dDef', 'M.mid'] }),
      makeDecl('M.a', { uses: ['M.b'] }),
      makeDecl('M.b', { uses: ['M.c'] }),
      makeDecl('M.c'),
      makeDecl('M.dDef', { kind: 'def', visible: false, isUserDef: true, uses: ['M.c'] }),
      makeDecl('M.mid', { uses: ['M.bad'] }),
      makeDecl('M.bad', { uses: ['M.badAx'] }),
      makeDecl('M.badAx', { kind: 'axiom' })
    ]
  })

  const graph = contract(facts)
  const trust = analyzeTrust(graph)
  const reduced = reduceLemmas({ graph, trust })

  expect(reduced.reducedEdges).toBe(1)
  const topEdges = reduced.lemmas.get('M.top')?.to ?? []
  expect(topEdges.some((e) => e.name === 'M.b')).toBe(false)
  expect(topEdges.some((e) => e.name === 'M.bad')).toBe(true)
  expect(topEdges.some((e) => e.name === 'M.c' && e.through === 'definition')).toBe(true)
})

test('budgetLemmas keeps target and all doubt paths even past the limit and counts cut children', () => {
  const decls: Decl[] = [
    makeDecl('M.top', { uses: ['M.d1', 'M.c1', 'M.c2', 'M.c3', 'M.c4'] }),
    makeDecl('M.d1', { uses: ['M.d2'] }),
    makeDecl('M.d2', { uses: ['M.badAx'] }),
    makeDecl('M.badAx', { kind: 'axiom' }),
    makeDecl('M.c1'),
    makeDecl('M.c2'),
    makeDecl('M.c3'),
    makeDecl('M.c4')
  ]
  const facts = makeFacts({ target: 'M.top', axioms: ['M.badAx'], decls })
  const graph = contract(facts)
  const trust = analyzeTrust(graph)
  const budgeted = budgetLemmas({ graph, trust, limit: n5 })

  expect(budgeted.kept.has('M.top')).toBeTruthy()
  expect(budgeted.kept.has('M.d1')).toBeTruthy()
  expect(budgeted.kept.has('M.d2')).toBeTruthy()
  expect(budgeted.kept.has('M.badAx')).toBeTruthy()
  expect(budgeted.kept.size).toBe(n5)
  expect(budgeted.cut).toBe(n3)
  expect(budgeted.hidden.get('M.top')).toBe(n3)

  const sharedDoubtDecls: Decl[] = [
    makeDecl('M.top', { uses: ['M.s1', 'M.c1', 'M.c2', 'M.c3', 'M.z1'] }),
    makeDecl('M.s1', {
      uses: ['sorryAx'],
      sorries: [{ synthetic: false, at: { line: 10, column: 2 } }]
    }),
    makeDecl('M.z1', { uses: ['M.s2'] }),
    makeDecl('M.s2', {
      uses: ['sorryAx'],
      sorries: [{ synthetic: false, at: { line: 10, column: 2 } }]
    }),
    makeDecl('M.c1'),
    makeDecl('M.c2'),
    makeDecl('M.c3')
  ]
  const sharedFacts = makeFacts({
    target: 'M.top',
    axioms: ['sorryAx'],
    decls: sharedDoubtDecls,
    outside: [{ name: 'sorryAx', kind: 'axiom', home: 'Init.Prelude', axioms: ['sorryAx'] }]
  })
  const sharedGraph = contract(sharedFacts)
  const sharedTrust = analyzeTrust(sharedGraph)
  const sharedBudget = budgetLemmas({ graph: sharedGraph, trust: sharedTrust, limit: n3 })
  expect(sharedBudget.kept.has('M.s1')).toBeTruthy()
  expect(sharedBudget.kept.has('M.s2')).toBeTruthy()
  expect(sharedBudget.kept.has('M.z1')).toBeTruthy()
})

test('checkAxioms fails loudly on missing or extra axioms', () => {
  const facts = makeFacts({
    target: 'M.top',
    axioms: ['propext', 'Classical.choice'],
    decls: [makeDecl('M.top', { uses: ['propext'] })],
    outside: [{ name: 'propext', kind: 'axiom', home: 'Init.Core', axioms: ['propext'] }]
  })
  const graph = contract(facts)
  expect(() => checkAxioms({ facts, graph })).toThrow(/missing \[Classical\.choice\]/)
})

test('compileLean produces clean output with exit 0 and doubt output with exit 1', () => {
  const clean = makeFacts({
    target: 'Demo.main',
    axioms: ['propext'],
    decls: [
      makeDecl('Demo.main', {
        doc: 'Main result. Extra details.',
        uses: ['Demo.helper', 'propext']
      }),
      makeDecl('Demo.helper')
    ],
    outside: [{ name: 'propext', kind: 'axiom', home: 'Init.Core', axioms: ['propext'] }]
  })
  const outClean = compileLean(clean)
  expect(outClean.exit).toBe(0)
  expect([...outClean.files.keys()].sort()).toStrictEqual(['facts.json', 'lemmas.mmd', 'report.md'])
  expect(outClean.report).toMatch(/Clean\. Closed proof/)

  const dirty = makeFacts({
    target: 'Demo.main',
    axioms: ['sorryAx'],
    decls: [
      makeDecl('Demo.main', { uses: ['Demo.helper'] }),
      makeDecl('Demo.helper', {
        uses: ['sorryAx'],
        sorries: [{ synthetic: false, at: { line: n5, column: 2 } }]
      })
    ],
    outside: [{ name: 'sorryAx', kind: 'axiom', home: 'Init.Prelude', axioms: ['sorryAx'] }]
  })
  const outDirty = compileLean(dirty)
  expect(outDirty.exit).toBe(1)
  expect(outDirty.report).toMatch(/## Doubt paths/)
  expect(outDirty.files.get('lemmas.mmd') ?? '').toMatch(/n0 ==> n1/)
  expect(outDirty.files.get('lemmas.mmd') ?? '').toMatch(/class n1 sorry/)
})

test('parseFacts rejects wrong format version and malformed fields', () => {
  expect(() => parseFacts('{')).toThrow(/Cannot parse facts JSON/)
  expect(() => parseFacts(JSON.stringify({ format: 2 }))).toThrow(/at format: expected 1/)
  expect(() => parseFacts(JSON.stringify({ format: 1, lean: 123 }))).toThrow(/at lean: expected a string/)
})

test('toolchain parser accepts v4.34.1 and rejects unsupported pins', () => {
  expect(parseLeanToolchain('leanprover/lean4:v4.34.1\n')).toBe('v4.34.1')
  expect(parseLeanToolchain('4.34.1\n')).toBe('v4.34.1')
  expect(assertSupportedLean('v4.34.1')).toBe('v4.34.1')
  expect(() => assertSupportedLean('v4.32.2')).toThrow(/Unsupported Lean toolchain/)
  const tool = miseLeanTool({ version: 'v4.34.1', platform: 'linux_x86_64' })
  expect(tool).toMatch(
    /^http:lean\[url=https:\/\/github\.com\/leanprover\/lean4\/releases\/download\/v4\.34\.1\/lean-4\.34\.1-linux\.zip,checksum=sha256:[0-9a-f]{64}\]@4\.34\.1$/
  )
})
