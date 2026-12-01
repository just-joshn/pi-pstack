import { expect, test } from 'vitest'
import { buildProofChart } from '../../../src/skills/statechart/scripts/lean/backends/proof-chart.ts'
import { renderFlow } from '../../../src/skills/statechart/scripts/lean/backends/mermaid.ts'
import {
  type Decl,
  type Event,
  type Facts,
  FORMAT_VERSION,
  type Goal,
  type Script,
  type Step,
  SUPPORTED_LEAN
} from '../../../src/skills/statechart/scripts/lean/ir.ts'
import { attribute } from '../../../src/skills/statechart/scripts/lean/passes/attribute.ts'
import { buildBlocks } from '../../../src/skills/statechart/scripts/lean/passes/blocks.ts'
import { budgetBlocks } from '../../../src/skills/statechart/scripts/lean/passes/budget.ts'
import { checkTree } from '../../../src/skills/statechart/scripts/lean/passes/check.ts'
import { contract } from '../../../src/skills/statechart/scripts/lean/passes/contract.ts'
import { foldSiblings } from '../../../src/skills/statechart/scripts/lean/passes/fold.ts'
import { inlineBlocks } from '../../../src/skills/statechart/scripts/lean/passes/inline.ts'
import { markBlocks } from '../../../src/skills/statechart/scripts/lean/passes/mark.ts'
import { analyzeTrust } from '../../../src/skills/statechart/scripts/lean/passes/trust.ts'
import { compileLean } from '../../../src/skills/statechart/scripts/lean/pipeline.ts'
import { at, n3, n4, n5, n6, n7, n8, n9 } from './lean-helpers.ts'

const goal = (id: number, overrides: Partial<Goal> = {}): Goal => ({
  id,
  tag: undefined,
  hyps: [],
  target: `P ${id}`,
  final: 'assigned',
  closedBy: 'proof',
  ...overrides
})

