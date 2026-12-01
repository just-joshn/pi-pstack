import { expect, test } from 'vitest'
import { inspect } from 'node:util'
import { checkLeanView } from '../../../src/skills/statechart/scripts/lean/frontends/view.ts'
import {
  clipLine,
  type Decl,
  type Facts,
  FORMAT_VERSION,
  humanCaseTag,
  stripCasePrefix,
  summarizeDoc,
  SUPPORTED_LEAN
} from '../../../src/skills/statechart/scripts/lean/ir.ts'
import { compileLean } from '../../../src/skills/statechart/scripts/lean/pipeline.ts'
import { n3, n4, n5, n6, n7, n9 } from './lean-helpers.ts'

const makeDecl = (name: string, overrides: Partial<Decl> = {}): Decl => ({
  name,
  userName: name,
  kind: 'theorem',
  visible: true,
  isUserDef: false,
  module: 'Pkg.Mod',
  line: 1,
  doc: undefined,
  statement: 'True',
  group: [name],
  uses: [],
  sorries: [],
  ...overrides
})

const richFactsData: Facts = {
  format: FORMAT_VERSION,
  lean: SUPPORTED_LEAN,
  file: 'Pkg/Mod.lean',
  module: 'Pkg.Mod',
  package: 'pkg',
  target: 'Pkg.main',
  targetSpan: { line: 1, column: 0, endLine: 20, endColumn: 1 },
  axioms: ['propext'],
  decls: [
    makeDecl('Pkg.main', {
      doc: 'Reuse stays sound after a base advance. Extra detail omitted.',
      uses: ['Pkg.plumbing', 'Pkg.leaf']
    }),
    makeDecl('Pkg.plumbing', {
      doc: 'Low-level plumbing helper.',
      uses: ['Pkg.leaf', 'propext']
    }),
    makeDecl('Pkg.leaf', {
      doc: 'Ancestry is antisymmetric: two commits that reach each other are one.',
      module: 'Pkg.Ancestry'
    })
  ],
  outside: [{ name: 'propext', kind: 'axiom', home: 'Init.Core', axioms: ['propext'] }],
  script: {
    bodyText: 'by intro a; constructor ...',
    roots: [{ goal: 0, where: 'body' }],
    goals: [
      {
        id: 0,
        tag: undefined,
        hyps: [0, 1, 2],
        target: '∀ a, Common a ↔ Anc a',
        final: 'assigned',
        closedBy: 'proof'
      },
      {
        id: 1,
        tag: 'mp',
        hyps: [0, 1, 2],
        target: 'Common a → Anc a',
        final: 'assigned',
        closedBy: 'proof'
      },
      {
        id: 2,
        tag: 'mp.inl',
        hyps: [0, 1, 2, n3],
        target: 'Anc a',
        final: 'assigned',
        closedBy: 'proof'
      },
      {
        id: n3,
        tag: 'mp.inr',
        hyps: [0, 1, 2, n4],
        target: 'Anc a',
        final: 'assigned',
        closedBy: 'proof'
      },
      {
        id: n4,
        tag: 'mpr',
        hyps: [0, 1, 2],
        target: 'Anc a → Common a',
        final: 'assigned',
        closedBy: 'proof'
      }
    ],
    hyps: [
      { name: 'C', type: 'Type', value: undefined },
      { name: 'par', type: 'C → C → Prop', value: undefined },
      { name: 'wf', type: 'Acyclic par', value: undefined },
      { name: 'aListed', type: 'listed a', value: undefined },
      { name: 'onT0', type: 'Anc par t0 a', value: undefined }
    ],
    steps: [
      {
        id: 0,
        kind: 'Lean.Parser.Tactic.constructor',
        text: 'constructor',
        span: { line: 2, column: 2, endLine: 2, endColumn: 13 },
        names: []
      },
      {
        id: 1,
        kind: 'Lean.Parser.Tactic.cases',
        text: 'cases h',
        span: { line: n3, column: 2, endLine: n3, endColumn: n9 },
        names: []
      },
      {
        id: 2,
        kind: 'Lean.Parser.Tactic.exact',
        text: 'exact leaf_left',
        span: { line: n4, column: n4, endLine: n4, endColumn: 19 },
        names: ['Pkg.leaf']
      },
      {
        id: n3,
        kind: 'Lean.Parser.Tactic.exact',
        text: 'exact leaf_right',
        span: { line: n5, column: n4, endLine: n5, endColumn: 20 },
        names: []
      },
      {
        id: n4,
        kind: 'Lean.Parser.Tactic.exact',
        text: 'exact reverse_ok',
        span: { line: n6, column: 2, endLine: n6, endColumn: 18 },
        names: ['Pkg.plumbing']
      }
    ],
    events: [
      {
        step: 0,
        before: [0],
        after: [1, n4],
        assigned: [0],
        declared: [1, n4],
        reach: [[0, [1, n4]]],
        children: []
      },
      {
        step: 1,
        before: [1],
        after: [2, n3],
        assigned: [1],
        declared: [2, n3],
        reach: [[1, [2, n3]]],
        children: []
      },
      {
        step: 2,
        before: [2],
        after: [],
        assigned: [2],
        declared: [],
        reach: [[2, []]],
        children: []
      },
      {
        step: n3,
        before: [n3],
        after: [],
        assigned: [n3],
        declared: [],
        reach: [[n3, []]],
        children: []
      },
      {
        step: n4,
        before: [n4],
        after: [],
        assigned: [n4],
        declared: [],
        reach: [[n4, []]],
        children: []
      }
    ]
  },
  messages: []
}

