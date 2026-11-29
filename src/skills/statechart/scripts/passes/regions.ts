import {
  type Arrow,
  append,
  type Bug,
  byText,
  type Chart,
  type ChartState,
  type ChartStep,
  type Condition,
  hasRule,
  holds,
  type Labels,
  loopOf,
  must,
  nth,
  type Region,
  type Rule,
  regionOf,
  ruleKey,
  seqOf,
  type Shape,
  type State,
  tupleKey,
  unkey,
  type View,
  type Walk
} from '../ir.ts'

const anyRest: Condition = { kind: 'and', otherKeys: [] }

type RegionMove = {
  f: number
  t: number
  text: string
  group: number[]
  other: RegionMove | undefined
}

type Layout = {
  tla: State[]
  index: Map<string, number>
  from: Int32Array
  to: Int32Array
  drawnLabels: string[]
  group: (i: number) => unknown
  keys: string[][]
  kinds: Int32Array[]
  sizes: number[]
  sorted: Int32Array
  pathSteps: Uint8Array
  names: string[]
  shapes: Shape[]
  order: Int32Array
  lead: Uint8Array
  looped: Uint8Array
  clean: Uint8Array
  notes: string[]
}

type Words = {
  two: boolean
  others: number[]
  tuple: (i: number) => string[]
  text: (vs: Iterable<string>) => string
  is: (o: number, vs: Set<string>) => string
  isNot: (o: number, vs: string[]) => string
}

type Built = { states: Map<string, ChartState>; objectOf: ChartState[]; keyOf: string[]; position: Int32Array }

const loopAt = (layout: Layout, j: number) => layout.names.length === 1 && layout.pathSteps[j] === 1

const stays = (layout: Layout, j: number) => {
  for (const kind of layout.kinds) if (nth(kind, nth(layout.from, j)) !== nth(kind, nth(layout.to, j))) return false
  return true
}

const insideCount = (layout: Layout) => {
  let inside = 0
  for (const j of layout.sorted) if (stays(layout, j) && !loopAt(layout, j)) inside++
  return inside
}

type Combo = Pick<Layout, 'tla' | 'kinds' | 'names'>

const comboOf = (layout: Combo) => {
  if (layout.names.length === 1) return (i: number) => nth(nth(layout.kinds, 0), i)
  return (i: number) => layout.kinds.map((kind) => nth(kind, i)).join(',')
}

const dirtyOf = (layout: Combo & Pick<Layout, 'order'>) => {
  const combo = comboOf(layout)
  const dirty = new Map<number | string, number>()
  for (const i of layout.order) {
    if (!nth(layout.tla, i).breaks.length) continue
    const c = combo(i)
    if (!dirty.has(c)) dirty.set(c, i)
  }
  return dirty
}

const cleanOf = (layout: Combo, dirty: Map<number | string, number>) => {
  const clean = new Uint8Array(layout.tla.length)
  if (!dirty.size) {
    clean.fill(1)
    return clean
  }
  const combo = comboOf(layout)
  for (let i = 0; i < clean.length; i++) clean[i] = dirty.has(combo(i)) ? 0 : 1
  return clean
}

const marked = (size: number, found: Bug[], index: Map<string, number>) => {
  const lead = new Uint8Array(size)
  const looped = new Uint8Array(size)
  for (const b of found) {
    for (const i of seqOf(b, index).slice(0, b.loop)) lead[i] = 1
    for (const i of loopOf(b, index)) looped[i] = 1
  }
  return { lead, looped }
}

const layoutOf = (walk: Walk, labels: Labels, order: Int32Array, found: Bug[]) => {
  const size = walk.states.length
  const { lead, looped } = marked(size, found, walk.index)
  const layoutData = {
    tla: walk.states,
    index: walk.index,
    from: walk.from,
    to: walk.to,
    drawnLabels: labels.drawnLabels,
    group: labels.group,
    keys: labels.keys,
    kinds: labels.kinds,
    sizes: labels.sizes,
    sorted: labels.sorted,
    pathSteps: labels.pathSteps,
    names: labels.names,
    shapes: labels.shapes,
    order,
    lead,
    looped,
    notes: labels.notes
  }
  const dirty = dirtyOf(layoutData)
  return { layout: { ...layoutData, clean: cleanOf(layoutData, dirty) }, dirty }
}