const step = (id: number, text: string, overrides: Partial<Step> = {}): Step => ({
  id,
  kind: 'Lean.Parser.Tactic.tactic',
  text,
  span: { line: id + 1, column: 2, endLine: id + 1, endColumn: 2 + text.length },
  names: [],
  ...overrides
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

const baseFacts = (script: Script, overrides: Partial<Facts> = {}): Facts => ({
  format: FORMAT_VERSION,
  lean: SUPPORTED_LEAN,
  file: 'T.lean',
  module: 'T',
  package: 'pkg',
  target: 'T.thm',
  targetSpan: { line: 1, column: 0, endLine: 20, endColumn: 1 },
  axioms: [],
  decls: [
    {
      name: 'T.thm',
      userName: 'T.thm',
      kind: 'theorem',
      visible: true,
      isUserDef: false,
      module: 'T',
      line: 1,
      doc: undefined,
      statement: 'True',
      group: ['T.thm'],
      uses: [],
      sorries: []
    }
  ],
  outside: [],
  script,
  messages: [],
  ...overrides
})

test('blocks collapses linear chains and splits on branches', () => {
  const script: Script = {
    bodyText: 'by intro a; intro b; constructor; exact h1; exact h2',
    roots: [{ goal: 0, where: 'body' }],
    goals: [goal(0), goal(1), goal(2), goal(n3, { tag: 'left' }), goal(n4, { tag: 'right' })],
    hyps: [],
    steps: [step(0, 'intro a'), step(1, 'intro b'), step(2, 'constructor'), step(n3, 'exact h1'), step(n4, 'exact h2')],
    events: [
      ev(0, { before: [0], after: [1], assigned: [0], declared: [1], reach: [[0, [1]]] }),
      ev(1, { before: [1], after: [2], assigned: [1], declared: [2], reach: [[1, [2]]] }),
      ev(2, { before: [2], after: [n3, n4], assigned: [2], declared: [n3, n4], reach: [[2, [n3, n4]]] }),
      ev(n3, { before: [n3], after: [], assigned: [n3], reach: [[n3, []]] }),
      ev(n4, { before: [n4], after: [], assigned: [n4], reach: [[n4, []]] })
    ]
  }

  const tree = attribute(script)
  checkTree({ script, tree })
  const roots = buildBlocks(tree)
  expect(roots.length).toBe(1)
  expect(at(roots, 0).block.steps).toStrictEqual([0, 1, 2])
  expect(at(roots, 0).block.into.length).toBe(2)
  expect(at(at(roots, 0).block.into, 0).steps).toStrictEqual([n3])
  expect(at(at(roots, 0).block.into, 1).steps).toStrictEqual([n4])
})

const cleanScriptT113: Script = {
  bodyText: 'by have h := by decide; exact h',
  roots: [{ goal: 0, where: 'body' }],
  goals: [goal(0), goal(1), goal(2)],
  hyps: [],
  steps: [
    step(0, 'have h := by decide', { span: { line: 2, column: 2, endLine: 2, endColumn: 21 } }),
    step(1, 'decide', { span: { line: 2, column: 15, endLine: 2, endColumn: 21 } }),
    step(2, 'exact h', { span: { line: n3, column: 2, endLine: n3, endColumn: n9 } })
  ],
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

const sorryScriptT113: Script = {
  ...cleanScriptT113,
  goals: [goal(0), goal(1, { closedBy: 'sorry' }), goal(2)],
  steps: [
    step(0, 'have h := by sorry', { span: { line: 2, column: 2, endLine: 2, endColumn: 20 } }),
    step(1, 'sorry', { span: { line: 2, column: 15, endLine: 2, endColumn: 20 } }),
    step(2, 'exact h', { span: { line: n3, column: 2, endLine: n3, endColumn: n9 } })
  ]
}

test('inline folds clean 1-step spawned sub-proofs and refuses marked sub-proofs', () => {
  const factsClean = baseFacts(cleanScriptT113)
  const graph = contract(factsClean)
  const trust = analyzeTrust(graph)
  const tree = attribute(cleanScriptT113)
  const marked = markBlocks({
    roots: buildBlocks(tree),
    script: cleanScriptT113,
    tree,
    facts: factsClean,
    trust
  })
  const inlined = inlineBlocks({ roots: marked, script: cleanScriptT113 })

  expect(at(inlined, 0).block.into.length).toBe(0)
  expect(at(inlined, 0).block.steps).toStrictEqual([0, 2])
  expect(at(inlined, 0).block.inlined.get(0)).toStrictEqual(['decide'])

  const factsSorry = baseFacts(sorryScriptT113, {
    axioms: ['sorryAx'],
    decls: [
      {
        ...at(factsClean.decls, 0),
        uses: ['sorryAx'],
        sorries: [{ synthetic: false, at: { line: 2, column: 15 } }]
      }
    ],
    outside: [{ name: 'sorryAx', kind: 'axiom', home: 'Init.Prelude', axioms: ['sorryAx'] }]
  })
  const treeS = attribute(sorryScriptT113)
  const markedS = markBlocks({
    roots: buildBlocks(treeS),
    script: sorryScriptT113,
    tree: treeS,
    facts: factsSorry,
    trust: analyzeTrust(contract(factsSorry))
  })
  const inlinedS = inlineBlocks({ roots: markedS, script: sorryScriptT113 })
  expect(at(inlinedS, 0).block.into.length).toBe(2)
  expect(at(at(inlinedS, 0).block.into, 0).marks.has('sorry')).toBeTruthy()
})

const scriptT190: Script = {
  bodyText: 'by apply helper; omega',
  roots: [{ goal: 0, where: 'body' }],
  goals: [goal(0), goal(1, { final: 'assigned', closedBy: 'error' })],
  hyps: [],
  steps: [
    step(0, 'apply helper', {
      span: { line: 2, column: 2, endLine: 2, endColumn: 14 },
      names: ['T.helper']
    }),
    step(1, 'omega', {
      span: { line: n3, column: 2, endLine: n3, endColumn: n7 }
    })
  ],
  events: [
    ev(0, { before: [0], after: [1], assigned: [0], declared: [1], reach: [[0, [1]]] }),
    ev(1, { before: [1], after: [1], assigned: [] })
  ]
}

test('mark recovers dropped failing no-change step as errorLabel and marks restsOn from trust', () => {
  const facts = baseFacts(scriptT190, {
    axioms: ['sorryAx'],
    decls: [
      {
        name: 'T.thm',
        userName: 'T.thm',
        kind: 'theorem',
        visible: true,
        isUserDef: false,
        module: 'T',
        line: 1,
        doc: undefined,
        statement: 'False',
        group: ['T.thm'],
        uses: ['T.helper', 'sorryAx'],
        sorries: [{ synthetic: true, at: { line: n3, column: 2 } }]
      },
      {
        name: 'T.helper',
        userName: 'T.helper',
        kind: 'theorem',
        visible: true,
        isUserDef: false,
        module: 'T',
        line: 10,
        doc: undefined,
        statement: 'False',
        group: ['T.helper'],
        uses: ['sorryAx'],
        sorries: [{ synthetic: false, at: { line: 11, column: 2 } }]
      }
    ],
    outside: [{ name: 'sorryAx', kind: 'axiom', home: 'Init.Prelude', axioms: ['sorryAx'] }],
    messages: [{ severity: 'error', at: { line: n3, column: 2 }, text: 'omega could not prove the goal' }]
  })

  const out = compileLean(facts)
  expect(out.exit).toBe(1)
  const mmd = out.files.get('proof.mmd') ?? ''
  expect(mmd).toMatch(/Failing step: omega/)
  expect(mmd).toMatch(/class b0 error/)

  const outTactics = compileLean(facts, { tactics: true })
  expect(outTactics.files.get('proof.mmd') ?? '').toMatch(/error: omega/)
})

const twoDistinctT256: Script = {
  bodyText: 'by cases x <;> simp',
  roots: [{ goal: 0, where: 'body' }],
  goals: [
    goal(0),
    goal(1, { tag: 'a', target: 'P 1' }),
    goal(2, { tag: 'b', target: 'P 2' }),
    goal(n3, { tag: 'c', target: 'P 3', closedBy: 'sorry' })
  ],
  hyps: [],
  steps: [
    step(0, 'cases x'),
    step(1, 'simp', { span: { line: n3, column: 2, endLine: n3, endColumn: n6 } }),
    step(2, 'simp', { span: { line: n4, column: 2, endLine: n4, endColumn: n6 } }),
    step(n3, 'sorry', { span: { line: n5, column: 2, endLine: n5, endColumn: n7 } })
  ],
  events: [
    ev(0, {
      before: [0],
      after: [1, 2, n3],
      assigned: [0],
      declared: [1, 2, n3],
      reach: [[0, [1, 2, n3]]]
    }),
    ev(1, { before: [1], after: [], assigned: [1], reach: [[1, []]] }),
    ev(2, { before: [2], after: [], assigned: [2], reach: [[2, []]] }),
    ev(n3, { before: [n3], after: [], assigned: [n3], reach: [[n3, []]] })
  ]
}

const threeDistinctT256: Script = {
  bodyText: 'by cases c <;> simp',
  roots: [{ goal: 0, where: 'body' }],
  goals: [
    goal(0, { target: 'score c = 1' }),
    goal(1, { tag: 'red', target: 'score red = 1' }),
    goal(2, { tag: 'green', target: 'score green = 1' }),
    goal(n3, { tag: 'blue', target: 'score blue = 1' })
  ],
  hyps: [],
  steps: [step(0, 'cases c'), step(1, 'simp'), step(2, 'simp'), step(n3, 'simp')],
  events: [
    ev(0, {
      before: [0],
      after: [1, 2, n3],
      assigned: [0],
      declared: [1, 2, n3],
      reach: [[0, [1, 2, n3]]]
    }),
    ev(1, { before: [1], after: [], assigned: [1], reach: [[1, []]] }),
    ev(2, { before: [2], after: [], assigned: [2], reach: [[2, []]] }),
    ev(n3, { before: [n3], after: [], assigned: [n3], reach: [[n3, []]] })
  ]
}

const twoIdenticalT256: Script = {
  bodyText: 'by constructor <;> rfl',
  roots: [{ goal: 0, where: 'body' }],
  goals: [
    goal(0, { target: 'True ∧ True' }),
    goal(1, { tag: 'left', target: 'True' }),
    goal(2, { tag: 'right', target: 'True' })
  ],
  hyps: [],
  steps: [step(0, 'constructor'), step(1, 'rfl'), step(2, 'rfl')],
  events: [
    ev(0, {
      before: [0],
      after: [1, 2],
      assigned: [0],
      declared: [1, 2],
      reach: [[0, [1, 2]]]
    }),
    ev(1, { before: [1], after: [], assigned: [1], reach: [[1, []]] }),
    ev(2, { before: [2], after: [], assigned: [2], reach: [[2, []]] })
  ]
}

test('fold keeps 2 distinct-goal branches separate, folds 3+ distinct-goal branches without false claims, and folds 2 identical-goal branches', () => {
  const facts2 = baseFacts(twoDistinctT256, {
    axioms: ['sorryAx'],
    decls: [
      {
        ...at(baseFacts(twoDistinctT256).decls, 0),
        uses: ['sorryAx'],
        sorries: [{ synthetic: false, at: { line: n5, column: 2 } }]
      }
    ],
    outside: [{ name: 'sorryAx', kind: 'axiom', home: 'Init.Prelude', axioms: ['sorryAx'] }]
  })
  const tree2 = attribute(twoDistinctT256)
  const folded2 = foldSiblings({
    roots: markBlocks({
      roots: buildBlocks(tree2),
      script: twoDistinctT256,
      tree: tree2,
      facts: facts2,
      trust: analyzeTrust(contract(facts2))
    }),
    script: twoDistinctT256
  })
  expect(at(folded2, 0).block.into.length).toBe(n3)
  expect(at(at(folded2, 0).block.into, 0).times).toBe(1)
  expect(at(at(folded2, 0).block.into, 1).times).toBe(1)
  expect(at(at(folded2, 0).block.into, 2).marks.has('sorry')).toBeTruthy()

  const out3 = compileLean(baseFacts(threeDistinctT256))
  const mmd3 = out3.files.get('proof.mmd') ?? ''
  expect(mmd3).toMatch(/×3 \(red, green, blue\)/)
  expect(mmd3).not.toMatch(/score red = 1/)
  expect(out3.report).toMatch(/score red = 1/)
  expect(out3.report).toMatch(/score green = 1/)
  expect(out3.report).toMatch(/score blue = 1/)

  const outSame = compileLean(baseFacts(twoIdenticalT256))
  const mmdSame = outSame.files.get('proof.mmd') ?? ''
  expect(mmdSame).toMatch(/×2 \(left, right\)/)
  expect(mmdSame).toMatch(/True/)
  expect(outSame.report).toMatch(/root\.0\[1\]/)
  expect(outSame.report).toMatch(/root\.0\[2\]/)
})

const sorryFactsFor = (script: Script): Facts => {
  return baseFacts(script, {
    axioms: ['sorryAx'],
    decls: [
      {
        ...at(baseFacts(script).decls, 0),
        uses: ['sorryAx'],
        sorries: [{ synthetic: false, at: undefined }]
      }
    ],
    outside: [{ name: 'sorryAx', kind: 'axiom', home: 'Init.Prelude', axioms: ['sorryAx'] }]
  })
}

const budgetFixture = () => {
  const goals: Goal[] = [goal(0)]
  const steps: Step[] = [step(0, 'split_root')]
  const rootChildren: number[] = []
  const events: Event[] = []
  let gid = 1
  let sid = 1
  for (let b = 0; b < n3; b++) {
    const branchId = gid++
    goals.push(goal(branchId, { tag: `branch_${b}` }))
    rootChildren.push(branchId)
    const bStep = sid++
    steps.push(step(bStep, `split_${b}`))
    const leaf1 = gid++
    const leaf2 = gid++
    goals.push(goal(leaf1, { closedBy: b === 2 ? 'sorry' : 'proof' }))
    goals.push(goal(leaf2))
    const l1Step = sid++
    const l2Step = sid++
    steps.push(step(l1Step, b === 2 ? 'sorry' : `leaf_${b}_1`))
    steps.push(step(l2Step, `leaf_${b}_2`))
    events.push(
      ev(bStep, {
        before: [branchId],
        after: [leaf1, leaf2],
        assigned: [branchId],
        declared: [leaf1, leaf2],
        reach: [[branchId, [leaf1, leaf2]]]
      })
    )
    events.push(ev(l1Step, { before: [leaf1], after: [], assigned: [leaf1], reach: [[leaf1, []]] }))
    events.push(ev(l2Step, { before: [leaf2], after: [], assigned: [leaf2], reach: [[leaf2, []]] }))
  }
  events.unshift(
    ev(0, {
      before: [0],
      after: rootChildren,
      assigned: [0],
      declared: rootChildren,
      reach: [[0, rootChildren]]
    })
  )

  const script: Script = {
    bodyText: 'by ...',
    roots: [{ goal: 0, where: 'body' }],
    goals,
    hyps: [],
    steps,
    events
  }
  const facts = sorryFactsFor(script)

  return { script, facts }
}

test('budgetBlocks summarizes largest clean subtrees and preserves all marked blocks', () => {
  const { script, facts } = budgetFixture()
  const graph = contract(facts)
  const tree = attribute(script)
  const marked = markBlocks({
    roots: buildBlocks(tree),
    script,
    tree,
    facts,
    trust: analyzeTrust(graph)
  })
  const folded = foldSiblings({ roots: marked, script })
  const budgeted = budgetBlocks({ roots: folded, limit: n6 })

  expect(budgeted.totalBlocks).toBe(10)
  expect(budgeted.shownBlocks <= n6).toBeTruthy()
  expect(budgeted.hiddenBlocks > 0).toBeTruthy()
  const mmd = renderFlow(buildProofChart({ budgeted, script, facts, graph }))
  expect(mmd).toMatch(/all proven/)
  expect(mmd).toMatch(/sorry/)
})

test('errors outside targetSpan do not fail a clean theorem', () => {
  const script: Script = {
    bodyText: 'by rfl',
    roots: [{ goal: 0, where: 'body' }],
    goals: [goal(0)],
    hyps: [],
    steps: [step(0, 'rfl', { span: { line: 2, column: 2, endLine: 2, endColumn: n5 } })],
    events: [ev(0, { before: [0], after: [], assigned: [0], reach: [[0, []]] })]
  }
  const facts = baseFacts(script, {
    targetSpan: { line: 1, column: 0, endLine: n3, endColumn: 0 },
    messages: [{ severity: 'error', at: { line: 50, column: 2 }, text: 'unrelated theorem failed' }]
  })
  const out = compileLean(facts)
  expect(out.exit).toBe(0)
  expect(out.report).toMatch(/Clean\. Closed proof/)
  expect(out.report).not.toMatch(/unrelated theorem failed/)
})

const tacticsDecls: Decl[] = [
  {
    name: 'T.thm',
    userName: 'T.thm',
    kind: 'theorem',
    visible: true,
    isUserDef: false,
    module: 'T',
    line: 1,
    doc: undefined,
    statement: 'True',
    group: ['T.thm'],
    uses: ['T.midA', 'T.midB'],
    sorries: []
  },
  {
    name: 'T.midA',
    userName: 'T.midA',
    kind: 'theorem',
    visible: true,
    isUserDef: false,
    module: 'T',
    line: 2,
    doc: undefined,
    statement: 'True',
    group: ['T.midA'],
    uses: ['T.gap'],
    sorries: []
  },
  {
    name: 'T.midB',
    userName: 'T.midB',
    kind: 'theorem',
    visible: true,
    isUserDef: false,
    module: 'T',
    line: n3,
    doc: undefined,
    statement: 'True',
    group: ['T.midB'],
    uses: ['T.gap'],
    sorries: []
  },
  {
    name: 'T.gap',
    userName: 'T.gap',
    kind: 'theorem',
    visible: true,
    isUserDef: false,
    module: 'T',
    line: n4,
    doc: undefined,
    statement: 'True',
    group: ['T.gap'],
    uses: ['sorryAx'],
    sorries: [{ synthetic: false, at: { line: n4, column: 2 } }]
  }
]

const tacticsFixture = () => {
  const script: Script = {
    bodyText: 'by exact midB',
    roots: [{ goal: 0, where: 'body' }],
    goals: [goal(0)],
    hyps: [],
    steps: [step(0, 'exact midB', { names: ['T.midB'] })],
    events: [ev(0, { before: [0], after: [], assigned: [0], reach: [[0, []]] })]
  }
  const facts = baseFacts(script, {
    axioms: ['sorryAx'],
    decls: tacticsDecls,
    outside: [{ name: 'sorryAx', kind: 'axiom', home: 'Init.Prelude', axioms: ['sorryAx'] }]
  })
  return { facts }
}

test('tactics mode preserves unproven badges and lemma chart styles all trust.below lemmas', () => {
  const { facts } = tacticsFixture()

  const outTactics = compileLean(facts, { tactics: true })
  expect(outTactics.exit).toBe(1)
  expect(outTactics.files.get('proof.mmd') ?? '').toMatch(/exact midB/)
  expect(outTactics.files.get('proof.mmd') ?? '').toMatch(/Depends on unproven gap/)

  const lemmasMmd = outTactics.files.get('lemmas.mmd') ?? ''
  const doubtClasses = [...lemmasMmd.matchAll(/^ {2}class n\d+ doubtPath$/gm)]
  expect(doubtClasses.length).toBe(2)
})

const scriptT561: Script = {
  bodyText: 'by split3',
  roots: [{ goal: 0, where: 'body' }],
  hyps: [],
  goals: [
    goal(0, { target: 'TopGoal' }),
    goal(1, { tag: 'c1', target: 'Mid1' }),
    goal(2, { tag: 'c2', target: 'Mid2' }),
    goal(n3, { tag: 'c3', target: 'Mid3' }),
    goal(n4, { tag: 'l1', target: 'Leaf1' }),
    goal(n5, { tag: 'r1', target: 'Right1' }),
    goal(n6, { tag: 'l2', target: 'Leaf2' }),
    goal(n7, { tag: 'r2', target: 'Right2' }),
    goal(n8, { tag: 'l3', target: 'Leaf3' }),
    goal(n9, { tag: 'r3', target: 'Right3' })
  ],
  steps: [
    step(0, 'split3'),
    step(1, 'split2', { names: ['T.common', 'T.onlyA'] }),
    step(2, 'split2', { names: ['T.common', 'T.onlyB'] }),
    step(n3, 'split2', { names: ['T.common', 'T.onlyC'] }),
    step(n4, 'rfl'),
    step(n5, 'trivial'),
    step(n6, 'rfl'),
    step(n7, 'trivial'),
    step(n8, 'rfl'),
    step(n9, 'trivial')
  ],
  events: [
    ev(0, {
      before: [0],
      after: [1, 2, n3],
      assigned: [0],
      declared: [1, 2, n3],
      reach: [[0, [1, 2, n3]]]
    }),
    ev(1, {
      before: [1, 2, n3],
      after: [n4, n5, 2, n3],
      assigned: [1],
      declared: [n4, n5],
      reach: [[1, [n4, n5]]]
    }),
    ev(n4, { before: [n4, n5, 2, n3], after: [n5, 2, n3], assigned: [n4], reach: [[n4, []]] }),
    ev(n5, { before: [n5, 2, n3], after: [2, n3], assigned: [n5], reach: [[n5, []]] }),
    ev(2, {
      before: [2, n3],
      after: [n6, n7, n3],
      assigned: [2],
      declared: [n6, n7],
      reach: [[2, [n6, n7]]]
    }),
    ev(n6, { before: [n6, n7, n3], after: [n7, n3], assigned: [n6], reach: [[n6, []]] }),
    ev(n7, { before: [n7, n3], after: [n3], assigned: [n7], reach: [[n7, []]] }),
    ev(n3, {
      before: [n3],
      after: [n8, n9],
      assigned: [n3],
      declared: [n8, n9],
      reach: [[n3, [n8, n9]]]
    }),
    ev(n8, { before: [n8, n9], after: [n9], assigned: [n8], reach: [[n8, []]] }),
    ev(n9, { before: [n9], after: [], assigned: [n9], reach: [[n9, []]] })
  ]
}

test('fold preserves nested child goals in report.md and intersects lemmas on different-goal folds', () => {
  const facts = baseFacts(scriptT561, {
    target: 'T.nested',
    decls: [
      {
        name: 'T.nested',
        userName: 'T.nested',
        kind: 'theorem',
        visible: true,
        isUserDef: false,
        module: 'T',
        line: 1,
        doc: undefined,
        statement: 'True',
        group: ['T.nested'],
        uses: ['T.common', 'T.onlyA', 'T.onlyB', 'T.onlyC'],
        sorries: []
      },
      ...['T.common', 'T.onlyA', 'T.onlyB', 'T.onlyC'].map(
        (name, i): Decl => ({
          name,
          userName: name,
          kind: 'theorem',
          visible: true,
          isUserDef: false,
          module: 'T',
          line: i + 2,
          doc: undefined,
          statement: 'True',
          group: [name],
          uses: [],
          sorries: []
        })
      )
    ]
  })

  const out = compileLean(facts)
  expect(out.exit).toBe(0)
  const proofMmd = out.files.get('proof.mmd') ?? ''
  expect(proofMmd).toMatch(/×3 \(c1, c2, c3\)/)
  expect(proofMmd).toMatch(/uses common/)
  expect(proofMmd).not.toMatch(/onlyA|onlyB|onlyC/)
  expect(proofMmd).not.toMatch(/Mid1|Leaf1|Right1/)
  for (const target of ['TopGoal', 'Mid1', 'Mid2', 'Mid3', 'Leaf1', 'Right1', 'Leaf2', 'Right2', 'Leaf3', 'Right3']) {
    expect(out.report).toMatch(new RegExp(`⊢ ${target}`))
  }
})