const richFacts = (): Facts => structuredClone(richFactsData)

const DOC_WIDTH = 64
const CLIP_WIDTH = 40
const ASTRAL_COUNT = 20
const ASTRAL_WIDTH = 10

test('clipLine and summarizeDoc truncate on word or clause boundaries without mid-word cuts', () => {
  const longDoc = 'Ancestry is antisymmetric: two commits that reach each other are one.'
  expect(summarizeDoc(longDoc, DOC_WIDTH)).toBe('Ancestry is antisymmetric')

  const longSentence = 'Every listed commit descends from the old tip by walking parent links.'
  const clipped = clipLine(longSentence, CLIP_WIDTH)
  expect(clipped).toBe('Every listed commit descends from the…')
  expect(clipped).not.toContain('old…')
  expect(clipped.length).toBeLessThanOrEqual(CLIP_WIDTH)

  const clippedAstral = clipLine('𝕏'.repeat(ASTRAL_COUNT), ASTRAL_WIDTH)
  expect(Array.from(clippedAstral)).toHaveLength(ASTRAL_WIDTH)
  expect(clippedAstral).not.toContain('\ufffd')
})

test('standard case tags translate to plain English and strip repeated parent prefixes', () => {
  expect(humanCaseTag('mp')).toBe('Forward')
  expect(humanCaseTag('mpr')).toBe('Reverse')
  expect(humanCaseTag('inl')).toBe('Left case')
  expect(humanCaseTag('inr')).toBe('Right case')
  expect(humanCaseTag('zero')).toBe('Base case')
  expect(humanCaseTag('succ')).toBe('Inductive step')
  expect(humanCaseTag('nil')).toBe('Empty list')
  expect(humanCaseTag('cons')).toBe('Non-empty list')
  expect(humanCaseTag('true')).toBe('When true')
  expect(humanCaseTag('false')).toBe('When false')

  expect(stripCasePrefix({ rawTag: 'mp.inl', ancestorTags: ['mp'] })).toBe('inl')
  expect(humanCaseTag(stripCasePrefix({ rawTag: 'mp.inl', ancestorTags: ['mp'] }))).toBe('Left case')
  expect(humanCaseTag(stripCasePrefix({ rawTag: 'mp.inr', ancestorTags: ['mp'] }))).toBe('Right case')
})

