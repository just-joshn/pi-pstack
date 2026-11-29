import { resolveChecks, resolveReviewThreads, WatcherQueryError } from './github.ts'
import type * as T from './types.ts'
import {
  exitCodeFailingChecks,
  exitCodeMergeConflicts,
  exitCodeMergeGate,
  exitCodeReviewThreads,
  exitCodeStatusQuery,
  exitCodeSuccess,
  exitCodeTimedOut,
  nonEmpty
} from './types.ts'
export function assessGitHubMerge(args: {
  readonly mergeStateStatus: T.MergeStateStatus
  readonly headRollupState: T.RollupState
}): T.GitHubMergeAssessment {
  if (args.mergeStateStatus === 'BLOCKED') {
    if (args.headRollupState === 'ERROR' || args.headRollupState === 'FAILURE')
      return {
        kind: 'refused',
        mergeStateStatus: args.mergeStateStatus,
        headRollupState: args.headRollupState
      }
    return {
      kind: 'allowed',
      basis: 'rollup',
      mergeStateStatus: args.mergeStateStatus,
      headRollupState: args.headRollupState
    }
  }
  return {
    kind: 'allowed',
    basis: 'merge-state',
    mergeStateStatus: args.mergeStateStatus,
    headRollupState: args.headRollupState
  }
}
async function mergeAssessment(reader: T.GitHubReader, facts: T.PullRequestFacts) {
  const commits = await reader.commitRollups(facts.context)
  const headRollupState =
    facts.headRefOid === null ? null : (commits.find((commit) => commit.oid === facts.headRefOid)?.state ?? null)
  return {
    hadPreviousPassingCi: commits.some((commit) => commit.oid !== facts.headRefOid && commit.state === 'SUCCESS'),
    github: assessGitHubMerge({
      mergeStateStatus: facts.mergeStateStatus,
      headRollupState
    })
  }
}
const AUTOMATION_TOKENS = ['bugbot', 'security review', 'pr review automation', 'review automation'] as const
async function resolveCi(args: {
  readonly reader: T.GitHubReader
  readonly facts: T.PullRequestFacts
  readonly checks: T.CheckRead
  readonly pendingHistory: 'include' | 'omit'
}): Promise<T.CiState> {
  const failed = nonEmpty(args.checks.checks.filter((check): check is T.FailedCheck => check.kind === 'failed'))
  const pending = nonEmpty(args.checks.checks.filter((check): check is T.PendingCheck => check.kind === 'pending'))
  if (failed === null && pending !== null && args.pendingHistory === 'omit')
    return {
      kind: 'ci-pending',
      source: args.checks.source,
      all: args.checks.checks,
      failed: [],
      pending,
      hadPreviousPassingCi: false
    }
  const merge = await mergeAssessment(args.reader, args.facts)
  const base = {
    source: args.checks.source,
    all: args.checks.checks,
    hadPreviousPassingCi: merge.hadPreviousPassingCi
  }
  if (failed !== null)
    return {
      ...base,
      kind: 'ci-failing',
      failed,
      pending: pending ?? [],
      github: merge.github
    }
  if (merge.github.kind === 'refused')
    return {
      ...base,
      kind: 'ci-github-rejected',
      failed: [],
      pending: pending ?? [],
      github: merge.github
    }
  if (pending !== null) return { ...base, kind: 'ci-pending', failed: [], pending }
  return {
    ...base,
    kind: 'ci-clean',
    failed: [],
    pending: [],
    github: merge.github
  }
}

