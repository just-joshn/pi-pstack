import { describe, expect, test } from 'vitest'
import { buildReport } from '../../../skills/statechart/scripts/lean/backends/report.ts'
import type { Facts } from '../../../skills/statechart/scripts/lean/ir.ts'
import { attribute } from '../../../skills/statechart/scripts/lean/passes/attribute.ts'
import { buildBlocks } from '../../../skills/statechart/scripts/lean/passes/blocks.ts'
import { budgetBlocks, budgetLemmas } from '../../../skills/statechart/scripts/lean/passes/budget.ts'
import { contract } from '../../../skills/statechart/scripts/lean/passes/contract.ts'
import { foldSiblings } from '../../../skills/statechart/scripts/lean/passes/fold.ts'
import { inlineBlocks } from '../../../skills/statechart/scripts/lean/passes/inline.ts'
import { markBlocks } from '../../../skills/statechart/scripts/lean/passes/mark.ts'
import { analyzeTrust } from '../../../skills/statechart/scripts/lean/passes/trust.ts'
import { loadFacts } from './lean-fixtures.ts'

const CUT = 3
const HIDDEN_BY_VIEW = 2
const REDUCED = 2
const HIDDEN_BLOCKS = 2

const parts = (name: string, facts: Facts = loadFacts(name)) => {
  const { script } = facts
  if (!script) throw new Error(`${name} has no script`)
  const graph = contract(facts)
  const trust = analyzeTrust(graph)
  const tree = attribute(script)
  const marked = markBlocks({ roots: buildBlocks(tree), script, tree, facts, trust })
  const roots = foldSiblings({ roots: inlineBlocks({ roots: marked, script }), script })
  return {
    facts,
    graph,
    trust,
    script,
    tree,
    budgetedLemmas: budgetLemmas({ graph, trust }),
    budgetedBlocks: budgetBlocks({ roots }),
    verdict: { clean: true, reasons: [] }
  }
}

describe('buildReport summary line', () => {
  test('lists what the view hid and what the budgets cut or summarized', () => {
    const base = parts('Clean')
    const report = buildReport({
      ...base,
      graph: { ...base.graph, reducedEdges: REDUCED },
      budgetedLemmas: { ...base.budgetedLemmas, cut: CUT },
      budgetedBlocks: { ...base.budgetedBlocks, hiddenBlocks: HIDDEN_BLOCKS },
      hiddenByView: HIDDEN_BY_VIEW,
      tree: { ...base.tree, notes: ['A note.'] }
    })
    expect(report).toMatch(/view hides 2 supporting lemmas/)
    expect(report).toMatch(/3 cut by budget/)
    expect(report).toMatch(/2 transitive edges reduced/)
    expect(report).toMatch(/Proof blocks: \d+ drawn of \d+ · 2 summarized by budget/)
    expect(report).toMatch(/## Notes\n- A note\./)
  })

  test('uses singular wording and the package line when they apply', () => {
    const base = parts('Clean', { ...loadFacts('Clean'), package: 'pkg' })
    const report = buildReport({
      ...base,
      graph: { ...base.graph, reducedEdges: 1 },
      hiddenByView: 1
    })
    expect(report).toMatch(/File: `Clean\.lean` · Module: `Clean` · Package: `pkg` · Lean: `v4\.34\.1`/)
    expect(report).toMatch(/view hides 1 supporting lemma ·/)
    expect(report).toMatch(/1 transitive edge reduced/)
  })

  test('says the proof chart covers only tactic sub-proofs for a partial script', () => {
    const base = parts('Clean')
    const partial = buildReport({ ...base, script: { ...base.script, partial: true } })
    expect(partial).toMatch(/Note: proof\.mmd covers only the tactic sub-proofs/)
    expect(buildReport(base)).not.toMatch(/Note: proof\.mmd/)
  })

  test('keeps the File metadata sensible for relative parent paths, absolute paths, and reportFile overrides', () => {
    const base = parts('Clean')
    expect(buildReport({ ...base, facts: { ...base.facts, file: '../../../work/Clean.lean' } })).toMatch(
      /File: `Clean\.lean` · Module: `Clean`/
    )
    expect(buildReport({ ...base, facts: { ...base.facts, file: '/Users/dev/work/Clean.lean' } })).toMatch(
      /File: `Clean\.lean` · Module: `Clean`/
    )
    expect(
      buildReport({
        ...base,
        facts: { ...base.facts, file: '../Pkg/Clean.lean' },
        reportFile: 'Pkg/Clean.lean'
      })
    ).toMatch(/File: `Pkg\/Clean\.lean` · Module: `Clean`/)
  })
})

describe('buildReport sections', () => {
  test('names doubt paths, using the raw name for a lemma the graph does not hold', () => {
    const base = parts('WithSorry')
    const [first] = base.trust.paths
    if (!first) throw new Error('expected a doubt path')
    const trust = { ...base.trust, paths: [{ ...first, path: [...first.path, 'Ghost.lemma'] }] }
    const report = buildReport({ ...base, trust, verdict: { clean: false, reasons: ['1 unproven path'] } })
    expect(report).toMatch(/Audit findings: 1 unproven path\./)
    expect(report).toMatch(/## Doubt paths\n1\. unproven gap \(sorry\) in .* -> Ghost\.lemma/)
    expect(report).toMatch(/- `sorryAx` \(unproven gap \(sorry\)\)/)
  })

  test('reports the target messages with their positions', () => {
    const report = buildReport(parts('WithSorry'))
    expect(report).toMatch(/## Messages\n- warning at \d+:\d+: /)
  })

  test('lists no axioms and no goals when there are none to list', () => {
    const base = parts('Clean', { ...loadFacts('Clean'), axioms: [] })
    const report = buildReport({ ...base, script: undefined, budgetedBlocks: undefined })
    expect(report).toMatch(/## Axioms\nNone\./)
    expect(report).toMatch(/resting on no axioms/)
    expect(report).not.toMatch(/## Goals/)
  })

  test('shows a goal without hypotheses or a closer, and skips steps and goals it cannot find', () => {
    const base = parts('Clean')
    const goals = base.script.goals.map((g) => ({ ...g, closedBy: undefined, hyps: [] }))
    const steps = base.script.steps.slice(1)
    const report = buildReport({ ...base, script: { ...base.script, goals, steps } })
    expect(report).toMatch(/\*\*root\*\* \(clean, assigned\)\n {2}`⊢ /)
    expect(report).toMatch(/## Goals/)
  })
})