test('cleaner defaults omit root binder preamble and raw tactics, lead lemmas with docstrings, and keep full details in report.md', () => {
  const out = compileLean(richFacts())
  expect(out.exit).toBe(0)

  const lemmasMmd = out.files.get('lemmas.mmd') ?? ''
  expect(lemmasMmd).toMatch(/Reuse stays sound after a base advance\.<br\/>main/)
  expect(lemmasMmd).toMatch(/Ancestry is antisymmetric<br\/>leaf/)
  expect(lemmasMmd).toMatch(/Arrows mean uses/)
  expect(lemmasMmd).toMatch(/Theorem/)
  expect(lemmasMmd).not.toMatch(/Target theorem/)

  const proofMmd = out.files.get('proof.mmd') ?? ''
  expect(proofMmd).not.toMatch(/C : Type/)
  expect(proofMmd).not.toMatch(/par : C/)
  expect(proofMmd).not.toMatch(/exact leaf_left/)
  expect(proofMmd).not.toMatch(/⊢/)
  expect(proofMmd).toMatch(/\+ aListed : listed a/)
  expect(proofMmd).toMatch(/uses leaf/)
  expect(proofMmd).toMatch(/Proven/)
  expect(proofMmd).toMatch(/\|"Forward"\|/)
  expect(proofMmd).toMatch(/\|"Reverse"\|/)
  expect(proofMmd).toMatch(/\|"Left case"\|/)
  expect(proofMmd).toMatch(/\|"Right case"\|/)
  expect(proofMmd).not.toMatch(/mp\.inl|mp\.inr/)

  expect(out.report).toMatch(/`C : Type`/)
  expect(out.report).toMatch(/Tactics: `exact leaf_left`/)

  const withTactics = compileLean(richFacts(), { tactics: true })
  const tacticsMmd = withTactics.files.get('proof.mmd') ?? ''
  expect(tacticsMmd).toMatch(/exact leaf_left/)
  expect(tacticsMmd).toMatch(/⊢ ∀ a, Common a ↔ Anc a/)
})

test('view hides clean plumbing lemmas while preserving transitive edges and axiom parity', () => {
  const view = checkLeanView(
    {
      title: { lemmas: 'Merge base reuse guarantees', proof: 'Why reuse is sound' },
      lemma: (info: { shortName: string }) => {
        if (info.shortName === 'plumbing') return null
        if (info.shortName === 'main') return { label: 'Reuse stays sound', group: 'Main claim' }
        if (info.shortName === 'leaf') return { label: 'No two distinct commits reach each other' }
        return undefined
      },
      group: (info: { shortName: string }) => (info.shortName === 'leaf' ? 'Graph fundamentals' : undefined),
      branch: (info: { id: string; isRoot: boolean; isLeaf: boolean }) => {
        if (info.isRoot) return { label: 'Show common ancestors match', detail: 'Two directions' }
        if (info.id === 'root.0.0') return 'Listed commit cannot be old tip'
        return undefined
      },
      caseLabel: (tag: string) => (tag === 'mp' ? 'Old implies new' : undefined)
    },
    inspect
  )

  const out = compileLean(richFacts(), { view })
  expect(out.exit).toBe(0)

  const lemmasMmd = out.files.get('lemmas.mmd') ?? ''
  expect(lemmasMmd).toMatch(/title: "Merge base reuse guarantees"/)
  expect(lemmasMmd).toMatch(/Main claim/)
  expect(lemmasMmd).toMatch(/Graph fundamentals/)
  expect(lemmasMmd).toMatch(/Reuse stays sound/)
  expect(lemmasMmd).toMatch(/No two distinct commits reach each other/)
  expect(lemmasMmd).not.toMatch(/plumbing/)
  expect(lemmasMmd).toMatch(/n0 --> n1/)
  expect(lemmasMmd).toMatch(/View hides 1 supporting lemma/)
  expect(out.report).toMatch(/view hides 1 supporting lemma/)

  const proofMmd = out.files.get('proof.mmd') ?? ''
  expect(proofMmd).toMatch(/title: "Why reuse is sound"/)
  expect(proofMmd).toMatch(/Show common ancestors match<br\/>────────<br\/>Two directions/)
  expect(proofMmd).toMatch(/Listed commit cannot be old tip/)
  expect(proofMmd).toMatch(/\|"Old implies new"\|/)
})