export async function readSnapshot(args: {
  readonly reader: T.GitHubReader
  readonly context: T.PrContext
  readonly pendingHistory: 'include' | 'omit'
  readonly allowDraft: boolean
}): Promise<T.PrSnapshot> {
  const facts = await args.reader.pullRequest(args.context)
  if (facts.state === 'MERGED' || facts.mergedAt !== null) return { kind: 'merged', context: args.context, facts }
  if (facts.state === 'CLOSED') return { kind: 'closed', context: args.context, facts }
  const threads = await resolveReviewThreads(args.reader, args.context)
  const checks = await resolveChecks(args.reader, args.context)
  const ci = await resolveCi({
    reader: args.reader,
    facts,
    checks,
    pendingHistory: args.pendingHistory
  })
  return {
    kind: 'open',
    context: args.context,
    facts,
    threads,
    ci,
    reviewAutomationRunning: checks.checks.some(
      (check) => check.kind === 'pending' && AUTOMATION_TOKENS.some((token) => check.name.toLowerCase().includes(token))
    )
  }
}
const conflictBlocker = (row: T.PrSnapshot): T.MergeBlocker | null =>
  row.kind === 'open' &&
  (row.facts.mergeable === 'CONFLICTING' ||
    row.facts.mergeStateStatus === 'DIRTY' ||
    row.facts.mergeStateStatus === 'CONFLICTING')
    ? { kind: 'merge-conflicts', pr: row.context, facts: row.facts }
    : null
function threadBlocker(row: T.PrSnapshot): T.MergeBlocker | null {
  if (row.kind !== 'open') return null
  const threads = nonEmpty(row.threads)
  return threads === null ? null : { kind: 'review-threads', pr: row.context, threads }
}
const ciBlocker = (row: T.PrSnapshot): T.MergeBlocker | null =>
  row.kind === 'open' && (row.ci.kind === 'ci-failing' || row.ci.kind === 'ci-github-rejected')
    ? { kind: 'failing-checks', pr: row.context, ci: row.ci }
    : null
function gateReason(row: T.PrSnapshot, allowDraft: boolean): T.MergeGateReason | null {
  if (row.kind === 'merged') return null
  if (row.kind === 'closed') return 'closed-without-merge'
  if (row.facts.isDraft && !allowDraft) return 'draft-pr'
  return row.facts.reviewDecision === 'CHANGES_REQUESTED' ? 'changes-requested' : null
}
function gateBlocker(row: T.PrSnapshot, allowDraft: boolean): T.MergeBlocker | null {
  const reason = gateReason(row, allowDraft)
  return reason === null || (reason === 'draft-pr' && row.kind === 'open' && row.ci.kind === 'ci-pending')
    ? null
    : { kind: 'merge-gate', pr: row.context, reason }
}
function readyContribution(row: T.PrSnapshot, allowDraft: boolean): T.ReadyPr | T.MergedPr | null {
  if (row.kind === 'merged')
    return {
      kind: 'merged-pr',
      context: row.context,
      mergedAt: row.facts.mergedAt
    }
  if (
    row.kind !== 'open' ||
    row.ci.kind !== 'ci-clean' ||
    row.threads.length !== 0 ||
    conflictBlocker(row) !== null ||
    gateReason(row, allowDraft) !== null
  )
    return null
  const reviewDecision = row.facts.reviewDecision
  if (reviewDecision === 'CHANGES_REQUESTED') return null
  return {
    kind: 'ready-pr',
    context: row.context,
    proof: {
      mergeability: 'clear',
      threads: [],
      ci: row.ci,
      gate: {
        state: 'OPEN',
        reviewDecision,
        draft: row.facts.isDraft ? 'draft-allowed' : 'not-draft'
      }
    }
  }
}
export function classifyPr(row: T.PrSnapshot, allowDraft = false): T.PrDecision {
  for (const blocker of [conflictBlocker(row), threadBlocker(row), ciBlocker(row), gateBlocker(row, allowDraft)])
    if (blocker !== null) return { kind: 'blocker', blocker }
  if (row.kind === 'open' && row.ci.kind === 'ci-pending')
    return { kind: 'waiting', frontier: row.context, pending: row.ci.pending }
  const ready = readyContribution(row, allowDraft)
  if (ready === null) throw new Error('snapshot has no classified decision')
  return ready.kind === 'merged-pr' ? { kind: 'merged', pr: ready } : { kind: 'ready', pr: ready }
}
export function selectTierMajorStackDecision(rows: T.NonEmpty<T.PrSnapshot>, allowDraft = false): T.StackDecision {
  for (const tier of [conflictBlocker, threadBlocker, ciBlocker])
    for (const row of rows) {
      const blocker = tier(row)
      if (blocker !== null) return { kind: 'blocker', blocker }
    }
  for (const row of rows) {
    const blocker = gateBlocker(row, allowDraft)
    if (blocker !== null) return { kind: 'blocker', blocker }
  }
  for (const row of rows)
    if (row.kind === 'open' && row.ci.kind === 'ci-pending')
      return {
        kind: 'waiting',
        frontier: row.context,
        pending: row.ci.pending
      }
  const prs = nonEmpty(
    rows.map((row) => readyContribution(row, allowDraft)).filter((row): row is T.ReadyPr | T.MergedPr => row !== null)
  )
  if (prs === null || prs.length !== rows.length) throw new Error('stack has no classified decision')
  return { kind: 'clear', prs }
}
const retryFloorSeconds = 60
const retryCapSeconds = 300
export const queryBackoffSeconds = (interval: number, failures: number): number =>
  Math.min(Math.max(interval, retryFloorSeconds) * 2 ** (failures - 1), retryCapSeconds)
