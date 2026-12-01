import {
  byText,
  type Decl,
  type Facts,
  type Lemma,
  type LemmaGraph,
  type LemmaSorry,
  type Outside,
  sortUnique,
  type Through
} from '../ir.ts'

function checkAcyclic(lemmas: ReadonlyMap<string, Lemma>, start: string): void {
  const state = new Map<string, 1 | 2>()
  const stack: string[] = []
  const visit = (name: string): void => {
    state.set(name, 1)
    stack.push(name)
    const lemma = lemmas.get(name)
    if (lemma) {
      for (const edge of lemma.to) {
        const mark = state.get(edge.name)
        if (mark === 1) {
          const at = stack.indexOf(edge.name)
          const cycle = [...stack.slice(at), edge.name].join(' -> ')
          throw new Error(`Cycle in visible lemma graph: ${cycle}.`)
        }
        if (mark === undefined) visit(edge.name)
      }
    }
    stack.pop()
    state.set(name, 2)
  }
  visit(start)
}

type Item = { ref: string; through: Through }

/** What one visible lemma has collected while its uses are walked. */
type Walk = {
  decl: Decl
  to: Map<string, Through>
  library: Set<string>
  axioms: Set<string>
  sorries: LemmaSorry[]
  seenSorries: Set<string>
  hiddenThrough: Map<string, Through>
  hiddenSorriesSeen: Set<string>
  outsideSorriesSeen: Set<string>
  work: Item[]
}

type Index = {
  decls: ReadonlyMap<string, Decl>
  outside: ReadonlyMap<string, Outside>
  queue: string[]
  queued: Set<string>
}

const pushSorry = (walk: Walk, entry: LemmaSorry, mod: string): void => {
  const at = entry.at ? `${entry.at.line}:${entry.at.column}` : ''
  const key = `${mod}\0${entry.in}\0${entry.synthetic}\0${at}`
  if (walk.seenSorries.has(key)) return
  walk.seenSorries.add(key)
  walk.sorries.push(entry)
}

const visitVisible = (index: Index, walk: Walk, sub: Decl, item: Item): void => {
  if (sub.name === walk.decl.name) return
  const prev = walk.to.get(sub.name)
  if (prev === undefined || item.through === 'proof') walk.to.set(sub.name, item.through)
  if (!index.queued.has(sub.name)) {
    index.queued.add(sub.name)
    index.queue.push(sub.name)
  }
}

const visitHidden = (walk: Walk, sub: Decl, item: Item): void => {
  const nextThrough: Through = item.through === 'definition' || sub.isUserDef ? 'definition' : 'proof'
  if (!walk.hiddenSorriesSeen.has(sub.name)) {
    walk.hiddenSorriesSeen.add(sub.name)
    for (const s of sub.sorries) {
      const owner = sub.isUserDef ? sub.userName : walk.decl.userName
      pushSorry(walk, { in: s.in ?? owner, synthetic: s.synthetic, at: s.at }, sub.module)
    }
  }
  const prev = walk.hiddenThrough.get(sub.name)
  if (prev === 'proof' || prev === nextThrough) return
  walk.hiddenThrough.set(sub.name, nextThrough)
  for (const nextRef of sub.uses) walk.work.push({ ref: nextRef, through: nextThrough })
}

const visitOutside = (walk: Walk, ext: Outside): void => {
  if (ext.kind === 'theorem') walk.library.add(ext.name)
  for (const ax of ext.axioms) walk.axioms.add(ax)
  if (ext.name !== 'sorryAx' && ext.axioms.includes('sorryAx') && !walk.outsideSorriesSeen.has(ext.name)) {
    walk.outsideSorriesSeen.add(ext.name)
    pushSorry(walk, { in: `${ext.name} (${ext.home})`, synthetic: false, at: undefined }, ext.home)
  }
}

const contractLemma = (index: Index, decl: Decl): Lemma => {
  const walk: Walk = {
    decl,
    to: new Map(),
    library: new Set(),
    axioms: new Set(),
    sorries: [],
    seenSorries: new Set(),
    hiddenThrough: new Map(),
    hiddenSorriesSeen: new Set(),
    outsideSorriesSeen: new Set(),
    work: decl.uses.map((ref) => ({ ref, through: 'proof' }))
  }
  for (const s of decl.sorries)
    pushSorry(walk, { in: s.in ?? decl.userName, synthetic: s.synthetic, at: s.at }, decl.module)
  if (decl.kind === 'axiom') walk.axioms.add(decl.name)

  for (const item of walk.work) {
    const sub = index.decls.get(item.ref)
    const ext = index.outside.get(item.ref)
    if (sub?.visible) visitVisible(index, walk, sub, item)
    else if (sub) visitHidden(walk, sub, item)
    else if (ext) visitOutside(walk, ext)
  }

  const edges = [...walk.to.entries()]
    .sort(([a], [b]) => byText(a, b))
    .map(([edgeName, through]) => ({ name: edgeName, through }))
  return { decl, to: edges, library: sortUnique(walk.library), axioms: sortUnique(walk.axioms), sorries: walk.sorries }
}

export function contract(facts: Facts): LemmaGraph {
  const decls = new Map(facts.decls.map((d) => [d.name, d]))
  const rootDecl = decls.get(facts.target)
  if (!rootDecl) throw new Error(`Target declaration ${facts.target} is missing from decls.`)
  if (!rootDecl.visible) throw new Error(`Target declaration ${facts.target} must be visible in decls.`)

  const index: Index = {
    decls,
    outside: new Map(facts.outside.map((o) => [o.name, o])),
    queue: [facts.target],
    queued: new Set([facts.target])
  }
  const lemmas = new Map<string, Lemma>()
  for (const name of index.queue) {
    const decl = decls.get(name)
    if (decl) lemmas.set(name, contractLemma(index, decl))
  }

  checkAcyclic(lemmas, facts.target)
  return { target: facts.target, lemmas, reducedEdges: 0 }
}
