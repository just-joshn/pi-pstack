import {
  branchStatusOf,
  type BudgetedBlocks,
  type BudgetedLemmas,
  byText,
  type Drawn,
  type Facts,
  firstSentence,
  type FoldedEntry,
  formatDoubt,
  type Goal,
  type GoalId,
  humanCaseTag,
  isNativeAxiom,
  isStandardAxiom,
  type LemmaGraph,
  plural,
  type ProofTree,
  type RootDrawn,
  type Script,
  spanContainsPlace,
  type Step,
  type StepId,
  stripCasePrefix,
  type Trust,
  type Verdict
} from '../ir.ts'

type BlockReportEntry = {
  id: string
  block: Drawn
  entry: FoldedEntry
  caseTag: string | undefined
}

function collectAllEntries(
  block: Drawn,
  stableId: string,
  ancestorTags: readonly string[],
  out: BlockReportEntry[]
): void {
  const entries =
    block.foldedEntries.length > 0
      ? block.foldedEntries
      : [
          {
            entry: block.entry,
            last: block.last,
            tag: block.tags[0],
            steps: block.steps,
            inlined: block.inlined,
            errorLabel: block.errorLabel
          }
        ]

  for (const [idx, entry] of entries.entries()) {
    const id = entries.length > 1 ? `${stableId}[${idx + 1}]` : stableId
    const caseTag =
      entry.tag !== undefined ? humanCaseTag(stripCasePrefix({ rawTag: entry.tag, ancestorTags })) : undefined
    out.push({ id, block, entry, caseTag })
  }

  const primaryTag = block.tags[0]
  const nextAncestors = primaryTag !== undefined ? [...ancestorTags, primaryTag] : ancestorTags
  for (const [i, child] of block.into.entries()) {
    collectAllEntries(child, `${stableId}.${i}`, nextAncestors, out)
  }
}

const headerLines = (facts: Facts, verdict: Verdict): string[] => {
  const standardAxioms = facts.axioms.filter(isStandardAxiom).sort(byText)
  const axNote = standardAxioms.length > 0 ? `standard axioms at most (${standardAxioms.join(', ')})` : 'no axioms'
  return [
    `# ${facts.target}`,
    '',
    verdict.clean ? `Clean. Closed proof resting on ${axNote}.` : `Audit findings: ${verdict.reasons.join(', ')}.`
  ]
}

const baseName = (file: string): string => {
  const slash = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'))
  return slash === -1 ? file : file.slice(slash + 1)
}

const displayFile = (file: string): string => {
  if (file.startsWith('/') || file.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(file)) return baseName(file)
  if (file === '..' || file.startsWith('../') || file.startsWith('..\\')) return baseName(file)
  return file
}

const summaryLines = (input: {
  facts: Facts
  reportFile: string | undefined
  graph: LemmaGraph
  budgetedLemmas: BudgetedLemmas
  hiddenByView: number
  script: Script | undefined
  budgetedBlocks: BudgetedBlocks | undefined
}): string[] => {
  const { facts, reportFile, graph, budgetedLemmas, hiddenByView, script, budgetedBlocks } = input
  const meta = [
    `File: \`${reportFile ?? displayFile(facts.file)}\``,
    `Module: \`${facts.module}\``,
    ...(facts.package ? [`Package: \`${facts.package}\``] : []),
    `Lean: \`${facts.lean}\``
  ]
  const summary = [
    `Lemmas: ${budgetedLemmas.kept.size} drawn of ${budgetedLemmas.total}`,
    ...(hiddenByView > 0 ? [`view hides ${hiddenByView} supporting ${hiddenByView === 1 ? 'lemma' : 'lemmas'}`] : []),
    ...(budgetedLemmas.cut > 0 ? [`${budgetedLemmas.cut} cut by budget`] : []),
    ...(graph.reducedEdges > 0 ? [`${plural(graph.reducedEdges, 'transitive edge', 'transitive edges')} reduced`] : []),
    ...(budgetedBlocks
      ? [
          `Proof blocks: ${budgetedBlocks.shownBlocks} drawn of ${budgetedBlocks.totalBlocks}`,
          ...(budgetedBlocks.hiddenBlocks > 0 ? [`${budgetedBlocks.hiddenBlocks} summarized by budget`] : [])
        ]
      : [])
  ]
  const isPartial =
    script !== undefined &&
    (script.partial === true || (budgetedBlocks?.roots.some((r) => r.root.where === 'term') ?? false))
  return [
    '',
    meta.join(' · '),
    `${summary.join(' · ')}.`,
    ...(isPartial
      ? [
          'Note: proof.mmd covers only the tactic sub-proofs; term-mode parts of the theorem are omitted from the proof tree.'
        ]
      : [])
  ]
}

const doubtPathLines = (graph: LemmaGraph, trust: Trust): string[] => {
  if (trust.paths.length === 0) return []
  return [
    '',
    '## Doubt paths',
    ...trust.paths.map((entry, i) => {
      const chain = entry.path.map((n) => graph.lemmas.get(n)?.decl.userName ?? n).join(' -> ')
      return `${i + 1}. ${formatDoubt(entry.doubt)}: ${chain}`
    })
  ]
}

