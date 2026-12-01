import {
  type Block,
  type Drawn,
  type FoldedEntry,
  type Goal,
  type GoalId,
  hasSubtreeMark,
  type Hyp,
  hypSig,
  isTypeBinder,
  type RootBlock,
  type RootDrawn,
  type Script,
  type Step,
  type StepId
} from '../ir.ts'

const hypMap = (goal: Goal, hyps: readonly Hyp[]): Map<string, string> =>
  new Map(
    goal.hyps.flatMap((hid) => {
      const h = hyps[hid]
      return h ? [[h.name, hypSig(h)] as const] : []
    })
  )

/** Hypotheses `goal` has beyond `base`, tagged with `prefix`. Type binders are ignored. */
const addedHyps = (prefix: string, base: Goal, goal: Goal, hyps: readonly Hyp[]): string[] => {
  const baseMap = hypMap(base, hyps)
  return goal.hyps.flatMap((hid) => {
    const h = hyps[hid]
    if (!h || isTypeBinder(h)) return []
    const sig = hypSig(h)
    return baseMap.get(h.name) === sig ? [] : [`${prefix}:${h.name}:${sig}`]
  })
}

function branchGoalSig(input: {
  entryGoal: Goal | undefined
  lastGoal: Goal | undefined
  parentLastGoal: Goal | undefined
  hyps: readonly Hyp[]
}): string {
  const { entryGoal, lastGoal, parentLastGoal, hyps } = input
  if (!entryGoal) return ''
  const added = [
    ...(parentLastGoal ? addedHyps('e', parentLastGoal, entryGoal, hyps) : []),
    ...(lastGoal && lastGoal.id !== entryGoal.id ? addedHyps('m', entryGoal, lastGoal, hyps) : [])
  ]
  return `${entryGoal.target}\0${added.join('\n')}`
}

type Ctx = {
  goalById: ReadonlyMap<GoalId, Goal>
  stepById: ReadonlyMap<StepId, Step>
  hyps: readonly Hyp[]
}

const lastGoalOf = (ctx: Ctx, block: Drawn): Goal | undefined =>
  ctx.goalById.get(block.last) ?? ctx.goalById.get(block.entry)

const goalSigOf = (ctx: Ctx, block: Drawn, parentLastGoal: Goal | undefined): string =>
  branchGoalSig({
    entryGoal: ctx.goalById.get(block.entry),
    lastGoal: ctx.goalById.get(block.last),
    parentLastGoal,
    hyps: ctx.hyps
  })

const stepSignature = (ctx: Ctx, block: Drawn): string =>
  block.steps
    .map((sid) => {
      const text = ctx.stepById.get(sid)?.text ?? `#${sid}`
      const inl = block.inlined.get(sid)
      return inl && inl.length > 0 ? `${text}[${inl.join(';')}]` : text
    })
    .join('\n')

const subtreeSignature = (ctx: Ctx, block: Drawn): string => {
  const childSigs = block.into.map((c) => `${c.times}:${subtreeSignature(ctx, c)}`).join(',')
  return `${stepSignature(ctx, block)}|${block.errorLabel ?? ''}|(${childSigs})`
}

const subtreeGoalSig = (ctx: Ctx, block: Drawn, parentLastGoal: Goal | undefined): string => {
  const ownLast = lastGoalOf(ctx, block)
  const childSigs = block.into.map((c) => subtreeGoalSig(ctx, c, ownLast)).join(',')
  return `${goalSigOf(ctx, block, parentLastGoal)}|(${childSigs})`
}

const hasErrorInSubtree = (block: Drawn): boolean =>
  block.errorLabel !== undefined || block.into.some(hasErrorInSubtree)

/** Pairwise merge of the children both blocks have, in order. Extra children of either side stay as they are. */
const mergeChildren = (ctx: Ctx, target: Drawn, extra: Drawn): Drawn[] => {
  const targetLast = lastGoalOf(ctx, target)
  const extraLast = lastGoalOf(ctx, extra)
  return target.into.map((child, i) => {
    const other = extra.into[i]
    return other ? mergeChildSubtree(ctx, { target: child, extra: other, targetLast, extraLast }) : child
  })
}

const mergeTags = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])]

