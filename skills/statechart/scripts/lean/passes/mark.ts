import {
  type Block,
  type Decl,
  type Doubt,
  doubtKey,
  type DoubtKind,
  type Event,
  type Facts,
  type Goal,
  type GoalId,
  hasSubtreeMark,
  isNativeAxiom,
  isStandardAxiom,
  type Mark,
  type Message,
  type Outside,
  type ProofTree,
  type RootBlock,
  type Script,
  spanContainsPlace,
  spanSize,
  type Step,
  type StepId,
  type Trust
} from '../ir.ts'

function innermostStepAt(steps: readonly Step[], at: { line: number; column: number }): StepId | undefined {
  let best: Step | undefined
  let bestSize = Number.MAX_SAFE_INTEGER
  for (const s of steps) {
    if (!spanContainsPlace(s.span, at)) continue
    const sz = spanSize(s.span)
    if (sz < bestSize) {
      best = s
      bestSize = sz
    }
  }
  return best?.id
}

function collectEvents(events: readonly Event[], out: Event[]): void {
  for (const ev of events) {
    out.push(ev)
    collectEvents(ev.children, out)
  }
}

type Taint = {
  kinds: Set<DoubtKind>
  keys: Set<string>
}

const emptyTaint = (): Taint => ({ kinds: new Set(), keys: new Set() })

const mergeTaint = (into: Taint, from: Taint): void => {
  for (const k of from.kinds) into.kinds.add(k)
  for (const key of from.keys) into.keys.add(key)
}

const addTaint = (map: Map<string, Taint>, name: string, from: Taint): void => {
  const entry = map.get(name) ?? emptyTaint()
  map.set(name, entry)
  mergeTaint(entry, from)
}

const outsideTaint = (o: Outside): Taint => {
  const taint = emptyTaint()
  for (const ax of o.axioms) {
    if (ax === 'sorryAx') {
      taint.kinds.add('sorry')
      if (o.name !== 'sorryAx') taint.keys.add(doubtKey({ kind: 'sorry', in: `${o.name} (${o.home})`, at: undefined }))
    } else if (!isStandardAxiom(ax)) {
      const kind = isNativeAxiom(ax) ? 'native' : 'axiom'
      taint.kinds.add(kind)
      taint.keys.add(doubtKey({ kind, name: ax }))
    }
  }
  return taint
}

const directDeclTaint = (d: Decl, targetUserName: string): Taint => {
  const taint = emptyTaint()
  const ownerFallback = d.visible || d.isUserDef ? d.userName : targetUserName
  for (const s of d.sorries) {
    const kind: 'error' | 'sorry' = s.synthetic ? 'error' : 'sorry'
    taint.kinds.add(kind)
    taint.keys.add(doubtKey({ kind, in: s.in ?? ownerFallback, at: s.at }))
  }
  if (d.kind !== 'axiom') return taint
  if (d.name === 'sorryAx') {
    taint.kinds.add('sorry')
  } else if (!isStandardAxiom(d.name)) {
    const kind: 'native' | 'axiom' = isNativeAxiom(d.name) ? 'native' : 'axiom'
    taint.kinds.add(kind)
    taint.keys.add(doubtKey({ kind, name: d.name }))
  }
  return taint
}

type TaintIndex = {
  target: string
  targetUserName: string
  declByName: ReadonlyMap<string, Decl>
  outsideByName: ReadonlyMap<string, Outside>
  taint: ReadonlyMap<string, Taint>
}

/** Everything a declaration reaches through its uses, other than the target and a sorryAx its own sorries explain. */
const reachedTaint = (index: TaintIndex, d: Decl): Taint => {
  const result = directDeclTaint(d, index.targetUserName)
  const seen = new Set<string>([d.name])
  const queue = d.uses.map((ref) => ({ ref, fromHasSorries: d.sorries.length > 0 }))
  for (const { ref, fromHasSorries } of queue) {
    if ((ref === 'sorryAx' && fromHasSorries) || seen.has(ref) || ref === index.target) continue
    seen.add(ref)
    const ext = index.outsideByName.get(ref)
    const sub = index.declByName.get(ref)
    if (ext) {
      const extTaint = index.taint.get(ext.name)
      if (extTaint) mergeTaint(result, extTaint)
    } else if (sub) {
      mergeTaint(result, directDeclTaint(sub, index.targetUserName))
      for (const next of sub.uses) {
        if (!seen.has(next)) queue.push({ ref: next, fromHasSorries: sub.sorries.length > 0 })
      }
    }
  }
  return result
}

