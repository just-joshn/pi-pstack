import {
  BLOCK_HYPS,
  branchStatusOf,
  type BudgetedBlocks,
  type BranchViewAnswer,
  type CheckedLeanView,
  clipLine,
  type DoubtKind,
  type Drawn,
  type Facts,
  type Flow,
  type FlowEdge,
  type FlowNode,
  type FlowShape,
  type Goal,
  type GoalId,
  hasSubtreeMark,
  humanCaseTag,
  type Hyp,
  type LemmaGraph,
  LINE_WIDTH,
  type Mark,
  type Script,
  shortName,
  type Step,
  type StepId,
  stripCasePrefix,
  dependsOnLabel
} from '../ir.ts'
import {
  hypLine,
  invokedLemmas,
  midBoxAssumptions,
  newAssumptions,
  orderHypsForDisplay,
  tacticLines,
  trustBadgeOf
} from './proof-text.ts'

type RootWhere = 'body' | 'term' | 'termination'

const STATUS_MARKS: readonly Mark[] = ['error', 'sorry', 'open', 'restsOn']
const SEPARATOR = '────────'
const LABEL_WIDTH = 120
const MAX_LEMMAS_SHOWN = 3
const CASE_LABEL_WIDTH = 36
const CASE_LABEL_WIDTH_CUSTOM = 64

type Chart = {
  script: Script
  goalById: ReadonlyMap<GoalId, Goal>
  stepById: ReadonlyMap<StepId, Step>
  graph: LemmaGraph
  targetClean: boolean
  allowProven: boolean
  tactics: boolean
  view: CheckedLeanView | undefined
  isPartial: boolean
}

/** Where one block sits in its tree. */
type Frame = {
  block: Drawn
  stableId: string
  parentId: string | undefined
  parentLastGoal: Goal | undefined
  ancestorRawTags: readonly string[]
  ancestorTainted: boolean
  depth: number
  isRoot: boolean
  rootWhere: RootWhere
}

/** What the box text needs to know about one block. */
type Box = {
  frame: Frame
  entryGoal: Goal | undefined
  entryAdded: Hyp[]
  midAdded: Hyp[]
  usedLemmas: string[]
  badge: string | undefined
  isLeaf: boolean
  allowProven: boolean
}

type Emitted = { nodes: FlowNode[]; edges: FlowEdge[]; next: number }

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

const foldedLine = (box: Box): string => {
  const { block, ancestorRawTags } = box.frame
  const tags = block.tags
    .map((t) => humanCaseTag(stripCasePrefix({ rawTag: t, ancestorTags: ancestorRawTags })))
    .join(', ')
  return clipLine(`×${block.times}${tags ? ` (${tags})` : ''}`, LINE_WIDTH)
}

/** Assumptions the box shows, capped at BLOCK_HYPS, and a line for the ones left out. */
const shownAssumptions = (box: Box) => {
  const shownEntry = box.entryAdded.slice(0, BLOCK_HYPS).map((h) => hypLine('+ ', h))
  const room = Math.max(0, BLOCK_HYPS - shownEntry.length)
  const shownMid = box.midAdded.slice(0, room).map((h) => hypLine('+ ', h))
  const omitted = box.entryAdded.length + box.midAdded.length - shownEntry.length - shownMid.length
  const omittedLine = omitted > 0 ? `+${omitted} more ${omitted === 1 ? 'assumption' : 'assumptions'}` : undefined
  return { shownEntry, shownMid, omittedLine }
}

const hiddenBoxLines = (frame: Frame, chart: Chart): string[] => {
  const { block, ancestorTainted } = frame
  const hidden = block.hidden ?? { steps: 0, cases: 0 }
  const suffix = chart.targetClean && chart.allowProven && !ancestorTainted ? ', all proven' : ''
  return [
    ...(block.times > 1 ? [`×${block.times}`] : []),
    `${plural(hidden.steps, 'step', 'steps')}, ${plural(hidden.cases, 'case', 'cases')}${suffix}`
  ]
}

const viewBoxLines = (box: Box, branchView: BranchViewAnswer): string[] => [
  ...(box.frame.block.times > 1 ? [`×${box.frame.block.times}`] : []),
  clipLine(branchView.label, LABEL_WIDTH),
  ...(branchView.detail === undefined ? [] : [SEPARATOR, clipLine(branchView.detail, LABEL_WIDTH)]),
  ...(box.badge === undefined ? [] : [box.badge])
]