const mergeChildSubtree = (
  ctx: Ctx,
  input: { target: Drawn; extra: Drawn; targetLast: Goal | undefined; extraLast: Goal | undefined }
): Drawn => {
  const { target, extra } = input
  const sigsDiffer = goalSigOf(ctx, target, input.targetLast) !== goalSigOf(ctx, extra, input.extraLast)
  return {
    ...target,
    differentGoals: target.differentGoals || extra.differentGoals || sigsDiffer,
    tags: mergeTags(target.tags, extra.tags),
    foldedEntries: [...target.foldedEntries, ...extra.foldedEntries],
    into: mergeChildren(ctx, target, extra)
  }
}

const mergeInto = (ctx: Ctx, target: Drawn, extra: Drawn, differentGoals: boolean): Drawn => ({
  ...target,
  times: target.times + extra.times,
  differentGoals: differentGoals || target.differentGoals || extra.differentGoals,
  tags: mergeTags(target.tags, extra.tags),
  foldedEntries: [...target.foldedEntries, ...extra.foldedEntries],
  into: mergeChildren(ctx, target, extra)
})

type ChildItem = {
  drawn: Drawn
  foldable: boolean
  tacticSig: string
  goalSig: string
}

/** Merge children with identical tactics and goals. Marked or failing subtrees never merge. */
const mergeExact = (ctx: Ctx, items: readonly ChildItem[]): ChildItem[] => {
  const merged: ChildItem[] = []
  const indexByKey = new Map<string, number>()
  for (const item of items) {
    const key = `${item.tacticSig}\u0001${item.goalSig}`
    const at = item.foldable ? indexByKey.get(key) : undefined
    const existing = at === undefined ? undefined : merged[at]
    if (at !== undefined && existing) {
      merged[at] = { ...existing, drawn: mergeInto(ctx, existing.drawn, item.drawn, false) }
      continue
    }
    if (item.foldable) indexByKey.set(key, merged.length)
    merged.push(item)
  }
  return merged
}

const MIN_TACTIC_GROUP = 3

/** Fold groups of three or more children that run the same tactics, even on different goals. */
const mergeByTactic = (ctx: Ctx, items: readonly ChildItem[]): Drawn[] => {
  const counts = new Map<string, number>()
  for (const item of items) {
    if (item.foldable) counts.set(item.tacticSig, (counts.get(item.tacticSig) ?? 0) + item.drawn.times)
  }
  const merged: Drawn[] = []
  const indexByTactic = new Map<string, number>()
  for (const item of items) {
    const at = indexByTactic.get(item.tacticSig)
    const existing = at === undefined ? undefined : merged[at]
    if (!item.foldable || (counts.get(item.tacticSig) ?? 0) < MIN_TACTIC_GROUP) {
      merged.push(item.drawn)
    } else if (at !== undefined && existing) {
      merged[at] = mergeInto(ctx, existing, item.drawn, true)
    } else {
      indexByTactic.set(item.tacticSig, merged.length)
      merged.push(item.drawn)
    }
  }
  return merged
}

const convert = (ctx: Ctx, block: Block): Drawn => {
  const parentLastGoal = ctx.goalById.get(block.last) ?? ctx.goalById.get(block.entry)
  const items: ChildItem[] = block.into
    .map((child) => convert(ctx, child))
    .map((drawn) => {
      const foldable = !hasSubtreeMark(drawn) && !hasErrorInSubtree(drawn)
      return {
        drawn,
        foldable,
        tacticSig: foldable ? subtreeSignature(ctx, drawn) : '',
        goalSig: foldable ? subtreeGoalSig(ctx, drawn, parentLastGoal) : ''
      }
    })

  const tag = ctx.goalById.get(block.entry)?.tag
  const ownEntry: FoldedEntry = {
    entry: block.entry,
    last: block.last,
    tag,
    steps: [...block.steps],
    inlined: new Map(block.inlined),
    errorLabel: block.errorLabel
  }
  return {
    ...block,
    into: mergeByTactic(ctx, mergeExact(ctx, items)),
    times: 1,
    tags: tag ? [tag] : [],
    differentGoals: false,
    foldedEntries: [ownEntry],
    hidden: undefined
  }
}

export function foldSiblings(input: { roots: RootBlock[]; script: Script }): RootDrawn[] {
  const { roots, script } = input
  const ctx: Ctx = {
    goalById: new Map(script.goals.map((g) => [g.id, g])),
    stepById: new Map(script.steps.map((s) => [s.id, s])),
    hyps: script.hyps
  }
  return roots.map(({ root, block }) => ({ root, block: convert(ctx, block) }))
}