const sorryFactsT307: Facts = {
  ...richFacts(),
  axioms: ['propext', 'sorryAx'],
  decls: [
    makeDecl('Pkg.main', { uses: ['Pkg.gap', 'propext'] }),
    makeDecl('Pkg.gap', {
      uses: ['sorryAx'],
      sorries: [{ synthetic: false, at: { line: n4, column: 2 } }]
    })
  ],
  outside: [
    { name: 'propext', kind: 'axiom', home: 'Init.Core', axioms: ['propext'] },
    { name: 'sorryAx', kind: 'axiom', home: 'Init.Prelude', axioms: ['sorryAx'] }
  ],
  script: undefined
}

const axiomFactsT307: Facts = {
  ...sorryFactsT307,
  axioms: ['Pkg.oracle'],
  decls: [makeDecl('Pkg.main', { uses: ['Pkg.oracle'] }), makeDecl('Pkg.oracle', { kind: 'axiom' })],
  outside: []
}

const errFactsT307: Facts = {
  ...sorryFactsT307,
  decls: [
    makeDecl('Pkg.main', { uses: ['Pkg.broken', 'propext'] }),
    makeDecl('Pkg.broken', {
      uses: ['sorryAx'],
      sorries: [{ synthetic: true, at: { line: n9, column: 2 } }]
    })
  ]
}

const restsOnFactsT307: Facts = {
  ...sorryFactsT307,
  decls: [
    makeDecl('Pkg.main', { uses: ['Pkg.mid', 'propext'] }),
    makeDecl('Pkg.mid', { uses: ['Pkg.gap'] }),
    makeDecl('Pkg.gap', {
      uses: ['sorryAx'],
      sorries: [{ synthetic: false, at: { line: n4, column: 2 } }]
    })
  ]
}

const nativeFactsT307: Facts = {
  ...sorryFactsT307,
  axioms: ['Lean.ofReduceBool', 'Pkg.main._native.native_decide.ax_1'],
  decls: [
    makeDecl('Pkg.main', { uses: ['Pkg.main._native.native_decide.ax_1'] }),
    makeDecl('Pkg.main._native.native_decide.ax_1', {
      kind: 'axiom',
      uses: ['Lean.ofReduceBool']
    })
  ],
  outside: [
    {
      name: 'Lean.ofReduceBool',
      kind: 'axiom',
      home: 'Init.Data.Bool',
      axioms: ['Lean.ofReduceBool']
    }
  ]
}

test('view soundness rejects hiding target, sorry, custom axiom, native axiom, or error nodes', () => {
  const hideTarget = checkLeanView({ lemma: () => null }, inspect)
  expect(() => compileLean(richFacts(), { view: hideTarget })).toThrow(/target theorem/)

  const hideGap = checkLeanView(
    {
      lemma: (info: { shortName: string }) => (info.shortName === 'gap' ? { hide: true, label: 'x' } : undefined)
    },
    inspect
  )
  expect(() => compileLean(sorryFactsT307, { view: hideGap })).toThrow(/unproven gap \(sorry\)/)

  const hideAx = checkLeanView(
    { lemma: (info: { shortName: string }) => (info.shortName === 'oracle' ? null : undefined) },
    inspect
  )
  expect(() => compileLean(axiomFactsT307, { view: hideAx })).toThrow(/custom axiom/)

  const hideErr = checkLeanView(
    { lemma: (info: { shortName: string }) => (info.shortName === 'broken' ? null : undefined) },
    inspect
  )
  expect(() => compileLean(errFactsT307, { view: hideErr })).toThrow(/failing step/)

  const hideRestsOn = checkLeanView(
    { lemma: (info: { shortName: string }) => (info.shortName === 'mid' ? null : undefined) },
    inspect
  )
  expect(() => compileLean(restsOnFactsT307, { view: hideRestsOn })).toThrow(/depends on an unproven gap or axiom/)

  const hideNative = checkLeanView(
    {
      lemma: (info: { name: string }) => (info.name === 'Pkg.main._native.native_decide.ax_1' ? null : undefined)
    },
    inspect
  )
  expect(() => compileLean(nativeFactsT307, { view: hideNative })).toThrow(/unchecked native code/)
})