function buildAllTaint(facts: Facts, trust: Trust, targetDoubt: Taint): Map<string, Taint> {
  const declByName = new Map(facts.decls.map((d) => [d.name, d]))
  const taint = new Map<string, Taint>()

  for (const [name, doubts] of trust.below) {
    if (doubts.length === 0) continue
    addTaint(taint, name, { kinds: new Set(doubts.map((d) => d.kind)), keys: new Set(doubts.map((d) => doubtKey(d))) })
  }
  for (const o of facts.outside) {
    const outside = outsideTaint(o)
    if (outside.kinds.size > 0) addTaint(taint, o.name, outside)
  }

  const index: TaintIndex = {
    target: facts.target,
    targetUserName: declByName.get(facts.target)?.userName ?? facts.target,
    declByName,
    outsideByName: new Map(facts.outside.map((o) => [o.name, o])),
    taint
  }
  for (const d of facts.decls) {
    if (d.name === facts.target) continue
    const reached = reachedTaint(index, d)
    if (reached.kinds.size > 0) addTaint(taint, d.name, reached)
  }

  const targetDecl = declByName.get(facts.target)
  if (targetDoubt.kinds.size > 0 && targetDecl) {
    for (const member of targetDecl.group) {
      if (member !== facts.target && declByName.has(member)) continue
      addTaint(taint, member, targetDoubt)
    }
  }
  return taint
}

type StepLookup = {
  goalId: GoalId
  allEvents: readonly Event[]
  stepById: ReadonlyMap<StepId, Step>
  facts: Facts
}

const targetErrors = (facts: Facts) =>
  facts.messages.filter((m) => m.severity === 'error' && spanContainsPlace(facts.targetSpan, m.at))

const firstLineOf = (text: string): string | undefined => text.split(/\r?\n/)[0]?.trim()

/** Text of the smallest step that an event with no assigned goals took and `accept` approves. Ties go to the later event. */
const smallestStepText = (input: StepLookup, accept: (ev: Event, step: Step) => boolean): string | undefined => {
  let best: { text: string; size: number } | undefined
  for (const ev of input.allEvents) {
    const step = input.stepById.get(ev.step)
    if (ev.assigned.length > 0 || !step || !accept(ev, step)) continue
    const size = spanSize(step.span)
    if (!best || size <= best.size) best = { text: step.text, size }
  }
  return best?.text
}

function findMatchingErrorStep(input: StepLookup): string | undefined {
  const errorMsgs = targetErrors(input.facts)
  return smallestStepText(
    input,
    (ev, step) => ev.before.includes(input.goalId) && errorMsgs.some((msg) => spanContainsPlace(step.span, msg.at))
  )
}

function findFailingStep(input: StepLookup): string | undefined {
  const matched = findMatchingErrorStep(input)
  if (matched !== undefined) return matched
  const first = smallestStepText(input, (ev) => ev.before[0] === input.goalId)
  if (first !== undefined) return first
  const [firstError] = targetErrors(input.facts)
  return (firstError && firstLineOf(firstError.text)) || undefined
}

type MarkContext = {
  goalById: ReadonlyMap<GoalId, Goal>
  stepById: ReadonlyMap<StepId, Step>
  tree: ProofTree
  facts: Facts
  allEvents: readonly Event[]
  allTaint: ReadonlyMap<string, Taint>
  sorrySteps: ReadonlySet<StepId>
  errorSteps: ReadonlySet<StepId>
  stepOwnDoubtKeys: ReadonlyMap<StepId, ReadonlySet<string>>
  directCoveredKeys: Set<string>
}

/** Marks that come from the block's own steps. Returns the error label to show. */
const markSteps = (ctx: MarkContext, block: Block, marks: Set<Mark>, childHasError: boolean): string | undefined => {
  let errorLabel = block.errorLabel
  for (const sid of block.steps) {
    if (ctx.sorrySteps.has(sid)) marks.add('sorry')
    if (ctx.errorSteps.has(sid) && !childHasError) {
      marks.add('error')
      errorLabel ??= ctx.stepById.get(sid)?.text
    }
    for (const k of ctx.stepOwnDoubtKeys.get(sid) ?? []) ctx.directCoveredKeys.add(k)
  }
  return errorLabel
}