const parentsOf = (states: Map<string, ChartState>) => {
  const parents = new Set<string>()
  for (const s of states.values()) {
    for (let i = 1; i < s.path.length; i++) parents.add(tupleKey(s.path.slice(0, i)))
  }
  return parents
}

const breakList = (layout: Layout, s: ChartState) => {
  const rules = new Map<string, Rule>()
  for (const i of s.members) for (const rule of nth(layout.tla, i).breaks) rules.set(ruleKey(rule), rule)
  const breaks: { rule: Rule; always: boolean }[] = []
  for (const rule of [...rules.values()].sort((a, b) => byText(a.name, b.name) || byText(a.kind, b.kind))) {
    let always = true
    for (const i of s.members) always &&= hasRule(nth(layout.tla, i).breaks, rule)
    breaks.push({ rule, always })
  }
  return breaks
}

const annotate = (layout: Layout, name: string, states: Map<string, ChartState>, parents: Set<string>) => {
  for (const s of states.values()) {
    if (parents.size && parents.has(tupleKey(s.path)))
      throw new Error(
        `The view's state() returned ${s.path.join(' / ')} both as a state and as a parent state${name ? ` in ${name}` : ''}. Give that state a child name of its own.`
      )
    s.breaks = breakList(layout, s)
    const groups = new Set<unknown>()
    for (const i of s.members) groups.add(layout.group(i))
    s.group = groups.size === 1 ? [...groups][0] : undefined
  }
}

const statesOf = (layout: Layout, r: number, name: string): Built => {
  const key = nth(layout.keys, r)
  const kind = nth(layout.kinds, r)
  const size = nth(layout.sizes, r)
  const states = new Map<string, ChartState>()
  const objectOf = new Array<ChartState>(size)
  const keyOf = new Array<string>(size)
  const position = new Int32Array(size)
  for (const i of layout.order) {
    const s = nth(layout.tla, i)
    const c = nth(kind, i)
    let o = objectOf[c]
    if (!o) {
      const k = nth(key, i)
      o = {
        path: regionOf(nth(layout.shapes, i), name),
        start: false,
        members: [],
        works: false,
        lead: false,
        repeats: false,
        breaks: [],
        group: undefined
      }
      objectOf[c] = o
      keyOf[c] = k
      position[c] = states.size
      states.set(k, o)
    }
    o.start ||= s.start
    o.works ||= layout.clean[i] === 1
    o.lead ||= layout.lead[i] === 1
    o.repeats ||= layout.looped[i] === 1
    o.members.push(i)
  }
  annotate(layout, name, states, parentsOf(states))
  return { states, objectOf, keyOf, position }
}

const movesOf = (layout: Layout, r: number, kind: Int32Array, position: Int32Array) => {
  const size = nth(layout.sizes, r)
  const moves: RegionMove[] = []
  const pairs = new Map<number, RegionMove>()
  for (const j of layout.sorted) {
    const f = nth(kind, nth(layout.from, j))
    const t = nth(kind, nth(layout.to, j))
    if (f === t && !loopAt(layout, j)) continue
    const text = nth(layout.drawnLabels, j)
    const pair = nth(position, f) * size + nth(position, t)
    let move = pairs.get(pair)
    while (move && move.text !== text) move = move.other
    if (!move) {
      move = { f, t, text, group: [], other: pairs.get(pair) }
      pairs.set(pair, move)
      moves.push(move)
    }
    if (layout.names.length > 1) move.group.push(j)
  }
  return moves
}