interface Envelope<M extends T.WatchMode> {
  readonly schemaVersion: 1
  readonly sequence: number
  readonly observedAt: string
  readonly mode: M
}
type Payload<V> = V extends unknown ? Omit<V, keyof Envelope<T.WatchMode>> : never
type VerdictPayload = Payload<T.WatcherVerdict>
export interface VerdictStamp<M extends T.WatchMode = T.WatchMode> {
  <const P extends VerdictPayload>(payload: P): Envelope<M> & P
  <const P extends VerdictPayload, M2 extends T.WatchMode>(payload: P, mode: M2): Envelope<M2> & P
}
export function verdictFactory<M extends T.WatchMode>(clock: WatchClock, mode: M): VerdictStamp<M> {
  let sequence = 0
  function stamp<const P extends VerdictPayload>(payload: P): Envelope<M> & P
  function stamp<const P extends VerdictPayload, M2 extends T.WatchMode>(payload: P, mode: M2): Envelope<M2> & P
  function stamp<const P extends VerdictPayload>(payload: P, override?: T.WatchMode): Envelope<T.WatchMode> & P {
    sequence += 1
    return {
      schemaVersion: 1,
      sequence,
      observedAt: clock.observedAt(),
      mode: override ?? mode,
      ...payload
    }
  }
  return stamp
}
function blockerVerdict(stamp: VerdictStamp, blocker: T.MergeBlocker): T.BlockerVerdict {
  switch (blocker.kind) {
    case 'merge-conflicts':
      return stamp({ kind: 'BLOCKER', terminal: true, exitCode: exitCodeMergeConflicts, blocker })
    case 'review-threads':
      return stamp({ kind: 'BLOCKER', terminal: true, exitCode: exitCodeReviewThreads, blocker })
    case 'failing-checks':
      return stamp({ kind: 'BLOCKER', terminal: true, exitCode: exitCodeFailingChecks, blocker })
    case 'merge-gate':
      return stamp({ kind: 'BLOCKER', terminal: true, exitCode: exitCodeMergeGate, blocker })
    default: {
      const exhaustive: never = blocker
      return exhaustive
    }
  }
}
export function statusQueryVerdict(stamp: VerdictStamp, failures: number, failure: T.QueryFailure): T.BlockerVerdict {
  return stamp({
    kind: 'BLOCKER',
    terminal: true,
    exitCode: exitCodeStatusQuery,
    blocker: { kind: 'status-query', failures, failure }
  })
}
export interface WatchClock {
  now(): number
  observedAt(): string
  sleep(seconds: number): Promise<void>
}
export interface RunDependencies {
  readonly reader: T.GitHubReader
  readonly clock: WatchClock
  readonly emit: (verdict: T.ProgressVerdict) => void
  readonly startedAt?: number
  readonly stamp?: VerdictStamp
}
const deadlinePassed = (started: number, options: T.PollingOptions, now: number): boolean =>
  options.timeout > 0 && now - started >= options.timeout
type StepResult<V> =
  | { readonly kind: 'terminal'; readonly verdict: V }
  | {
      readonly kind: 'sleep'
      readonly seconds: number
      readonly onDeadline?: () => V
    }
  | { readonly kind: 'continue' }