const tacticsBoxLines = (box: Box, chart: Chart): string[] => {
  const { block, parentLastGoal } = box.frame
  const { entryGoal } = box
  const { shownEntry, shownMid, omittedLine } = shownAssumptions(box)
  const goalLines = block.differentGoals
    ? []
    : [
        ...shownEntry,
        ...(entryGoal && (!parentLastGoal || entryGoal.target !== parentLastGoal.target)
          ? [clipLine(`⊢ ${entryGoal.target}`, LINE_WIDTH)]
          : []),
        ...shownMid,
        ...(omittedLine === undefined ? [] : [omittedLine])
      ]
  const steps = tacticLines(block, chart.stepById)
  const lines = [
    ...(block.times > 1 ? [foldedLine(box)] : []),
    ...goalLines,
    ...(goalLines.length > 0 && steps.length > 0 ? [SEPARATOR] : []),
    ...steps,
    ...(box.badge === undefined ? [] : [box.badge])
  ]
  return lines.length === 0 ? ['Goal'] : lines
}

const summaryBoxLines = (box: Box): string[] => {
  const { block, parentLastGoal, isRoot } = box.frame
  const { entryGoal, usedLemmas } = box
  const extra = usedLemmas.length > MAX_LEMMAS_SHOWN ? ` (+${usedLemmas.length - MAX_LEMMAS_SHOWN})` : ''
  const summary = [
    ...(usedLemmas.length > 0
      ? [clipLine(`uses ${usedLemmas.slice(0, MAX_LEMMAS_SHOWN).join(', ')}${extra}`, LINE_WIDTH)]
      : []),
    ...(box.badge === undefined ? (box.isLeaf && box.allowProven ? ['Proven'] : []) : [box.badge])
  ]
  const { shownEntry, shownMid, omittedLine } = shownAssumptions(box)
  const showsGoal =
    entryGoal &&
    (isRoot ||
      !parentLastGoal ||
      entryGoal.target !== parentLastGoal.target ||
      (shownEntry.length === 0 && shownMid.length === 0 && summary.length === 0))
  const claim = block.differentGoals
    ? []
    : [
        ...shownEntry,
        ...(showsGoal ? [clipLine(entryGoal.target, LINE_WIDTH)] : []),
        ...shownMid,
        ...(omittedLine === undefined ? [] : [omittedLine])
      ]
  const lines = [
    ...(block.times > 1 ? [foldedLine(box)] : []),
    ...claim,
    ...((claim.length > 0 || block.times > 1) && summary.length > 0 ? [SEPARATOR] : []),
    ...summary
  ]
  if (lines.length > 0) return lines
  return [box.isLeaf ? (box.allowProven ? 'Proven' : 'Unverified') : 'Subcase']
}

const boxClasses = (box: Box, chart: Chart): string[] => {
  const { block, isRoot, rootWhere } = box.frame
  const root = isRoot
    ? [rootWhere === 'termination' ? 'termRoot' : chart.isPartial || rootWhere === 'term' ? 'subRoot' : 'goalRoot']
    : []
  const status = STATUS_MARKS.find((mark) => block.marks.has(mark))
  if (status !== undefined) return [...root, status]
  if (block.times > 1) return [...root, 'folded']
  return box.isLeaf && !isRoot && box.allowProven ? [...root, 'closed'] : root
}

const boxShape = (box: Box): FlowShape => {
  const { block, isRoot } = box.frame
  if (block.marks.has('error') || block.marks.has('sorry') || block.marks.has('open')) return 'hexagon'
  return isRoot || (box.isLeaf && block.marks.size === 0) ? 'round' : 'box'
}

const makeBox = (chart: Chart, frame: Frame): Box => {
  const { block, parentLastGoal } = frame
  const entryGoal = chart.goalById.get(block.entry)
  const hyps = chart.script.hyps
  const entryAdded =
    entryGoal && !block.differentGoals ? orderHypsForDisplay(newAssumptions({ entryGoal, parentLastGoal, hyps })) : []
  const midAdded =
    entryGoal && !block.differentGoals
      ? midBoxAssumptions({ entryGoal, lastGoal: chart.goalById.get(block.last), entryAdded, hyps })
      : []
  return {
    frame,
    entryGoal,
    entryAdded,
    midAdded,
    usedLemmas: invokedLemmas({ block, stepById: chart.stepById, graph: chart.graph }),
    badge: trustBadgeOf(block),
    isLeaf: block.into.length === 0,
    allowProven: chart.allowProven && !frame.ancestorTainted
  }
}