const wordsOf = (layout: Layout, others: number[]): Words => {
  const two = others.length === 1
  const tuple = (i: number) => {
    const t: string[] = []
    for (const o of others) t.push(nth(nth(layout.keys, o), i))
    return t
  }
  const text = (vs: Iterable<string>) => {
    const texts: string[] = []
    for (const v of vs) texts.push(unkey(v).join(' / '))
    return texts.sort(byText).join(two ? ' or ' : ', ')
  }
  const is = (o: number, vs: Set<string>) =>
    two ? `when ${text(vs)}` : `${nth(layout.names, o)} is ${vs.size > 1 ? 'one of ' : ''}${text(vs)}`
  const isNot = (o: number, vs: string[]) =>
    two ? `unless ${text(vs)}` : `${nth(layout.names, o)} is ${vs.length > 1 ? 'none of' : 'not'} ${text(vs)}`
  return { two, others, tuple, text, is, isNot }
}

const seenTuples = (tuplesAt: Map<number, number[]>, f: number, tuple: (i: number) => string[]) => {
  const seen: string[][] = []
  const seenKeys = new Set<string>()
  for (const i of must(tuplesAt, f)) {
    const t = tuple(i)
    const k = tupleKey(t)
    if (seenKeys.has(k)) continue
    seenKeys.add(k)
    seen.push(t)
  }
  return seen
}

const conditionsFor = (seen: string[][], takes: (t: string[]) => boolean, limit: number) => {
  const all: Set<string>[] = []
  const and: Set<string>[] = []
  const or: Set<string>[] = []
  for (let j = 0; j < limit; j++) {
    const values = new Set<string>()
    const taken = new Set<string>()
    const untaken = new Set<string>()
    for (const t of seen) {
      const v = nth(t, j)
      values.add(v)
      if (takes(t)) taken.add(v)
      else untaken.add(v)
    }
    const only = new Set<string>()
    for (const v of values) {
      if (!untaken.has(v)) only.add(v)
    }
    all.push(values)
    and.push(taken)
    or.push(only)
  }
  return { all, and, or }
}

const fits = (seen: string[][], takes: (t: string[]) => boolean, condition: Condition) => {
  for (const t of seen) if (holds(condition, t) !== takes(t)) return false
  return true
}

const andArrow = (
  move: RegionMove,
  fromKey: string,
  toKey: string,
  words: Words,
  all: Set<string>[],
  and: Set<string>[],
  condition: Condition
) => {
  const parts: string[] = []
  for (const [j, o] of words.others.entries()) {
    const yes = nth(and, j)
    const no: string[] = []
    for (const v of nth(all, j)) if (!yes.has(v)) no.push(v)
    if (no.length) parts.push(yes.size <= no.length ? words.is(o, yes) : words.isNot(o, no))
  }
  const arrow: Arrow = { from: fromKey, to: toKey, label: move.text, condition }
  const [first] = parts
  if (first !== undefined) arrow.when = words.two ? first : `when ${parts.join(' and ')}`
  return arrow
}

const orArrow = (
  move: RegionMove,
  fromKey: string,
  toKey: string,
  words: Words,
  or: Set<string>[],
  condition: Condition
) => {
  const parts: string[] = []
  for (const [j, o] of words.others.entries()) {
    const only = nth(or, j)
    if (only.size) parts.push(words.is(o, only))
  }
  return { from: fromKey, to: toKey, label: move.text, condition, when: `when ${parts.join(' or ')}` }
}

const arrowOf = (
  layout: Layout,
  move: RegionMove,
  keyOf: string[],
  words: Words,
  tuplesAt: Map<number, number[]>,
  seenAt: Map<number, string[][]>
): Arrow => {
  const fromKey = nth(keyOf, move.f)
  const toKey = nth(keyOf, move.t)
  const ok = new Set<string>()
  for (const j of move.group) ok.add(tupleKey(words.tuple(nth(layout.from, j))))
  const takes = (t: string[]) => ok.has(tupleKey(t))
  let seen = seenAt.get(move.f)
  if (!seen) {
    seen = seenTuples(tuplesAt, move.f, words.tuple)
    seenAt.set(move.f, seen)
  }
  const { all, and, or } = conditionsFor(seen, takes, words.others.length)
  const andHolds: Condition = { kind: 'and', otherKeys: and }
  const orHolds: Condition = { kind: 'or', otherKeys: or }
  if (fits(seen, takes, andHolds)) return andArrow(move, fromKey, toKey, words, all, and, andHolds)
  if (fits(seen, takes, orHolds)) return orArrow(move, fromKey, toKey, words, or, orHolds)
  return { from: fromKey, to: toKey, label: move.text, condition: { kind: 'tuples', otherTuples: ok } }
}