const axiomTag = (ax: string): string => {
  if (ax === 'sorryAx') return 'unproven gap (sorry)'
  if (isStandardAxiom(ax)) return 'standard'
  return isNativeAxiom(ax) ? 'unchecked native code' : 'custom axiom'
}

const axiomLines = (facts: Facts): string[] => [
  '',
  '## Axioms',
  ...(facts.axioms.length === 0
    ? ['None.']
    : [...facts.axioms].sort(byText).map((ax) => `- \`${ax}\` (${axiomTag(ax)})`))
]

const tacticsLine = (item: BlockReportEntry, stepById: ReadonlyMap<StepId, Step>): string[] => {
  const stepTexts = item.entry.steps.flatMap((sid) => {
    const s = stepById.get(sid)
    if (!s) return []
    const inl = item.entry.inlined.get(sid)?.filter((t) => !s.text.includes(t))
    return [inl && inl.length > 0 ? `${s.text} [${inl.join('; ')}]` : s.text]
  })
  return stepTexts.length > 0 ? [`  Tactics: ${stepTexts.map((t) => `\`${t}\``).join('; ')}`] : []
}

const goalEntryLines = (item: BlockReportEntry, goal: Goal, script: Script, stepById: ReadonlyMap<StepId, Step>) => {
  const tagPart = item.caseTag ? ` (${item.caseTag})` : ''
  const status = branchStatusOf(item.block.marks)
  const hyps = goal.hyps.flatMap((hid) => {
    const h = script.hyps[hid]
    return h ? [`  \`${h.name} : ${h.type}${h.value !== undefined ? ` := ${h.value}` : ''}\``] : []
  })
  return [
    `- **${item.id}${tagPart}** (${status}, ${goal.final}${goal.closedBy ? `, ${goal.closedBy}` : ''})`,
    ...hyps,
    `  \`⊢ ${goal.target}\``,
    ...tacticsLine(item, stepById),
    ...(item.entry.errorLabel !== undefined ? [`  Failing step: \`${item.entry.errorLabel}\``] : [])
  ]
}

const goalLines = (script: Script | undefined, reportRoots: readonly RootDrawn[] | undefined): string[] => {
  if (!script || !reportRoots || reportRoots.length === 0) return []
  const goalById = new Map<GoalId, Goal>(script.goals.map((g) => [g.id, g]))
  const stepById = new Map<StepId, Step>(script.steps.map((s) => [s.id, s]))
  const entries: BlockReportEntry[] = []
  for (const [i, r] of reportRoots.entries()) {
    collectAllEntries(r.block, reportRoots.length === 1 ? 'root' : `root${i}`, [], entries)
  }
  if (entries.length === 0) return []
  return [
    '',
    '## Goals',
    ...entries.flatMap((item) => {
      const goal = goalById.get(item.entry.entry)
      return goal ? goalEntryLines(item, goal, script, stepById) : []
    })
  ]
}

const lemmaLines = (graph: LemmaGraph): string[] => {
  const lemmaNames = [graph.target, ...[...graph.lemmas.keys()].filter((n) => n !== graph.target).sort(byText)]
  return [
    '',
    '## Lemmas',
    ...lemmaNames.flatMap((name) => {
      const lemma = graph.lemmas.get(name)
      if (!lemma) return []
      const loc = lemma.decl.line ? `:${lemma.decl.line}` : ''
      const docPart = lemma.decl.doc ? ` — ${firstSentence(lemma.decl.doc)}` : ''
      return [
        `- \`${lemma.decl.userName}\` (${lemma.decl.kind}, ${lemma.decl.module}${loc})${docPart}`,
        ...(lemma.decl.statement ? [`  \`${lemma.decl.statement.replace(/\s+/g, ' ').trim()}\``] : []),
        ...(lemma.library.length > 0 ? [`  Library: ${lemma.library.join(', ')}`] : [])
      ]
    })
  ]
}

export function buildReport(input: {
  facts: Facts
  reportFile?: string | undefined
  graph: LemmaGraph
  budgetedLemmas: BudgetedLemmas
  trust: Trust
  verdict: Verdict
  hiddenByView?: number | undefined
  script?: Script | undefined
  tree?: ProofTree | undefined
  allBlocks?: RootDrawn[] | undefined
  budgetedBlocks?: BudgetedBlocks | undefined
}): string {
  const { facts, graph, trust, script, tree, budgetedBlocks } = input
  const targetMessages = facts.messages.filter((m) => spanContainsPlace(facts.targetSpan, m.at))
  return [
    ...headerLines(facts, input.verdict),
    ...summaryLines({
      facts,
      reportFile: input.reportFile,
      graph,
      budgetedLemmas: input.budgetedLemmas,
      hiddenByView: input.hiddenByView ?? 0,
      script,
      budgetedBlocks
    }),
    ...doubtPathLines(graph, trust),
    ...axiomLines(facts),
    ...goalLines(script, input.allBlocks ?? budgetedBlocks?.roots),
    ...lemmaLines(graph),
    ...(tree && tree.notes.length > 0 ? ['', '## Notes', ...tree.notes.map((note) => `- ${note}`)] : []),
    ...(targetMessages.length > 0
      ? ['', '## Messages', ...targetMessages.map((m) => `- ${m.severity} at ${m.at.line}:${m.at.column}: ${m.text}`)]
      : [])
  ].join('\n')
}
