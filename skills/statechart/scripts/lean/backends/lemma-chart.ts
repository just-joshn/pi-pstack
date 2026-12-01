import {
  type BudgetedLemmas,
  byText,
  type CheckedLeanView,
  clipLine,
  dependsOnLabel,
  type Doubt,
  type DoubtKind,
  edgeKey,
  type Facts,
  type Flow,
  type FlowEdge,
  type FlowNode,
  type FlowShape,
  isSyntheticNativeAx,
  LINE_WIDTH,
  type Lemma,
  must,
  pathEdgeKeys,
  shortName,
  summarizeDoc,
  type Trust
} from '../ir.ts'

function displayNames(
  target: string,
  names: readonly string[],
  userNames: ReadonlyMap<string, string>
): Map<string, string> {
  const targetUser = userNames.get(target) ?? target
  const dot = targetUser.indexOf('.')
  const prefix = dot === -1 ? '' : targetUser.slice(0, dot + 1)
  const counts = new Map<string, number>()
  const stripped = new Map<string, string>()

  for (const name of names) {
    const u = userNames.get(name) ?? name
    const s = prefix && u.startsWith(prefix) ? u.slice(prefix.length) : u
    stripped.set(name, s)
    counts.set(s, (counts.get(s) ?? 0) + 1)
  }

  const out = new Map<string, string>()
  for (const name of names) {
    const s = stripped.get(name) ?? name
    out.set(name, (counts.get(s) ?? 0) > 1 ? (userNames.get(name) ?? name) : s)
  }
  return out
}

function doubtSummary(doubts: readonly Doubt[], ownerUserName: string): string | undefined {
  const tags: string[] = []
  if (doubts.some((d) => d.kind === 'error')) tags.push('Failing step')
  const sorryDoubts = doubts.filter((d): d is Extract<Doubt, { kind: 'sorry' | 'error' }> => d.kind === 'sorry')
  if (sorryDoubts.length > 0) {
    const otherOwners = [...new Set(sorryDoubts.map((d) => d.in).filter((o) => o !== ownerUserName))].sort(byText)
    if (otherOwners.length > 0 && sorryDoubts.every((d) => d.in !== ownerUserName)) {
      tags.push(clipLine(`Unproven gap (sorry in ${otherOwners.join(', ')})`, LINE_WIDTH))
    } else {
      tags.push('Unproven gap (sorry)')
    }
  }
  if (doubts.some((d) => d.kind === 'native')) tags.push('Unchecked native code')
  if (doubts.some((d) => d.kind === 'axiom')) tags.push('Custom axiom')
  return tags.length > 0 ? tags.join(', ') : undefined
}

const CUSTOM_LABEL_WIDTH = 120

const nodeLines = (input: { lemma: Lemma; customLabel: string | undefined; shortDisplay: string }): string[] => {
  const { lemma, customLabel, shortDisplay } = input
  if (customLabel !== undefined) return [clipLine(customLabel, CUSTOM_LABEL_WIDTH)]
  if (isSyntheticNativeAx(lemma.decl.name)) return ['native_decide check']
  const name = clipLine(shortDisplay, LINE_WIDTH)
  return lemma.decl.doc ? [summarizeDoc(lemma.decl.doc, LINE_WIDTH), name] : [name]
}

/** The one trust class a node shows, with the kinds of doubt below it when it only depends on a gap. */
const trustClass = (input: { own: readonly Doubt[]; below: readonly Doubt[]; isTarget: boolean }) => {
  const { own, below, isTarget } = input
  for (const kind of ['error', 'sorry', 'native', 'axiom'] as const) {
    if (own.some((d) => d.kind === kind)) return { cls: kind, belowKinds: [] }
  }
  if (below.length > 0 && !isTarget) return { cls: 'doubtPath', belowKinds: below.map((d) => d.kind) }
  return { cls: undefined, belowKinds: [] }
}