async function pollUntilTerminal<V>(args: {
  readonly dependencies: RunDependencies
  readonly options: T.PollingOptions
  readonly stamp: VerdictStamp
  readonly step: () => Promise<StepResult<V>>
}): Promise<V | T.BlockerVerdict | T.TimeoutVerdict> {
  let failures = 0
  const started = args.dependencies.startedAt ?? args.dependencies.clock.now()
  const sleep = async (seconds: number): Promise<void> => {
    const remaining =
      args.options.timeout > 0 ? Math.max(0, args.options.timeout - (args.dependencies.clock.now() - started)) : seconds
    await args.dependencies.clock.sleep(Math.min(seconds, remaining))
  }
  for (;;) {
    let result: StepResult<V>
    try {
      result = await args.step()
      failures = 0
    } catch (error) {
      if (!(error instanceof WatcherQueryError)) throw error
      failures += 1
      if (!error.failure.retryable || failures >= args.options.maxQueryErrors)
        return statusQueryVerdict(args.stamp, failures, error.failure)
      const retryInSeconds = queryBackoffSeconds(args.options.interval, failures)
      args.dependencies.emit(
        args.stamp({
          kind: 'RETRY',
          terminal: false,
          failure: error.failure,
          consecutiveFailures: failures,
          retryInSeconds
        })
      )
      if (deadlinePassed(started, args.options, args.dependencies.clock.now()))
        return args.stamp({
          kind: 'TIMEOUT',
          terminal: true,
          exitCode: exitCodeTimedOut,
          reason: { kind: 'status-unavailable', failure: error.failure }
        })
      await sleep(retryInSeconds)
      continue
    }
    if (result.kind === 'terminal') return result.verdict
    if (result.kind === 'sleep') {
      if (result.onDeadline !== undefined && deadlinePassed(started, args.options, args.dependencies.clock.now()))
        return result.onDeadline()
      await sleep(result.seconds)
    }
  }
}
function statusOnlyResult(stamp: VerdictStamp, rows: T.NonEmpty<T.PrSnapshot>): StepResult<T.TerminalVerdict> {
  return {
    kind: 'terminal',
    verdict: stamp({
      kind: 'STATUS',
      terminal: true,
      exitCode: exitCodeSuccess,
      reason: 'status-only',
      rows
    })
  }
}

function decisionResult(
  stamp: VerdictStamp,
  mode: 'single' | 'stack',
  decision: T.PrDecision | T.StackDecision
): StepResult<T.TerminalVerdict> | null {
  if (decision.kind === 'blocker')
    return {
      kind: 'terminal',
      verdict: blockerVerdict(stamp, decision.blocker)
    }
  if (decision.kind === 'ready' || decision.kind === 'merged')
    return {
      kind: 'terminal',
      verdict: stamp(
        {
          kind: 'READY',
          terminal: true,
          exitCode: exitCodeSuccess,
          scope: { kind: 'single', pr: decision.pr }
        },
        mode
      )
    }
  if (decision.kind === 'clear')
    return {
      kind: 'terminal',
      verdict: stamp(
        {
          kind: 'READY',
          terminal: true,
          exitCode: exitCodeSuccess,
          scope: { kind: 'stack', prs: decision.prs }
        },
        mode
      )
    }
  return null
}

function waitResult(
  stamp: VerdictStamp,
  intervalSeconds: number,
  decision: T.WaitingDecision
): StepResult<T.TerminalVerdict> {
  return {
    kind: 'sleep',
    seconds: intervalSeconds,
    onDeadline: () =>
      stamp({
        kind: 'TIMEOUT',
        terminal: true,
        exitCode: exitCodeTimedOut,
        reason: { kind: 'pending-checks', pending: decision.pending }
      })
  }
}

