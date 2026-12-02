import { type Arrow, append, holds, type Labels, nth, type Region, tupleKey, unkey, type Walk } from '../ir.ts'

type Move = { from: string[]; text: string; to: string[] }
type Enabled = { i: number; a: Arrow }
type Combination = { parts: string[]; key: string }

const addMove = (moves: Map<string, Move>, move: Move) => moves.set(tupleKey([move.from, move.text, move.to]), move)

const combine = (groups: Enabled[][], options: Enabled[]) => {
  const next: Enabled[][] = []
  for (const group of groups) for (const option of options) next.push([...group, option])
  return next
}

const grouped = (enabled: Enabled[], together: boolean) => {
  if (!together) return enabled.map((move): Enabled[] => [move])
  const byRegion = new Map<number, Enabled[]>()
  for (const move of enabled) append(byRegion, move.i, move)
  let groups: Enabled[][] = [[]]
  for (const options of byRegion.values()) groups = combine(groups, options)
  return groups
}

const addMoves = (drawn: Map<string, Move>, from: string[], text: string, enabled: Enabled[], together: boolean) => {
  for (const group of grouped(enabled, together)) {
    const to = [...from]
    for (const { i, a } of group) to[i] = a.to
    addMove(drawn, { from, text, to })
  }
}

const drawnMoves = (regions: Region[], combos: Map<string, Combination>, together: Set<string>) => {
  const drawn = new Map<string, Move>()
  for (const c of combos.values()) {
    const enabled = new Map<string, Enabled[]>()
    for (const [i, r] of regions.entries()) {
      const rest: string[] = []
      for (const [k, key] of c.parts.entries()) if (k !== i) rest.push(key)
      for (const a of r.arrows) {
        if (a.from === c.parts[i] && holds(a.condition, rest)) append(enabled, a.label, { i, a })
      }
    }
    for (const [text, list] of enabled) addMoves(drawn, c.parts, text, list, together.has(text))
  }
  return drawn
}

export function regionsLie(
  regions: Region[],
  { names, keys, sorted, drawnLabels, together }: Labels,
  { from, to, starts, states }: Walk,
  order: Int32Array
) {
  if (names.length < 2) return undefined
  const combinations = states.map((_, i) => {
    const parts = keys.map((k) => nth(k, i))
    return { parts, key: tupleKey(parts) }
  })
  const words = (c: string[]) => {
    const parts: string[] = []
    for (const [i, name] of names.entries()) parts.push(`${name} ${unkey(nth(c, i)).join(' / ')}`)
    return parts.join(', ')
  }
  let product: string[][] = [[]]
  for (const r of regions) {
    const next: string[][] = []
    for (const c of product) for (const s of r.states) if (s.start) next.push([...c, tupleKey(s.path)])
    product = next
  }
  const realStarts = new Set<string>()
  for (const i of starts) realStarts.add(nth(combinations, i).key)
  for (const c of product)
    if (!realStarts.has(tupleKey(c))) return `The regions chart starts at ${words(c)}, where the model never starts.`
  for (const [i, r] of regions.entries())
    for (const a of r.arrows)
      if (a.condition.kind === 'tuples')
        return `In ${names[i]}, ${a.label} from ${unkey(a.from).join(' / ')} depends on the other regions in a way that one "and" or "or" condition cannot say.`
  const real = new Map<string, Move>()
  for (const j of sorted) {
    const before = nth(combinations, nth(from, j))
    const after = nth(combinations, nth(to, j))
    if (before.key !== after.key) addMove(real, { from: before.parts, text: nth(drawnLabels, j), to: after.parts })
  }
  const combos = new Map<string, Combination>()
  for (const i of order) {
    const combination = nth(combinations, i)
    combos.set(combination.key, combination)
  }
  const drawn = drawnMoves(regions, combos, together)
  for (const [k, extra] of drawn)
    if (!real.has(k))
      return `The regions chart lets ${words(extra.from)} go to ${words(extra.to)} by ${extra.text}, which the model never does.`
  for (const [k, missing] of real)
    if (!drawn.has(k))
      return `The model goes from ${words(missing.from)} to ${words(missing.to)} by ${missing.text}, which the regions chart cannot show.`
  return undefined
}