test('view mutations to info.newHyps cannot rewrite proof.mmd, report.md, or facts.json', () => {
  const mutating = checkLeanView(
    {
      branch: (info: { newHyps: { type: string }[] }) => {
        for (const h of info.newHyps) h.type = 'FALSE FACT'
        return undefined
      }
    },
    inspect
  )
  const out = compileLean(richFacts(), { view: mutating })
  expect(out.exit).toBe(0)
  expect(out.files.get('proof.mmd') ?? '').not.toMatch(/FALSE FACT/)
  expect(out.report).not.toMatch(/FALSE FACT/)
  expect(out.files.get('facts.json') ?? '').not.toMatch(/FALSE FACT/)
})

test('view cannot mask sorry trust classes or turn an unproven branch green', () => {
  const facts: Facts = {
    ...richFacts(),
    axioms: ['sorryAx'],
    decls: [
      makeDecl('Pkg.main', {
        uses: ['sorryAx'],
        sorries: [{ synthetic: false, at: { line: n3, column: 2 } }]
      })
    ],
    outside: [{ name: 'sorryAx', kind: 'axiom', home: 'Init.Prelude', axioms: ['sorryAx'] }],
    script: {
      bodyText: 'by sorry',
      roots: [{ goal: 0, where: 'body' }],
      goals: [{ id: 0, tag: undefined, hyps: [], target: 'False', final: 'assigned', closedBy: 'sorry' }],
      hyps: [],
      steps: [
        {
          id: 0,
          kind: 'Lean.Parser.Tactic.tacticSorry',
          text: 'sorry',
          span: { line: n3, column: 2, endLine: n3, endColumn: n7 },
          names: ['sorryAx']
        }
      ],
      events: [
        {
          step: 0,
          before: [0],
          after: [],
          assigned: [0],
          declared: [],
          reach: [[0, []]],
          children: []
        }
      ]
    }
  }
  const whitewash = checkLeanView(
    {
      lemma: () => 'Totally verified claim',
      branch: () => ({ label: 'Looks totally fine' })
    },
    inspect
  )
  const out = compileLean(facts, { view: whitewash })
  expect(out.exit).toBe(1)
  expect(out.files.get('lemmas.mmd') ?? '').toMatch(/Unproven gap \(sorry\)/)
  expect(out.files.get('lemmas.mmd') ?? '').toMatch(/class n0 sorry/)
  expect(out.files.get('proof.mmd') ?? '').toMatch(/Unproven gap \(sorry\)/)
  expect(out.files.get('proof.mmd') ?? '').toMatch(/class b0 sorry/)
  expect(out.files.get('proof.mmd') ?? '').not.toMatch(/class b0 closed/)
})

test('checkLeanView strictly validates exports and return types', () => {
  expect(() => checkLeanView({ bogus: 1 }, inspect)).toThrow(/does not read/)
  expect(() => checkLeanView({ title: 42 }, inspect)).toThrow(/title must be/)
  expect(() => checkLeanView({ title: { extra: 'x' } }, inspect)).toThrow(/unknown keys/)
  expect(() => checkLeanView({ lemma: 'not-a-fn' }, inspect)).toThrow(/lemma must be a function/)

  const badLemma = checkLeanView({ lemma: () => '' }, inspect)
  expect(() => compileLean(richFacts(), { view: badLemma })).toThrow(/lemma\(\) returned/)

  const badBranchKey = checkLeanView({ branch: () => ({ label: 'ok', color: 'green' }) }, inspect)
  expect(() => compileLean(richFacts(), { view: badBranchKey })).toThrow(/unknown keys/)

  const badCase = checkLeanView({ caseLabel: () => 'NaN' }, inspect)
  expect(() => compileLean(richFacts(), { view: badCase })).toThrow(/caseLabel\(\) returned/)
})