export async function runSimple(args: {
  readonly dependencies: RunDependencies
  readonly contexts: readonly T.PrContext[]
  readonly mode: T.WatchMode
  readonly statusOnly: boolean
  readonly options: T.PollingOptions
}): Promise<T.TerminalVerdict> {
  const stamp = args.dependencies.stamp ?? verdictFactory(args.dependencies.clock, args.mode)
  const step = async (): Promise<StepResult<T.TerminalVerdict>> => {
    const complete = await readRows(args)
    if (args.statusOnly) return statusOnlyResult(stamp, complete)
    if (args.mode === 'queued-stack') throw new Error('queued-stack requires status-only in the simple runner')
    if (args.mode === 'stack')
      args.dependencies.emit(stamp({ kind: 'STATUS', terminal: false, reason: 'poll', rows: complete }, args.mode))
    const decision =
      args.mode === 'single'
        ? classifyPr(complete[0], args.options.allowDraft)
        : selectTierMajorStackDecision(complete, args.options.allowDraft)
    const settled = decisionResult(stamp, args.mode, decision)
    if (settled !== null) return settled
    if (decision.kind !== 'waiting') throw new Error('snapshot has no classified decision')
    args.dependencies.emit(
      stamp({
        kind: 'WAITING',
        terminal: false,
        frontier: decision.frontier,
        reason: { kind: 'pending-checks', pending: decision.pending }
      })
    )
    return waitResult(stamp, args.options.interval, decision)
  }
  return pollUntilTerminal({
    dependencies: args.dependencies,
    options: args.options,
    stamp,
    step
  })
}

async function readRows(args: {
  readonly dependencies: RunDependencies
  readonly contexts: readonly T.PrContext[]
  readonly options: T.PollingOptions
}): Promise<T.NonEmpty<T.PrSnapshot>> {
  const rows: T.PrSnapshot[] = []
  for (const context of args.contexts)
    rows.push(
      await readSnapshot({
        reader: args.dependencies.reader,
        context,
        pendingHistory: 'include',
        allowDraft: args.options.allowDraft
      })
    )
  const complete = nonEmpty(rows)
  if (complete === null) throw new Error('watch context cannot be empty')
  return complete
}

export type QueueWork =
  | {
      readonly kind: 'whole-stack-sweep'
      readonly remaining: T.NonEmpty<T.PrContext>
    }
  | { readonly kind: 'frontier-poll'; readonly frontier: T.PrContext }
export interface QueueState {
  readonly queue: T.NonEmpty<T.PrContext>
  readonly snapshots: ReadonlyMap<T.PrNumber, T.PrSnapshot>
  readonly work: QueueWork | null
  readonly nextSweepAt: number
  readonly frontier: T.PrContext | null
  readonly lastWaitKey: string | null
  readonly startedAt: number
}
export const createQueueState = (queue: T.NonEmpty<T.PrContext>, now: number): QueueState => ({
  queue,
  snapshots: new Map(),
  work: { kind: 'whole-stack-sweep', remaining: queue },
  nextSweepAt: now,
  frontier: null,
  lastWaitKey: null,
  startedAt: now
})
const orderedRows = (state: QueueState): T.PrSnapshot[] =>
  state.queue.flatMap((context) => {
    const row = state.snapshots.get(context.number)
    return row === undefined ? [] : [row]
  })
