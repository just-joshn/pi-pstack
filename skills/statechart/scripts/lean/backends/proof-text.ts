import {
  BLOCK_LINES,
  byText,
  clipLine,
  dependsOnLabel,
  type Drawn,
  type Goal,
  type Hyp,
  hypSig,
  isSyntheticNativeAx,
  isTypeBinder,
  type LemmaGraph,
  LINE_WIDTH,
  type Step,
  type StepId
} from '../ir.ts'

export const hypLine = (prefix: string, h: Hyp): string => {
  const raw = h.value !== undefined ? `${prefix}${h.name} : ${h.type} := ${h.value}` : `${prefix}${h.name} : ${h.type}`
  return clipLine(raw, LINE_WIDTH)
}

export function newAssumptions(input: {
  entryGoal: Goal
  parentLastGoal: Goal | undefined
  hyps: readonly Hyp[]
}): Hyp[] {
  const { entryGoal, parentLastGoal, hyps } = input
  if (!parentLastGoal) return []

  const parentMap = new Map<string, string>()
  for (const hid of parentLastGoal.hyps) {
    const h = hyps[hid]
    if (h) parentMap.set(h.name, hypSig(h))
  }

  const added: Hyp[] = []
  for (const hid of entryGoal.hyps) {
    const h = hyps[hid]
    if (!h || isTypeBinder(h)) continue
    const prev = parentMap.get(h.name)
    if (prev === undefined || prev !== hypSig(h)) added.push(h)
  }
  return added
}

export function orderHypsForDisplay(hyps: readonly Hyp[]): Hyp[] {
  const named: Hyp[] = []
  const inaccessible: Hyp[] = []
  for (const h of hyps) {
    if (h.name.includes('✝')) inaccessible.push(h)
    else named.push(h)
  }
  return [...named, ...inaccessible]
}

export function midBoxAssumptions(input: {
  entryGoal: Goal
  lastGoal: Goal | undefined
  entryAdded: readonly Hyp[]
  hyps: readonly Hyp[]
}): Hyp[] {
  const { entryGoal, lastGoal, entryAdded, hyps } = input
  if (!lastGoal || lastGoal.id === entryGoal.id) return []
  const entryAddedNames = new Set(entryAdded.map((h) => h.name))
  const raw = newAssumptions({ entryGoal: lastGoal, parentLastGoal: entryGoal, hyps })
  return orderHypsForDisplay(raw.filter((h) => !entryAddedNames.has(h.name)))
}

export function tacticLines(block: Drawn, stepById: ReadonlyMap<StepId, Step>): string[] {
  const raw = block.steps.flatMap((sid) => {
    const step = stepById.get(sid)
    if (!step) return []
    const inl = block.inlined.get(sid)?.filter((t) => !step.text.includes(t))
    return [clipLine(inl && inl.length > 0 ? `${step.text} [${inl.join('; ')}]` : step.text, LINE_WIDTH)]
  })
  const shown =
    raw.length > BLOCK_LINES ? [...raw.slice(0, BLOCK_LINES - 1), `… +${raw.length - (BLOCK_LINES - 1)} steps`] : raw
  return block.errorLabel === undefined ? shown : [...shown, clipLine(`error: ${block.errorLabel}`, LINE_WIDTH)]
}

const displayLemmaName = (userName: string, prefix: string): string =>
  prefix && userName.startsWith(prefix) ? userName.slice(prefix.length) : userName

export function invokedLemmas(input: {
  block: Drawn
  stepById: ReadonlyMap<StepId, Step>
  graph: LemmaGraph
}): string[] {
  const { block, stepById, graph } = input
  const targetUser = graph.lemmas.get(graph.target)?.decl.userName ?? graph.target
  const dot = targetUser.indexOf('.')
  const prefix = dot === -1 ? '' : targetUser.slice(0, dot + 1)
  const collectFromSteps = (steps: readonly StepId[]): Set<string> =>
    new Set(
      steps.flatMap((sid) =>
        (stepById.get(sid)?.names ?? []).flatMap((name) => {
          const lemma = graph.lemmas.get(name)
          if (name === graph.target || isSyntheticNativeAx(name) || !lemma) return []
          return [displayLemmaName(lemma.decl.userName, prefix)]
        })
      )
    )
  if (block.differentGoals && block.foldedEntries.length > 1) {
    const sets = block.foldedEntries.map((e) => collectFromSteps(e.steps))
    const [first = new Set<string>()] = sets
    return [...first].filter((name) => sets.every((s) => s.has(name))).sort(byText)
  }
  return [...collectFromSteps(block.steps)].sort(byText)
}

export function trustBadgeOf(block: Drawn): string | undefined {
  if (block.marks.has('error')) {
    return block.errorLabel ? clipLine(`Failing step: ${block.errorLabel}`, LINE_WIDTH) : 'Failing step'
  }
  if (block.marks.has('sorry')) return 'Unproven gap (sorry)'
  if (block.marks.has('open')) return 'Open goal'
  if (block.marks.has('restsOn')) return dependsOnLabel(block.restsOnKinds)
  return undefined
}