const askView = (chart: Chart, box: Box): BranchViewAnswer | undefined => {
  const { block, stableId, ancestorRawTags, depth, isRoot } = box.frame
  const rawStepTexts = block.steps.flatMap((sid) => {
    const text = chart.stepById.get(sid)?.text
    return text === undefined ? [] : [text]
  })
  const [rawPrimaryTag] = block.tags
  const humanPrimaryTag =
    rawPrimaryTag === undefined
      ? undefined
      : humanCaseTag(stripCasePrefix({ rawTag: rawPrimaryTag, ancestorTags: ancestorRawTags }))
  return chart.view?.branch?.({
    id: stableId,
    goal: block.differentGoals ? '' : (box.entryGoal?.target ?? ''),
    newHyps: [...box.entryAdded, ...box.midAdded].map((h) => ({ ...h })),
    tactics: rawStepTexts,
    lemmas: [...box.usedLemmas],
    status: branchStatusOf(block.marks),
    caseTag: humanPrimaryTag,
    rawCaseTag: rawPrimaryTag,
    depth,
    isRoot,
    isLeaf: box.isLeaf,
    times: block.times
  })
}

const boxNode = (chart: Chart, frame: Frame, id: string): FlowNode => {
  if (frame.block.hidden) return { id, lines: hiddenBoxLines(frame, chart), shape: 'stub', classes: ['stub'] }
  const box = makeBox(chart, frame)
  const branchView = askView(chart, box)
  let lines: string[]
  if (branchView !== undefined) lines = viewBoxLines(box, branchView)
  else lines = chart.tactics ? tacticsBoxLines(box, chart) : summaryBoxLines(box)
  return { id, lines, shape: boxShape(box), classes: boxClasses(box, chart) }
}

const edgeLabelOf = (chart: Chart, frame: Frame): string | undefined => {
  const { block, stableId, ancestorRawTags } = frame
  if (block.tags.length === 0) return undefined
  const entryGoal = chart.goalById.get(block.entry)
  const rendered = block.tags.map((rawTag) => {
    const stripped = stripCasePrefix({ rawTag, ancestorTags: ancestorRawTags })
    const custom = chart.view?.caseLabel?.(stripped, {
      id: stableId,
      rawTag,
      parentTag: ancestorRawTags.at(-1),
      goal: entryGoal?.target ?? '',
      status: branchStatusOf(block.marks),
      isLeaf: block.into.length === 0
    })
    return custom ?? humanCaseTag(stripped)
  })
  const width = chart.view?.caseLabel === undefined ? CASE_LABEL_WIDTH : CASE_LABEL_WIDTH_CUSTOM
  return clipLine(rendered.join(', '), width)
}

/** Draw a block and everything under it. Ids count up from `start` in pre-order. */
const emitBlock = (chart: Chart, frame: Frame, start: number): Emitted => {
  const { block, stableId, ancestorRawTags, ancestorTainted } = frame
  const id = `b${start}`
  const nodes: FlowNode[] = [boxNode(chart, frame, id)]
  const edges: FlowEdge[] =
    frame.parentId === undefined
      ? []
      : [
          {
            from: frame.parentId,
            to: id,
            label: edgeLabelOf(chart, frame),
            dotted: false,
            thick: hasSubtreeMark(block) || block.errorLabel !== undefined
          }
        ]

  const [primaryTag] = block.tags
  const childFrame = {
    parentId: id,
    parentLastGoal: chart.goalById.get(block.last) ?? chart.goalById.get(block.entry),
    ancestorRawTags: primaryTag === undefined ? ancestorRawTags : [...ancestorRawTags, primaryTag],
    ancestorTainted: ancestorTainted || block.marks.size > 0 || block.errorLabel !== undefined,
    depth: frame.depth + 1,
    isRoot: false,
    rootWhere: frame.rootWhere
  }
  let next = start + 1
  for (const [ci, child] of block.into.entries()) {
    const sub = emitBlock(chart, { ...childFrame, block: child, stableId: `${stableId}.${ci}` }, next)
    for (const node of sub.nodes) nodes.push(node)
    for (const edge of sub.edges) edges.push(edge)
    next = sub.next
  }
  return { nodes, edges, next }
}