const activeRows = (state: QueueState): T.PrSnapshot[] => orderedRows(state).filter((row) => row.kind !== 'merged')
export function planQueue(state: QueueState, now: number): QueueState {
  if (state.work !== null) return state
  if (state.snapshots.size === 0 || now >= state.nextSweepAt) {
    const remaining = nonEmpty(state.queue.filter((context) => state.snapshots.get(context.number)?.kind !== 'merged'))
    if (remaining !== null) return { ...state, work: { kind: 'whole-stack-sweep', remaining } }
  }
  const frontier = activeRows(state)[0]?.context
  return frontier === undefined ? state : { ...state, work: { kind: 'frontier-poll', frontier } }
}
export interface QueueSnapshotResult {
  readonly state: QueueState
  readonly completedSweepRows: T.NonEmpty<T.PrSnapshot> | null
}
export function applyQueueSnapshot(
  state: QueueState,
  snapshot: T.PrSnapshot,
  now: number,
  options: T.PollingOptions
): QueueSnapshotResult {
  if (state.work === null) throw new Error('queue has no read in flight')
  const snapshots = new Map(state.snapshots)
  snapshots.set(snapshot.context.number, snapshot)
  const base = { ...state, snapshots }
  if (state.work.kind === 'frontier-poll') return { state: { ...base, work: null }, completedSweepRows: null }
  const [head, ...tail] = state.work.remaining
  if (head.number !== snapshot.context.number) throw new Error('snapshot does not match sweep head')
  const remaining = nonEmpty(tail)
  if (remaining !== null)
    return {
      state: { ...base, work: { kind: 'whole-stack-sweep', remaining } },
      completedSweepRows: null
    }
  const rows = nonEmpty(
    state.queue.flatMap((context) => {
      const row = snapshots.get(context.number)
      return row === undefined ? [] : [row]
    })
  )
  if (rows === null || rows.length !== state.queue.length) throw new Error('sweep completed without every snapshot')
  return {
    state: { ...base, work: null, nextSweepAt: now + options.sweepInterval },
    completedSweepRows: rows
  }
}
export type QueueEvaluation =
  | {
      readonly kind: 'complete'
      readonly state: QueueState
      readonly merged: T.NonEmpty<T.MergedPr>
    }
  | {
      readonly kind: 'blocker'
      readonly state: QueueState
      readonly blocker: T.MergeBlocker
    }
  | {
      readonly kind: 'advance'
      readonly state: QueueState
      readonly merged: T.PrContext
      readonly frontier: T.PrContext
      readonly remaining: number
    }
  | {
      readonly kind: 'timeout'
      readonly state: QueueState
      readonly frontier: T.PrContext
      readonly unmergedCount: number
    }
  | {
      readonly kind: 'waiting'
      readonly state: QueueState
      readonly frontier: T.PrContext
      readonly reason:
        | {
            readonly kind: 'pending-checks'
            readonly pending: T.NonEmpty<T.PendingCheck>
          }
        | { readonly kind: 'merge-queue'; readonly unmergedCount: number }
      readonly emit: boolean
    }
export function evaluateQueue(state: QueueState, now: number, options: T.PollingOptions): QueueEvaluation {
  const active = activeRows(state)
  if (active.length === 0) {
    const merged = nonEmpty(
      orderedRows(state).flatMap((row) =>
        row.kind === 'merged'
          ? [
              {
                kind: 'merged-pr' as const,
                context: row.context,
                mergedAt: row.facts.mergedAt
              }
            ]
          : []
      )
    )
    if (merged === null) throw new Error('empty queue cannot complete')
    return { kind: 'complete', state, merged }
  }
  const rows = nonEmpty(active)
  if (rows === null) throw new Error('active queue cannot be empty')
  const decision = selectTierMajorStackDecision(rows, options.allowDraft)
  if (decision.kind === 'blocker') return { kind: 'blocker', state, blocker: decision.blocker }
  const frontier = rows[0].context
  if (state.frontier !== null && state.frontier.number !== frontier.number)
    return {
      kind: 'advance',
      state: { ...state, frontier, lastWaitKey: null },
      merged: state.frontier,
      frontier,
      remaining: active.length
    }
  if (deadlinePassed(state.startedAt, options, now))
    return {
      kind: 'timeout',
      state: { ...state, frontier },
      frontier,
      unmergedCount: active.length
    }
  const row = rows[0]
  const pending = row.kind === 'open' && row.ci.kind === 'ci-pending' ? row.ci.pending : null
  const reason =
    pending === null
      ? ({ kind: 'merge-queue', unmergedCount: active.length } as const)
      : ({ kind: 'pending-checks', pending } as const)
  const key =
    reason.kind === 'pending-checks'
      ? `pending:${frontier.number}:${reason.pending.length}`
      : `queue:${frontier.number}:${reason.unmergedCount}`
  return {
    kind: 'waiting',
    state: { ...state, frontier, lastWaitKey: key },
    frontier,
    reason,
    emit: state.lastWaitKey !== key
  }
}
function queueCompleteResult(
  stamp: VerdictStamp<'queued-stack'>,
  state: QueueState,
  merged: T.NonEmpty<T.MergedPr>
): StepResult<T.QueueTerminalVerdict> {
  return {
    kind: 'terminal',
    verdict: stamp({
      kind: 'COMPLETE',
      terminal: true,
      exitCode: exitCodeSuccess,
      queue: state.queue,
      merged
    })
  }
}