/** Marks that come from how a leaf block's last goal ended. Returns the error label to show. */
const markLeaf = (ctx: MarkContext, block: Block, marks: Set<Mark>, label: string | undefined): string | undefined => {
  const lastGoal = ctx.goalById.get(block.last)
  if (block.into.length !== 0 || !lastGoal) return label
  if (ctx.tree.closes.has(block.last)) {
    if (lastGoal.closedBy === 'sorry') marks.add('sorry')
    else if (lastGoal.closedBy === 'error') marks.add('error')
    return label
  }
  const lookup: StepLookup = { goalId: lastGoal.id, allEvents: ctx.allEvents, stepById: ctx.stepById, facts: ctx.facts }
  const matchedError = findMatchingErrorStep(lookup)
  if (matchedError !== undefined) {
    marks.add('error')
    return label ?? matchedError
  }
  if (lastGoal.closedBy === 'error') {
    marks.add('error')
    return label ?? findFailingStep(lookup)
  }
  if (lastGoal.final === 'open') marks.add('open')
  else if (lastGoal.closedBy === 'sorry') marks.add('sorry')
  return label
}

const markRestsOn = (ctx: MarkContext, block: Block, marks: Set<Mark>, restsOnKinds: Set<DoubtKind>): void => {
  const hasOwnSorryOrError = marks.has('sorry') || marks.has('error')
  for (const sid of block.steps) {
    for (const name of ctx.stepById.get(sid)?.names ?? []) {
      const entry = ctx.allTaint.get(name)
      if ((name === 'sorryAx' && hasOwnSorryOrError) || !entry || entry.kinds.size === 0) continue
      marks.add('restsOn')
      for (const k of entry.kinds) restsOnKinds.add(k)
      for (const key of entry.keys) ctx.directCoveredKeys.add(key)
    }
  }
}

const visitBlock = (ctx: MarkContext, block: Block): Block => {
  const marks = new Set(block.marks)
  const restsOnKinds = new Set<DoubtKind>(block.restsOnKinds)
  const visitedInto = block.into.map((child) => visitBlock(ctx, child))
  const childHasError = visitedInto.some((c) => c.marks.has('error'))
  const afterSteps = markSteps(ctx, block, marks, childHasError)
  const errorLabel = markLeaf(ctx, block, marks, afterSteps)
  markRestsOn(ctx, block, marks, restsOnKinds)
  return { ...block, errorLabel, marks, restsOnKinds, into: visitedInto }
}

type StepDoubts = {
  sorrySteps: Set<StepId>
  errorSteps: Set<StepId>
  stepOwnDoubtKeys: Map<StepId, Set<string>>
}

/** Which steps carry the target's own sorries and errors, found by position. */
const locateStepDoubts = (input: {
  facts: Facts
  script: Script
  targetOwn: readonly Doubt[]
  targetErrorMsgs: readonly Message[]
}): StepDoubts => {
  const { facts, script } = input
  const found: StepDoubts = { sorrySteps: new Set(), errorSteps: new Set(), stepOwnDoubtKeys: new Map() }
  const recordKey = (sid: StepId, key: string): void => {
    const keys = found.stepOwnDoubtKeys.get(sid) ?? new Set<string>()
    found.stepOwnDoubtKeys.set(sid, keys.add(key))
  }
  const targetDecl = facts.decls.find((d) => d.name === facts.target)
  if (targetDecl) {
    for (const s of targetDecl.sorries) {
      const sid = s.at ? innermostStepAt(script.steps, s.at) : undefined
      if (sid === undefined) continue
      ;(s.synthetic ? found.errorSteps : found.sorrySteps).add(sid)
      recordKey(sid, doubtKey({ kind: s.synthetic ? 'error' : 'sorry', in: s.in ?? targetDecl.userName, at: s.at }))
    }
  }
  for (const d of input.targetOwn) {
    if ((d.kind !== 'sorry' && d.kind !== 'error') || !d.at) continue
    const sid = innermostStepAt(script.steps, d.at)
    if (sid !== undefined) recordKey(sid, doubtKey(d))
  }
  for (const msg of input.targetErrorMsgs) {
    const sid = innermostStepAt(script.steps, msg.at)
    if (sid !== undefined) found.errorSteps.add(sid)
  }
  return found
}

