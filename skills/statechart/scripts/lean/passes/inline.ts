import {
  type Block,
  type Goal,
  type GoalId,
  type RootBlock,
  type Script,
  spanStrictlyInside,
  type Step,
  type StepId
} from '../ir.ts'

const absorb = (block: Block, cont: Block): Block => {
  const inlined = new Map(block.inlined)
  for (const [k, v] of cont.inlined) inlined.set(k, [...(inlined.get(k) ?? []), ...v])
  return {
    ...block,
    steps: [...block.steps, ...cont.steps],
    inlined,
    marks: new Set([...block.marks, ...cont.marks]),
    restsOnKinds: cont.restsOnKinds
      ? new Set([...(block.restsOnKinds ?? []), ...cont.restsOnKinds])
      : block.restsOnKinds,
    errorLabel: cont.errorLabel ?? block.errorLabel,
    last: cont.last,
    into: cont.into
  }
}

type Inlined = { block: Block; again: boolean }

type Look = { goalById: ReadonlyMap<GoalId, Goal>; stepById: ReadonlyMap<StepId, Step> }

const firstStep = (look: Look, block: Block): Step | undefined => {
  const [id] = block.steps
  return id === undefined ? undefined : look.stepById.get(id)
}

const spawnedOneStepText = (look: Look, parentStep: Step, child: Block): string | undefined => {
  if (child.into.length !== 0 || child.steps.length !== 1) return undefined
  if (child.marks.size !== 0 || child.errorLabel !== undefined) return undefined
  const goal = look.goalById.get(child.last)
  if (goal && goal.closedBy !== 'proof') return undefined
  const childStep = firstStep(look, child)
  return childStep && spanStrictlyInside(parentStep.span, childStep.span) ? childStep.text : undefined
}

const isInsideParent = (look: Look, parentStep: Step, child: Block): boolean => {
  const first = firstStep(look, child)
  return first !== undefined && spanStrictlyInside(parentStep.span, first.span)
}

/** Fold spawned one-step sub-proofs of the block's last step. `again` is set when it absorbed its continuation. */
const inlineOnce = (look: Look, block: Block): Inlined => {
  const lastStepId = block.steps.at(-1)
  const parentStep = lastStepId === undefined ? undefined : look.stepById.get(lastStepId)
  if (lastStepId === undefined || !parentStep || block.into.length <= 1) return { block, again: false }
  if (!block.into.some((child) => !isInsideParent(look, parentStep, child))) return { block, again: false }

  const foldedTexts = [...(block.inlined.get(lastStepId) ?? [])]
  const remaining: Block[] = []
  for (const child of block.into) {
    const text = spawnedOneStepText(look, parentStep, child)
    if (text === undefined) remaining.push(child)
    else foldedTexts.push(text)
  }
  if (remaining.length === block.into.length) return { block, again: false }

  const folded: Block = { ...block, inlined: new Map(block.inlined).set(lastStepId, foldedTexts) }
  const [cont, extra] = remaining
  if (cont === undefined || extra !== undefined) return { block: { ...folded, into: remaining }, again: false }
  return { block: absorb(folded, cont), again: true }
}

export function inlineBlocks(input: { roots: RootBlock[]; script: Script }): RootBlock[] {
  const { roots, script } = input
  const look: Look = {
    goalById: new Map(script.goals.map((g) => [g.id, g])),
    stepById: new Map(script.steps.map((s) => [s.id, s]))
  }

  const transform = (raw: Block): Block => {
    let current: Block = {
      ...raw,
      steps: [...raw.steps],
      inlined: new Map(raw.inlined),
      marks: new Set(raw.marks),
      restsOnKinds: new Set(raw.restsOnKinds),
      into: raw.into.map(transform)
    }
    for (;;) {
      const next = inlineOnce(look, current)
      current = next.block
      if (!next.again) return current
    }
  }

  return roots.map(({ root, block }) => ({ root, block: transform(block) }))
}