function queueEvaluationResult(args: {
  readonly stamp: VerdictStamp<'queued-stack'>
  readonly state: QueueState
  readonly evaluation: QueueEvaluation
  readonly emit: (verdict: T.ProgressVerdict) => void
  readonly intervalSeconds: number
}): StepResult<T.QueueTerminalVerdict> {
  const evaluation = args.evaluation
  switch (evaluation.kind) {
    case 'complete':
      return queueCompleteResult(args.stamp, args.state, evaluation.merged)
    case 'blocker':
      return {
        kind: 'terminal',
        verdict: blockerVerdict(args.stamp, evaluation.blocker)
      }
    case 'advance':
      args.emit(
        args.stamp({
          kind: 'ADVANCE',
          terminal: false,
          merged: evaluation.merged,
          frontier: evaluation.frontier,
          remaining: evaluation.remaining
        })
      )
      return { kind: 'continue' }
    case 'timeout':
      return {
        kind: 'terminal',
        verdict: args.stamp({
          kind: 'TIMEOUT',
          terminal: true,
          exitCode: exitCodeTimedOut,
          reason: {
            kind: 'queued-stack',
            frontier: evaluation.frontier,
            unmergedCount: evaluation.unmergedCount
          }
        })
      }
    case 'waiting':
      if (evaluation.emit)
        args.emit(
          args.stamp({
            kind: 'WAITING',
            terminal: false,
            frontier: evaluation.frontier,
            reason: evaluation.reason
          })
        )
      return { kind: 'sleep', seconds: args.intervalSeconds }
    default: {
      const exhaustive: never = evaluation
      return exhaustive
    }
  }
}

export async function runQueued(args: {
  readonly dependencies: RunDependencies
  readonly contexts: T.NonEmpty<T.PrContext>
  readonly options: T.PollingOptions
}): Promise<T.QueueTerminalVerdict> {
  let state = {
    ...createQueueState(args.contexts, args.dependencies.clock.now()),
    startedAt: args.dependencies.startedAt ?? args.dependencies.clock.now()
  }
  const stamp = args.dependencies.stamp ?? verdictFactory(args.dependencies.clock, 'queued-stack')
  args.dependencies.emit(stamp({ kind: 'QUEUE', terminal: false, queue: args.contexts }))
  const step = async (): Promise<StepResult<T.QueueTerminalVerdict>> => {
    state = planQueue(state, args.dependencies.clock.now())
    if (state.work === null) {
      const complete = evaluateQueue(state, args.dependencies.clock.now(), args.options)
      if (complete.kind !== 'complete') throw new Error('queue has no work while active')
      return queueCompleteResult(stamp, state, complete.merged)
    }
    const context = state.work.kind === 'whole-stack-sweep' ? state.work.remaining[0] : state.work.frontier
    const snapshot = await readSnapshot({
      reader: args.dependencies.reader,
      context,
      pendingHistory: 'omit',
      allowDraft: args.options.allowDraft
    })
    const applied = applyQueueSnapshot(state, snapshot, args.dependencies.clock.now(), args.options)
    state = applied.state
    if (applied.completedSweepRows !== null)
      args.dependencies.emit(
        stamp({
          kind: 'STATUS',
          terminal: false,
          reason: 'whole-stack-sweep',
          rows: applied.completedSweepRows
        })
      )
    if (state.work !== null) return { kind: 'continue' }
    const evaluation = evaluateQueue(state, args.dependencies.clock.now(), args.options)
    state = evaluation.state
    return queueEvaluationResult({
      stamp,
      state,
      evaluation,
      emit: args.dependencies.emit,
      intervalSeconds: args.options.interval
    })
  }
  return pollUntilTerminal({
    dependencies: args.dependencies,
    options: args.options,
    stamp,
    step
  })
}