type TargetDoubts = {
  errorMsgs: Message[]
  below: Doubt[]
  own: Doubt[]
  taint: Taint
  required: Doubt[]
}

const summarizeTargetDoubts = (facts: Facts, trust: Trust): TargetDoubts => {
  const errorMsgs = targetErrors(facts)
  const below = trust.below.get(facts.target) ?? []
  const required = [...below, ...trust.paths.map((p) => p.doubt)]
  const kinds = new Set<DoubtKind>(required.map((d) => d.kind))
  if (errorMsgs.length > 0) kinds.add('error')
  return {
    errorMsgs,
    below,
    own: trust.own.get(facts.target) ?? [],
    taint: { kinds, keys: new Set(required.map((d) => doubtKey(d))) },
    required
  }
}

/** With no mark on any block, put the target's doubt on each root so the chart never looks clean. */
const markRootsWithTargetDoubt = (input: {
  roots: readonly RootBlock[]
  doubts: TargetDoubts
  trust: Trust
  firstError: string | undefined
}): RootBlock[] => {
  const { doubts } = input
  const hasError = doubts.errorMsgs.length > 0 || doubts.own.some((d) => d.kind === 'error')
  return input.roots.map(({ root, block }) => {
    const marks = new Set(block.marks)
    const restsOnKinds = new Set<DoubtKind>(block.restsOnKinds)
    let errorLabel = block.errorLabel
    if (hasError) {
      marks.add('error')
      errorLabel ??= input.firstError
    } else if (doubts.own.some((d) => d.kind === 'sorry')) {
      marks.add('sorry')
    } else {
      marks.add('restsOn')
      for (const d of doubts.below) restsOnKinds.add(d.kind)
      if (restsOnKinds.size === 0) {
        for (const p of input.trust.paths) restsOnKinds.add(p.doubt.kind)
      }
    }
    return { root, block: { ...block, marks, restsOnKinds, errorLabel } }
  })
}

export function analyzeProofMarks(input: {
  roots: RootBlock[]
  script: Script
  tree: ProofTree
  facts: Facts
  trust: Trust
}): { roots: RootBlock[]; unattributedDoubt: boolean } {
  const { roots, script, tree, facts, trust } = input
  const doubts = summarizeTargetDoubts(facts, trust)
  const allEvents: Event[] = []
  collectEvents(script.events, allEvents)

  const ctx: MarkContext = {
    goalById: new Map(script.goals.map((g) => [g.id, g])),
    stepById: new Map(script.steps.map((s) => [s.id, s])),
    tree,
    facts,
    allEvents,
    allTaint: buildAllTaint(facts, trust, doubts.taint),
    ...locateStepDoubts({ facts, script, targetOwn: doubts.own, targetErrorMsgs: doubts.errorMsgs }),
    directCoveredKeys: new Set()
  }
  const directMarked = roots.map(({ root, block }) => ({ root, block: visitBlock(ctx, block) }))

  const targetHasDoubt = trust.paths.length > 0 || doubts.below.length > 0
  const targetNeedsMark = targetHasDoubt || doubts.errorMsgs.length > 0
  const unattributedErrors = doubts.errorMsgs.filter((m) => innermostStepAt(script.steps, m.at) === undefined)
  const noDirectMark = !directMarked.some((r) => hasSubtreeMark(r.block))
  const missingDoubt = doubts.required.some((d) => !ctx.directCoveredKeys.has(doubtKey(d)))
  const unattributedDoubt =
    unattributedErrors.length > 0 || (targetNeedsMark && (noDirectMark || script.partial === true)) || missingDoubt

  if (targetNeedsMark && noDirectMark) {
    const firstError = unattributedErrors[0]
      ? firstLineOf(unattributedErrors[0].text)
      : doubts.errorMsgs[0] && firstLineOf(doubts.errorMsgs[0].text)
    return { roots: markRootsWithTargetDoubt({ roots: directMarked, doubts, trust, firstError }), unattributedDoubt }
  }
  return { roots: directMarked, unattributedDoubt }
}

export function markBlocks(input: {
  roots: RootBlock[]
  script: Script
  tree: ProofTree
  facts: Facts
  trust: Trust
}): RootBlock[] {
  return analyzeProofMarks(input).roots
}
