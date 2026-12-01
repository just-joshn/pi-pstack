import {
  byText,
  type CheckedLeanView,
  type Lemma,
  type LemmaGraph,
  type LemmaViewApplied,
  type LemmaViewInfo,
  shortName,
  sortUnique,
  type Through,
  type Trust,
  trustStatusOf
} from '../ir.ts'

function unhideableReason(input: { name: string; lemma: Lemma; target: string; trust: Trust }): string | undefined {
  if (input.name === input.target) return 'is the target theorem'
  const own = input.trust.own.get(input.name) ?? []
  if (own.some((d) => d.kind === 'error')) return 'has a failing step'
  if (own.some((d) => d.kind === 'sorry')) return 'has an unproven gap (sorry)'
  if (own.some((d) => d.kind === 'native')) return 'uses unchecked native code'
  if (own.some((d) => d.kind === 'axiom') || input.lemma.decl.kind === 'axiom') {
    return 'is or uses a custom axiom'
  }
  const below = input.trust.below.get(input.name) ?? []
  if (below.length > 0) return 'depends on an unproven gap or axiom'
  return undefined
}

const describeLemma = (input: { name: string; lemma: Lemma; graph: LemmaGraph; trust: Trust }): LemmaViewInfo => {
  const { name, lemma, graph, trust } = input
  return {
    name,
    userName: lemma.decl.userName,
    shortName: shortName(lemma.decl.userName),
    kind: lemma.decl.kind,
    module: lemma.decl.module,
    line: lemma.decl.line,
    doc: lemma.decl.doc,
    statement: lemma.decl.statement,
    isTarget: name === graph.target,
    status: trustStatusOf({ own: trust.own.get(name) ?? [], below: trust.below.get(name) ?? [] }),
    axioms: [...lemma.axioms],
    library: [...lemma.library]
  }
}

type Choices = {
  labels: Map<string, string>
  groups: Map<string, string | null>
  hidden: Set<string>
}

/** Ask the view about each lemma. Hiding anything that carries doubt is refused. */
const collectChoices = (input: { graph: LemmaGraph; trust: Trust; view: CheckedLeanView; ordered: string[] }) => {
  const { graph, trust, view } = input
  const choices: Choices = { labels: new Map(), groups: new Map(), hidden: new Set() }
  for (const name of input.ordered) {
    const lemma = graph.lemmas.get(name)
    if (!lemma) continue
    const info = describeLemma({ name, lemma, graph, trust })

    let groupFromLemma: string | undefined
    const answer = view.lemma?.(info)
    if (answer?.hide) {
      const reason = unhideableReason({ name, lemma, target: graph.target, trust })
      if (reason !== undefined) {
        throw new Error(
          `The view tried to hide ${lemma.decl.userName}, which ${reason}. A view can hide only clean supporting lemmas.`
        )
      }
      choices.hidden.add(name)
      continue
    }
    if (answer) {
      choices.labels.set(name, answer.label)
      groupFromLemma = answer.group
    }

    const group = groupFromLemma ?? view.group?.(info)
    if (group !== undefined) choices.groups.set(name, group)
  }
  return choices
}

/** Rewire one lemma's edges across hidden lemmas, keeping their axioms and library uses. */
const bridgeLemma = (input: { graph: LemmaGraph; hidden: ReadonlySet<string>; name: string; lemma: Lemma }): Lemma => {
  const { graph, hidden, name, lemma } = input
  const to = new Map<string, Through>()
  const axioms = new Set<string>(lemma.axioms)
  const library = new Set<string>(lemma.library)
  const seenHidden = new Map<string, Through>()
  const work: { ref: string; through: Through }[] = lemma.to.map((e) => ({ ref: e.name, through: e.through }))

  for (const item of work) {
    if (!hidden.has(item.ref)) {
      if (item.ref === name) continue
      const prev = to.get(item.ref)
      if (prev === undefined || item.through === 'proof') to.set(item.ref, item.through)
      continue
    }
    const prev = seenHidden.get(item.ref)
    if (prev === 'proof' || prev === item.through) continue
    seenHidden.set(item.ref, item.through)
    const sub = graph.lemmas.get(item.ref)
    if (!sub) continue
    for (const ax of sub.axioms) axioms.add(ax)
    for (const lib of sub.library) library.add(lib)
    for (const edge of sub.to) {
      const nextThrough: Through =
        item.through === 'definition' || edge.through === 'definition' ? 'definition' : 'proof'
      work.push({ ref: edge.name, through: nextThrough })
    }
  }

  return {
    ...lemma,
    to: [...to.entries()].sort(([a], [b]) => byText(a, b)).map(([edgeName, through]) => ({ name: edgeName, through })),
    axioms: sortUnique(axioms),
    library: sortUnique(library)
  }
}

export function applyLemmaView(input: {
  graph: LemmaGraph
  trust: Trust
  view: CheckedLeanView | undefined
}): LemmaViewApplied {
  const { graph, trust, view } = input
  if (!view || (!view.lemma && !view.group)) {
    return { graph, labels: new Map(), groups: new Map(), hiddenCount: 0 }
  }

  const ordered = [graph.target, ...[...graph.lemmas.keys()].filter((n) => n !== graph.target).sort(byText)]
  const { labels, groups, hidden } = collectChoices({ graph, trust, view, ordered })
  if (hidden.size === 0) return { graph, labels, groups, hiddenCount: 0 }

  const nextLemmas = new Map<string, Lemma>()
  for (const name of ordered) {
    const lemma = graph.lemmas.get(name)
    if (hidden.has(name) || !lemma) continue
    nextLemmas.set(name, bridgeLemma({ graph, hidden, name, lemma }))
  }
  return {
    graph: { target: graph.target, lemmas: nextLemmas, reducedEdges: graph.reducedEdges },
    labels,
    groups,
    hiddenCount: hidden.size
  }
}