const forEachBlock = (block: Drawn, visit: (block: Drawn) => void): void => {
  visit(block)
  for (const child of block.into) forEachBlock(child, visit)
}

const rootTitle = (where: RootWhere, index: number): string => {
  if (where === 'termination') return 'Termination proof'
  return where === 'term' ? `Sub-proof ${index + 1}` : `Case ${index + 1}`
}

const buildLegend = (input: {
  usedClasses: ReadonlySet<string>
  usedRestsOnKinds: ReadonlySet<DoubtKind>
  anyDifferentGoalFold: boolean
  isPartial: boolean
}): { text: string; cls: string }[] => {
  const specs: [string, string][] = [
    ['Theorem', 'goalRoot'],
    ['Sub-proof root', 'subRoot'],
    ['Termination goal', 'termRoot'],
    ['Proven', 'closed'],
    ['Unproven gap (sorry)', 'sorry'],
    ['Failing step', 'error'],
    ['Open goal', 'open'],
    [dependsOnLabel(input.usedRestsOnKinds), 'restsOn'],
    [input.anyDifferentGoalFold ? 'Folded branches (same steps)' : 'Repeated identical branches', 'folded'],
    ['Hidden details', 'stub']
  ]
  const legend = specs.filter(([, cls]) => input.usedClasses.has(cls)).map(([text, cls]) => ({ text, cls }))
  if (input.isPartial) legend.push({ text: 'Partial proof: term-mode parts omitted', cls: 'note' })
  return legend
}

export function buildProofChart(input: {
  budgeted: BudgetedBlocks
  script: Script
  facts: Facts
  graph: LemmaGraph
  targetClean?: boolean | undefined
  allowProven?: boolean | undefined
  tactics?: boolean | undefined
  view?: CheckedLeanView | undefined
}): Flow {
  const { budgeted, script, facts, graph, view } = input
  const chart: Chart = {
    script,
    goalById: new Map(script.goals.map((g) => [g.id, g])),
    stepById: new Map(script.steps.map((s) => [s.id, s])),
    graph,
    targetClean: input.targetClean ?? true,
    allowProven: input.allowProven ?? true,
    tactics: input.tactics ?? false,
    view,
    isPartial: script.partial === true || budgeted.roots.some((r) => r.root.where === 'term')
  }

  const nodes: FlowNode[] = []
  const edges: FlowEdge[] = []
  const groups: { title: string; nodes: string[] }[] = []
  const usedRestsOnKinds = new Set<DoubtKind>()
  let anyDifferentGoalFold = false
  let next = 0

  for (const [i, entry] of budgeted.roots.entries()) {
    const emitted = emitBlock(
      chart,
      {
        block: entry.block,
        stableId: budgeted.roots.length === 1 ? 'root' : `root${i}`,
        parentId: undefined,
        parentLastGoal: undefined,
        ancestorRawTags: [],
        ancestorTainted: false,
        depth: 0,
        isRoot: true,
        rootWhere: entry.root.where
      },
      next
    )
    next = emitted.next
    for (const node of emitted.nodes) nodes.push(node)
    for (const edge of emitted.edges) edges.push(edge)
    if (budgeted.roots.length > 1) {
      groups.push({ title: rootTitle(entry.root.where, i), nodes: emitted.nodes.map((n) => n.id) })
    }
    forEachBlock(entry.block, (block) => {
      if (block.times > 1 && block.differentGoals) anyDifferentGoalFold = true
      if (block.marks.has('restsOn')) for (const k of block.restsOnKinds ?? []) usedRestsOnKinds.add(k)
    })
  }

  const usedClasses = new Set(nodes.flatMap((node) => node.classes))
  const legend = buildLegend({ usedClasses, usedRestsOnKinds, anyDifferentGoalFold, isPartial: chart.isPartial })
  return { title: view?.title?.proof ?? `${shortName(facts.target)} - proof`, nodes, edges, groups, legend }
}
