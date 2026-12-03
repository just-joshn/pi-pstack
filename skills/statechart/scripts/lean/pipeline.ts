import { buildLemmaChart } from './backends/lemma-chart.ts'
import { renderFlow } from './backends/mermaid.ts'
import { buildProofChart } from './backends/proof-chart.ts'
import { buildReport } from './backends/report.ts'
import {
  type BudgetedBlocks,
  type CheckedLeanView,
  type CompileOutput,
  type Drawn,
  type Facts,
  type LeanCompileOptions,
  type LemmaGraph,
  type ProofTree,
  type RootDrawn,
  type Script,
  spanContainsPlace,
  type Trust,
  type Verdict
} from './ir.ts'
import { attribute } from './passes/attribute.ts'
import { buildBlocks } from './passes/blocks.ts'
import { budgetBlocks, budgetLemmas } from './passes/budget.ts'
import { checkAxioms, checkTree } from './passes/check.ts'
import { contract } from './passes/contract.ts'
import { foldSiblings } from './passes/fold.ts'
import { inlineBlocks } from './passes/inline.ts'
import { analyzeProofMarks } from './passes/mark.ts'
import { reduceLemmas } from './passes/reduce.ts'
import { analyzeTrust } from './passes/trust.ts'
import { applyLemmaView } from './passes/view-lemmas.ts'

type ProofMark = 'open' | 'sorry' | 'error' | 'restsOn'

const PROOF_FINDINGS: readonly ProofMark[] = ['open', 'sorry', 'error', 'restsOn']

function hasMarkInBlock(block: Drawn, mark: ProofMark): boolean {
  if (block.marks.has(mark)) return true
  return block.into.some((child) => hasMarkInBlock(child, mark))
}

type ProofStage = {
  tree: ProofTree
  allBlocks: RootDrawn[]
  budgeted: BudgetedBlocks
  proofMmd: string
  hasOpenGoals: boolean
  hasProofFindings: boolean
}

type ProofInput = {
  facts: Facts
  script: Script
  contracted: LemmaGraph
  initialTrust: Trust
  targetHasDoubt: boolean
  hasErrors: boolean
  tactics: boolean
  view: CheckedLeanView | undefined
}

function compileProof(input: ProofInput): ProofStage {
  const { facts, script, view } = input
  const tree = attribute(script)
  checkTree({ script, tree })
  const marked = analyzeProofMarks({
    roots: buildBlocks(tree),
    script,
    tree,
    facts,
    trust: input.initialTrust
  })
  const inlined = inlineBlocks({ roots: marked.roots, script })
  const allBlocks = foldSiblings({ roots: inlined, script })
  const budgeted = budgetBlocks({ roots: allBlocks })

  const roots = budgeted.roots
  const hasOpenGoals = roots.some((r) => hasMarkInBlock(r.block, 'open'))
  const hasProofFindings = roots.some((r) => PROOF_FINDINGS.some((mark) => hasMarkInBlock(r.block, mark)))
  const targetClean = !input.targetHasDoubt && !input.hasErrors && !hasOpenGoals && !hasProofFindings
  const proofFlow = buildProofChart({
    budgeted,
    script,
    facts,
    graph: input.contracted,
    targetClean,
    allowProven: !marked.unattributedDoubt,
    tactics: input.tactics,
    view
  })
  return { tree, allBlocks, budgeted, proofMmd: renderFlow(proofFlow), hasOpenGoals, hasProofFindings }
}

const verdictReasons = (input: {
  trust: Trust
  hasOpenGoals: boolean
  hasErrors: boolean
  hasProofFindings: boolean
}) => {
  const reasons: string[] = []
  const paths = input.trust.paths.length
  if (paths > 0) reasons.push(`${paths} unproven ${paths === 1 ? 'path' : 'paths'}`)
  if (input.hasOpenGoals) reasons.push('open goals')
  if (input.hasErrors) reasons.push('failing steps')
  if (input.hasProofFindings && reasons.length === 0) reasons.push('unproven proof steps')
  return reasons
}

function compileLemmas(facts: Facts, view: CheckedLeanView | undefined) {
  const contracted = contract(facts)
  checkAxioms({ facts, graph: contracted })
  const initialTrust = analyzeTrust(contracted)

  const applied = applyLemmaView({ graph: contracted, trust: initialTrust, view })
  if (applied.hiddenCount > 0) checkAxioms({ facts, graph: applied.graph })
  const trust = applied.hiddenCount > 0 ? analyzeTrust(applied.graph) : initialTrust

  const reduced = reduceLemmas({ graph: applied.graph, trust })
  checkAxioms({ facts, graph: reduced })
  const budgetedLemmas = budgetLemmas({ graph: reduced, trust })

  const lemmaFlow = buildLemmaChart({
    budgeted: budgetedLemmas,
    trust,
    facts,
    hiddenByView: applied.hiddenCount,
    view,
    viewLabels: applied.labels,
    viewGroups: applied.groups
  })
  return { contracted, initialTrust, trust, reduced, budgetedLemmas, lemmaFlow, hiddenByView: applied.hiddenCount }
}

export function compileLean(facts: Facts, options: LeanCompileOptions = {}): CompileOutput {
  const { view, tactics = false, factsFile, reportFile } = options
  const { contracted, initialTrust, trust, reduced, budgetedLemmas, lemmaFlow, hiddenByView } = compileLemmas(
    facts,
    view
  )

  const hasErrors = facts.messages.some((m) => m.severity === 'error' && spanContainsPlace(facts.targetSpan, m.at))
  const targetHasDoubt = trust.paths.length > 0 || (trust.below.get(facts.target)?.length ?? 0) > 0
  const { script } = facts
  const proof =
    script && script.roots.length > 0 && script.steps.length > 0
      ? compileProof({ facts, script, contracted, initialTrust, targetHasDoubt, hasErrors, tactics, view })
      : undefined
  const hasOpenGoals = proof?.hasOpenGoals ?? false
  const hasProofFindings = proof?.hasProofFindings ?? false

  const verdict: Verdict = {
    clean: !targetHasDoubt && !hasErrors && !hasOpenGoals && !hasProofFindings,
    reasons: verdictReasons({ trust, hasOpenGoals, hasErrors, hasProofFindings })
  }

  const report = buildReport({
    facts,
    reportFile,
    graph: reduced,
    budgetedLemmas,
    trust,
    verdict,
    hiddenByView,
    script,
    tree: proof?.tree,
    allBlocks: proof?.allBlocks,
    budgetedBlocks: proof?.budgeted
  })

  const files = new Map<string, string>([
    ['report.md', report],
    ['lemmas.mmd', renderFlow(lemmaFlow)]
  ])
  if (proof) files.set('proof.mmd', proof.proofMmd)
  const publishedFacts = factsFile === undefined ? facts : { ...facts, file: factsFile }
  files.set('facts.json', JSON.stringify(publishedFacts, null, 2))

  return { report, files, exit: verdict.clean ? 0 : 1 }
}
