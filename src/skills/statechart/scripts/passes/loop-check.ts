import {
  type Arrow,
  append,
  type Bug,
  type Chart,
  holds,
  type Labels,
  loopOf,
  must,
  nth,
  type Rule,
  tupleKey,
  unkey,
  type Walk
} from '../ir.ts'

type Reach = {
  keys: string[][]
  arrowsFrom: Map<string, Arrow[]>[]
  stepsFrom: Map<number, number[]>
  drawnLabels: string[]
  to: Int32Array
  inLoop: Set<string>
  twins: number[]
}

const follows = (reach: Reach, a: Arrow, own: string[], twin: number) => {
  for (const j of reach.stepsFrom.get(twin) ?? []) {
    if (reach.drawnLabels[j] === a.label && own[nth(reach.to, j)] === a.to) return true
  }
  return false
}

const takes = (reach: Reach, a: Arrow, own: string[]) => reach.twins.some((twin) => follows(reach, a, own, twin))

const nextTuple = (keys: string[][], i: number, r: number, to: string) => {
  const next: string[] = []
  for (const [o, k] of keys.entries()) next.push(o === r ? to : nth(k, i))
  return next
}

const checkRegion = (reach: Reach, r: number, name: string, i: number, rule: Rule) => {
  const own = nth(reach.keys, r)
  const rest: string[] = []
  for (const [o, k] of reach.keys.entries()) if (o !== r) rest.push(nth(k, i))
  for (const a of nth(reach.arrowsFrom, r).get(nth(own, i)) ?? []) {
    if (!holds(a.condition, rest)) continue
    const next = nextTuple(reach.keys, i, r, a.to)
    if (reach.inLoop.has(tupleKey(next)) || takes(reach, a, own)) continue
    throw new Error(
      `The chart draws the step ${a.label} out of ${name ? `${name} ` : ''}${unkey(a.from).join(' / ')}, but the ${rule.name} loop cannot take it there. Show in a label what stops it.`
    )
  }
}

export function loopCheck(
  { regions, loops }: Chart,
  { names, keys, drawnLabels, sorted }: Labels,
  { index, from, to }: Walk,
  found: Bug[]
) {
  const combo = (i: number) => tupleKey(keys.map((k) => nth(k, i)))
  const stepsFrom = new Map<number, number[]>()
  const arrowsFrom: Map<string, Arrow[]>[] = []
  if (loops.length) {
    for (const j of sorted) append(stepsFrom, from[j], j)
    for (const { arrows } of regions) {
      const out = new Map<string, Arrow[]>()
      for (const a of arrows) append(out, a.from, a)
      arrowsFrom.push(out)
    }
  }
  for (const b of found) {
    if (b.loop === undefined) continue
    const inLoop = new Set<string>()
    const twinsOf = new Map<string, number[]>()
    for (const i of loopOf(b, index)) {
      inLoop.add(combo(i))
      append(twinsOf, combo(i), i)
    }
    for (const i of loopOf(b, index)) {
      const reach: Reach = { keys, arrowsFrom, stepsFrom, drawnLabels, to, inLoop, twins: must(twinsOf, combo(i)) }
      for (const [r, name] of names.entries()) checkRegion(reach, r, name, i, b.rule)
    }
  }
}