type ChartContext = {
  budgeted: BudgetedLemmas
  trust: Trust
  ids: ReadonlyMap<string, string>
  ordered: readonly string[]
}

const buildGroups = (
  ctx: ChartContext,
  viewGroups: ReadonlyMap<string, string | null> | undefined
): { title: string; nodes: string[] }[] => {
  const { graph, kept } = ctx.budgeted
  const groups: { title: string; nodes: string[] }[] = []
  const assignedToGroup = new Set<string>()
  const hasCustomGroups = viewGroups !== undefined && viewGroups.size > 0

  if (hasCustomGroups) {
    const byCustom = new Map<string, string[]>()
    for (const name of ctx.ordered) {
      const custom = viewGroups.get(name)
      if (custom === undefined) continue
      assignedToGroup.add(name)
      if (custom !== null) byCustom.set(custom, [...(byCustom.get(custom) ?? []), must(ctx.ids, name)])
    }
    for (const [title, members] of byCustom) groups.push({ title, nodes: members })
  }

  const mutualSeen = new Set<string>()
  for (const name of ctx.ordered) {
    const lemma = graph.lemmas.get(name)
    if (assignedToGroup.has(name) || !lemma || lemma.decl.group.length <= 1) continue
    const key = [...lemma.decl.group].sort(byText).join('\0')
    if (mutualSeen.has(key)) continue
    mutualSeen.add(key)
    const members = lemma.decl.group.filter((m) => kept.has(m) && !assignedToGroup.has(m)).map((m) => must(ctx.ids, m))
    if (members.length > 1) {
      for (const m of lemma.decl.group) if (kept.has(m)) assignedToGroup.add(m)
      groups.push({ title: 'Mutual definitions', nodes: members })
    }
  }

  if (!hasCustomGroups) {
    const byModule = new Map<string, string[]>()
    for (const name of ctx.ordered) {
      const lemma = graph.lemmas.get(name)
      if (assignedToGroup.has(name) || !lemma) continue
      byModule.set(lemma.decl.module, [...(byModule.get(lemma.decl.module) ?? []), must(ctx.ids, name)])
    }
    if (byModule.size > 1) {
      for (const mod of [...byModule.keys()].sort(byText)) groups.push({ title: mod, nodes: must(byModule, mod) })
    }
  }
  return groups
}

const buildLegend = (input: {
  usedClasses: ReadonlySet<string>
  doubtPathKinds: ReadonlySet<DoubtKind>
  hasEdges: boolean
  hiddenByView: number
}): { text: string; cls: string }[] => {
  const legendSpecs: [string, string][] = [
    ['Theorem', 'target'],
    ['Unproven gap (sorry)', 'sorry'],
    ['Failing step', 'error'],
    ['Unchecked native code', 'native'],
    ['Custom axiom', 'axiom'],
    [dependsOnLabel(input.doubtPathKinds), 'doubtPath'],
    ['Hidden details', 'stub']
  ]
  const legend = legendSpecs.filter(([, cls]) => input.usedClasses.has(cls)).map(([text, cls]) => ({ text, cls }))
  if (input.hasEdges) legend.push({ text: 'Arrows mean uses', cls: 'note' })
  if (input.hiddenByView > 0) {
    const { hiddenByView } = input
    legend.push({
      text: `View hides ${hiddenByView} supporting ${hiddenByView === 1 ? 'lemma' : 'lemmas'}`,
      cls: 'note'
    })
  }
  return legend
}

type Drawn = { nodes: FlowNode[]; edges: FlowEdge[]; classes: string[]; belowKinds: DoubtKind[] }

