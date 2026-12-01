import type { Close, Event, Goal, GoalId, ProofTree, Script } from '../ir.ts'

type WalkResult = {
  closed: Set<GoalId>
  opened: Set<GoalId>
  entered: GoalId[]
}

const dedupe = (items: readonly GoalId[]): GoalId[] => {
  const seen = new Set<GoalId>()
  const out: GoalId[] = []
  for (const id of items) {
    if (seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

type Reach = ReadonlyMap<GoalId, GoalId[]>

const pickMine = (input: {
  ev: Event
  reach: Reach
  isGone: (id: GoalId) => boolean
  belowClosed: ReadonlySet<GoalId>
  afterSet: ReadonlySet<GoalId>
}): GoalId[] => {
  const { ev, reach, isGone, belowClosed, afterSet } = input
  const declaredSet = new Set<GoalId>(ev.declared)
  const beforeRank = new Map<GoalId, number>()
  for (const [i, g] of ev.before.entries()) {
    if (!beforeRank.has(g)) beforeRank.set(g, i)
  }
  const hasGoneReach = (g: GoalId): boolean => (reach.get(g) ?? []).some(isGone)
  return dedupe(ev.assigned)
    .filter((g) => !declaredSet.has(g) && !belowClosed.has(g) && !afterSet.has(g) && !isGone(g) && !hasGoneReach(g))
    .sort((a, b) => (beforeRank.get(a) ?? Number.MAX_SAFE_INTEGER) - (beforeRank.get(b) ?? Number.MAX_SAFE_INTEGER))
}

/** Subgoals this step declared that could be opened by one of its own closed goals. */
const buildPool = (input: {
  ev: Event
  mine: readonly GoalId[]
  childRoots: readonly GoalId[]
  reach: Reach
  rootSet: ReadonlySet<GoalId>
  belowOpened: ReadonlySet<GoalId>
  isGone: (id: GoalId) => boolean
}): GoalId[] => {
  const { ev, mine, childRoots, reach, rootSet, belowOpened, isGone } = input
  const declaredSet = new Set<GoalId>(ev.declared)
  const mineSet = new Set<GoalId>(mine)
  const poolRaw = [...childRoots, ...ev.after, ...mine.flatMap((g) => reach.get(g) ?? [])]
  return dedupe(poolRaw).filter(
    (c) => declaredSet.has(c) && !mineSet.has(c) && !rootSet.has(c) && !belowOpened.has(c) && !isGone(c)
  )
}

/** Split the pool among the closed goals by reach, then hand leftovers to the first one. */
const assignOpens = (input: {
  ev: Event
  mine: readonly GoalId[]
  pool: readonly GoalId[]
  reach: Reach
  notes: string[]
}): Map<GoalId, GoalId[]> => {
  const { ev, mine, pool, reach, notes } = input
  const claimed = new Set<GoalId>()
  const opensByGoal = new Map<GoalId, GoalId[]>()

  for (const g of mine) {
    const claimFrom = (accept: (c: GoalId) => boolean): GoalId[] => {
      const opens: GoalId[] = []
      for (const c of pool) {
        if (!accept(c) || claimed.has(c) || c === g) continue
        claimed.add(c)
        opens.push(c)
      }
      return opens
    }
    const reachOfG = reach.get(g)
    if (reachOfG !== undefined) {
      const reachSet = new Set<GoalId>(reachOfG)
      opensByGoal.set(
        g,
        claimFrom((c) => reachSet.has(c))
      )
    } else {
      opensByGoal.set(g, mine.length === 1 ? claimFrom(() => true) : [])
    }
  }

  const unclaimed = pool.filter((c) => !claimed.has(c))
  const [owner] = mine
  if (owner !== undefined && unclaimed.length > 0) {
    const list = opensByGoal.get(owner) ?? []
    for (const c of unclaimed) {
      if (c !== owner) list.push(c)
    }
    opensByGoal.set(owner, list)
    if (reach.size > 0 && mine.length > 1) {
      notes.push(`Step ${ev.step} attached ${unclaimed.length} subgoal(s) via fallback to goal ${owner}.`)
    }
  }
  return opensByGoal
}

export function attribute(script: Script): ProofTree {
  const goalById = new Map<GoalId, Goal>(script.goals.map((g) => [g.id, g]))
  const rootSet = new Set<GoalId>(script.roots.map((r) => r.goal))
  const closes = new Map<GoalId, Close>()
  const notes: string[] = []

  const isGone = (id: GoalId): boolean => goalById.get(id)?.final === 'gone'

  const walk = (ev: Event): WalkResult => {
    const belowClosed = new Set<GoalId>()
    const belowOpened = new Set<GoalId>()
    const childEnteredRaw: GoalId[] = []

    for (const child of ev.children) {
      const sub = walk(child)
      for (const g of sub.closed) belowClosed.add(g)
      for (const g of sub.opened) belowOpened.add(g)
      for (const g of sub.entered) childEnteredRaw.push(g)
    }

    const afterSet = new Set<GoalId>(ev.after)
    for (const g of ev.after) {
      if (belowClosed.delete(g)) closes.delete(g)
    }

    const childRoots = dedupe(childEnteredRaw).filter((g) => !belowOpened.has(g) && !isGone(g) && !afterSet.has(g))
    const reach: Reach = new Map(ev.reach)
    const mine = pickMine({ ev, reach, isGone, belowClosed, afterSet })

    const opened = new Set<GoalId>(belowOpened)
    if (mine.length > 0) {
      const pool = buildPool({ ev, mine, childRoots, reach, rootSet, belowOpened, isGone })
      const opensByGoal = assignOpens({ ev, mine, pool, reach, notes })
      for (const g of mine) {
        const opens = opensByGoal.get(g) ?? []
        closes.set(g, { step: ev.step, opens })
        for (const c of opens) opened.add(c)
      }
    }

    const closed = new Set<GoalId>([...belowClosed, ...mine])
    const assignedSet = new Set<GoalId>(ev.assigned)
    const entered = dedupe([...mine, ...childRoots, ...ev.before]).filter(
      (g) => !opened.has(g) && (assignedSet.has(g) || closed.has(g) || ev.before.includes(g))
    )
    return { closed, opened, entered }
  }

  for (const ev of script.events) walk(ev)

  return { roots: script.roots, closes, notes }
}
