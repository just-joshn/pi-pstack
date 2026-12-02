import {
  type BudgetedBlocks,
  type BudgetedLemmas,
  byText,
  type Drawn,
  hasSubtreeMark,
  LEMMA_NODES,
  type LemmaGraph,
  PROOF_BLOCKS,
  type RootDrawn,
  traceFromTarget,
  type Trust
} from '../ir.ts'

const addLevels = (graph: LemmaGraph, kept: Set<string>, limit: number): void => {
  let frontier = [graph.target]
  const visited = new Set<string>([graph.target])
  while (frontier.length > 0 && kept.size < limit) {
    const nextLevel = new Set<string>()
    for (const node of frontier) {
      for (const edge of graph.lemmas.get(node)?.to ?? []) {
        if (!visited.has(edge.name)) nextLevel.add(edge.name)
      }
    }
    const sorted = [...nextLevel].sort(byText)
    for (const node of sorted) {
      visited.add(node)
      if (kept.size < limit) kept.add(node)
    }
    frontier = sorted
  }
}

const countCutChildren = (graph: LemmaGraph, kept: ReadonlySet<string>): Map<string, number> => {
  const hidden = new Map<string, number>()
  for (const node of kept) {
    const cut = (graph.lemmas.get(node)?.to ?? []).filter((edge) => !kept.has(edge.name)).length
    if (cut > 0) hidden.set(node, cut)
  }
  return hidden
}

export function budgetLemmas(input: { graph: LemmaGraph; trust: Trust; limit?: number }): BudgetedLemmas {
  const { graph, trust, limit = LEMMA_NODES } = input
  const kept = new Set<string>([graph.target, ...trust.paths.flatMap((entry) => entry.path)])
  const { parent } = traceFromTarget(graph)
  for (const [name, ownDoubts] of trust.own) {
    if (ownDoubts.length === 0 || !parent.has(name)) continue
    for (let cur: string | undefined = name; cur !== undefined; cur = parent.get(cur)) kept.add(cur)
  }
  addLevels(graph, kept, limit)

  const total = graph.lemmas.size
  return { graph, kept, hidden: countCutChildren(graph, kept), total, cut: Math.max(0, total - kept.size) }
}

function countBlocks(node: Drawn): number {
  let total = 1
  for (const child of node.into) total += countBlocks(child)
  return total
}

function summarizeSubtree(node: Drawn): { steps: number; cases: number } {
  if (node.hidden) return { steps: node.hidden.steps, cases: node.hidden.cases }
  if (node.into.length === 0) {
    return { steps: node.steps.length * node.times, cases: node.times }
  }
  let steps = node.steps.length * node.times
  let cases = 0
  for (const child of node.into) {
    const sub = summarizeSubtree(child)
    steps += sub.steps * node.times
    cases += sub.cases * node.times
  }
  return { steps, cases }
}

function cloneDrawn(node: Drawn): Drawn {
  return {
    ...node,
    steps: [...node.steps],
    inlined: new Map(node.inlined),
    marks: new Set(node.marks),
    restsOnKinds: node.restsOnKinds ? new Set(node.restsOnKinds) : undefined,
    tags: [...node.tags],
    differentGoals: node.differentGoals,
    foldedEntries: node.foldedEntries.map((e) => ({
      ...e,
      steps: [...e.steps],
      inlined: new Map(e.inlined)
    })),
    hidden: node.hidden ? { ...node.hidden } : undefined,
    into: node.into.map(cloneDrawn)
  }
}

type Candidate = {
  parent: Drawn
  index: number
  child: Drawn
  size: number
  depth: number
}

function collectCandidates(node: Drawn, depth: number, out: Candidate[]): void {
  for (const [index, child] of node.into.entries()) {
    if (child.hidden !== undefined) continue
    if (!hasSubtreeMark(child) && child.errorLabel === undefined) {
      const size = countBlocks(child)
      if (size > 1) out.push({ parent: node, index, child, size, depth: depth + 1 })
    }
    collectCandidates(child, depth + 1, out)
  }
}

export function budgetBlocks(input: { roots: RootDrawn[]; limit?: number }): BudgetedBlocks {
  const { limit = PROOF_BLOCKS } = input
  const roots = input.roots.map(({ root, block }) => ({ root, block: cloneDrawn(block) }))
  const totalBlocks = roots.reduce((sum, r) => sum + countBlocks(r.block), 0)

  let shownBlocks = totalBlocks
  while (shownBlocks > limit) {
    const candidates: Candidate[] = []
    for (const r of roots) collectCandidates(r.block, 0, candidates)

    candidates.sort((a, b) => b.size - a.size || b.depth - a.depth || b.index - a.index)
    const [pick] = candidates
    if (!pick) break
    pick.parent.into[pick.index] = {
      ...pick.child,
      steps: [],
      inlined: new Map(),
      into: [],
      hidden: summarizeSubtree(pick.child)
    }
    shownBlocks -= pick.size - 1
  }

  return {
    roots,
    totalBlocks,
    shownBlocks,
    hiddenBlocks: Math.max(0, totalBlocks - shownBlocks)
  }
}