const arrowsOf = (layout: Layout, moves: RegionMove[], keyOf: string[], words: Words, kind: Int32Array) => {
  const tuplesAt = new Map<number, number[]>()
  if (layout.names.length > 1) for (const i of layout.order) append(tuplesAt, nth(kind, i), i)
  const seenAt = new Map<number, string[][]>()
  const arrows: Arrow[] = []
  for (const move of moves) {
    if (layout.names.length === 1) {
      arrows.push({ from: nth(keyOf, move.f), to: nth(keyOf, move.t), label: move.text, condition: anyRest })
      continue
    }
    arrows.push(arrowOf(layout, move, keyOf, words, tuplesAt, seenAt))
  }
  return arrows
}

const stepsOf = (arrows: Arrow[], moves: RegionMove[], objectOf: ChartState[]) => {
  const steps: ChartStep[] = []
  for (const [k, a] of arrows.entries()) {
    const { f, t } = nth(moves, k)
    steps.push({
      from: nth(objectOf, f).path,
      to: nth(objectOf, t).path,
      label: a.label,
      when: a.label.endsWith(']') ? undefined : a.when
    })
  }
  return steps
}

const buildRegion = (layout: Layout, r: number, name: string) => {
  const { states, objectOf, keyOf, position } = statesOf(layout, r, name)
  const kind = nth(layout.kinds, r)
  const moves = movesOf(layout, r, kind, position)
  const others: number[] = []
  for (let o = 0; o < layout.names.length; o++) if (o !== r) others.push(o)
  const arrows = arrowsOf(layout, moves, keyOf, wordsOf(layout, others), kind)
  const steps = stepsOf(arrows, moves, objectOf)
  const region: Region = { name, states: [...states.values()], steps, arrows }
  return { region, objects: objectOf }
}

const hideShared = (layout: Layout, dirty: Map<number | string, number>, objects: ChartState[][]) => {
  const hidden: ChartState[][] = []
  for (const i of dirty.values()) {
    const ps: ChartState[] = []
    for (const [r, kind] of layout.kinds.entries()) ps.push(nth(nth(objects, r), nth(kind, i)))
    let works = true
    for (const s of ps) works &&= s.works
    if (works) hidden.push(ps)
  }
  for (const ps of hidden) for (const s of ps) s.works = false
}

const outcomePaths = (found: Bug[]) => {
  const paths: string[] = []
  const loops: string[] = []
  for (const b of found) {
    if (b.loop !== 0) paths.push(b.rule.name)
    if (b.loop !== undefined) loops.push(b.rule.name)
  }
  return { paths, loops }
}

export function drawRegions(walk: Walk, labels: Labels, order: Int32Array, found: Bug[], view: View): Chart {
  const { layout, dirty } = layoutOf(walk, labels, order, found)
  const regions: Region[] = []
  const objects: ChartState[][] = []
  for (const [r, name] of layout.names.entries()) {
    const built = buildRegion(layout, r, name)
    regions.push(built.region)
    objects.push(built.objects)
  }
  hideShared(layout, dirty, objects)
  const { paths, loops } = outcomePaths(found)
  return {
    title: view.title,
    regions,
    notes: layout.notes,
    inside: insideCount(layout),
    quiet: layout.drawnLabels.length - layout.sorted.length,
    colors: view.colors ?? {},
    paths,
    loops
  }
}