/** One lemma's node, its edges to kept lemmas, and a stub when some of its children were cut. */
const drawLemma = (input: {
  ctx: ChartContext
  name: string
  lemma: Lemma
  lines: string[]
  doubtEdges: ReadonlySet<string>
  stubId: string
}): Drawn => {
  const { ctx, name, lemma, doubtEdges } = input
  const { graph, kept, hidden } = ctx.budgeted
  const isTarget = name === graph.target
  const id = must(ctx.ids, name)
  const own = ctx.trust.own.get(name) ?? []
  const { cls, belowKinds } = trustClass({ own, below: ctx.trust.below.get(name) ?? [], isTarget })
  const classes = [...(isTarget ? ['target'] : []), ...(cls ? [cls] : [])]
  const badge = doubtSummary(own, lemma.decl.userName)
  const shape: FlowShape = isTarget ? 'round' : own.length > 0 || lemma.decl.kind === 'axiom' ? 'hexagon' : 'box'
  const nodes: FlowNode[] = [{ id, lines: badge ? [...input.lines, badge] : input.lines, shape, classes }]

  const edges: FlowEdge[] = lemma.to
    .filter((edge) => kept.has(edge.name))
    .map((edge) => ({
      from: id,
      to: must(ctx.ids, edge.name),
      label: edge.through === 'definition' ? 'via def' : undefined,
      dotted: edge.through === 'definition',
      thick: doubtEdges.has(edgeKey({ from: name, to: edge.name }))
    }))

  const cutCount = hidden.get(name) ?? 0
  if (cutCount > 0) {
    nodes.push({
      id: input.stubId,
      lines: [`+${cutCount} ${cutCount === 1 ? 'lemma' : 'lemmas'}`],
      shape: 'stub',
      classes: ['stub']
    })
    edges.push({ from: id, to: input.stubId, label: undefined, dotted: true, thick: false })
  }
  return { nodes, edges, classes: cutCount > 0 ? [...classes, 'stub'] : classes, belowKinds }
}

export function buildLemmaChart(input: {
  budgeted: BudgetedLemmas
  trust: Trust
  facts: Facts
  hiddenByView?: number | undefined
  view?: CheckedLeanView | undefined
  viewLabels?: ReadonlyMap<string, string> | undefined
  viewGroups?: ReadonlyMap<string, string | null> | undefined
}): Flow {
  const { budgeted, trust, facts, hiddenByView = 0, view, viewLabels, viewGroups } = input
  const { graph, kept } = budgeted

  const ordered = [graph.target, ...[...kept].filter((n) => n !== graph.target).sort(byText)]
  const userNames = new Map<string, string>()
  for (const name of ordered) {
    const lemma = graph.lemmas.get(name)
    if (lemma) userNames.set(name, lemma.decl.userName)
  }
  const shortLabels = displayNames(graph.target, ordered, userNames)
  const ctx: ChartContext = { budgeted, trust, ids: new Map(ordered.map((name, i) => [name, `n${i}`])), ordered }
  const doubtEdges = new Set(trust.paths.flatMap((entry) => pathEdgeKeys(entry.path)))

  const nodes: FlowNode[] = []
  const edges: FlowEdge[] = []
  const usedClasses = new Set<string>()
  const doubtPathKinds = new Set<DoubtKind>()
  let nextId = ordered.length

  for (const name of ordered) {
    const lemma = graph.lemmas.get(name)
    if (!lemma) continue
    const lines = nodeLines({
      lemma,
      customLabel: viewLabels?.get(name),
      shortDisplay: shortLabels.get(name) ?? shortName(lemma.decl.userName)
    })
    const stubId = `n${nextId}`
    const drawn = drawLemma({ ctx, name, lemma, lines, doubtEdges, stubId })
    if (drawn.nodes.length > 1) nextId++
    nodes.push(...drawn.nodes)
    edges.push(...drawn.edges)
    for (const cls of drawn.classes) usedClasses.add(cls)
    for (const kind of drawn.belowKinds) doubtPathKinds.add(kind)
  }

  const groups = buildGroups(ctx, viewGroups)
  const legend = buildLegend({ usedClasses, doubtPathKinds, hasEdges: edges.length > 0, hiddenByView })
  return { title: view?.title?.lemmas ?? `${shortName(facts.target)} - lemmas`, nodes, edges, groups, legend }
}
