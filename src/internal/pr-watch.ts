import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'

import { VERDICT_ENTRY } from '../lib/audit.ts'
import { atomicWrite } from '../lib/fs.ts'
import { packageRoot } from '../lib/resources.ts'
import { sanitizeTerminal } from '../lib/text.ts'
import { errorMessage, stringEnum } from '../lib/validation.ts'
import { githubContinuationNote, type GithubDone, githubWatchArgv, runGithubWatch } from './github-watch.ts'
import { originContinuationNote, type OriginDone, originEnv, originWatchTarget, runOriginWatch } from './origin.ts'
import { artifacts, fail, result } from './support.ts'
import { type EvidenceLog, evidenceLog, redact, type WatcherExit } from './watch-process.ts'

const BUNDLED_WATCHER = join(packageRoot, 'skills/poteto-mode/scripts/watch-pr/watch-pr')

const MAX_WATCHES = 4
const MAX_STACK = 25
const MAX_PR_NUMBER = 2_147_483_647
const DEFAULT_TIMEOUT_SECONDS = 1800
const MAX_TIMEOUT_SECONDS = 14_400
const STATUS_ONLY_TIMEOUT_SECONDS = 120
const DEADLINE_GRACE_MS = 30_000
const STOP_WAIT_MS = 5000
const MILLISECONDS_PER_SECOND = 1000
const SUMMARY_LIMIT = 160
const MAX_RETAINED = 8
const CONTINUATION_LIMIT = 800
const PRIVATE_DIR_MODE = 0o700
const ID_SUFFIX_LENGTH = 8

export const watchPrParameters = Type.Object(
  {
    action: Type.Optional(stringEnum(['watch', 'list', 'stop'])),
    id: Type.Optional(Type.String({ maxLength: 64 })),
    forge: Type.Optional(stringEnum(['github', 'origin'])),
    mode: Type.Optional(stringEnum(['single', 'stack', 'queued-stack'])),
    pr: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PR_NUMBER })),
    stackPrs: Type.Optional(
      Type.Array(Type.Integer({ minimum: 1, maximum: MAX_PR_NUMBER }), {
        minItems: 1,
        maxItems: MAX_STACK,
        uniqueItems: true,
        description: 'Bottom-to-top PR numbers. Only with mode queued-stack.'
      })
    ),
    owner: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$', maxLength: 39 })),
    repo: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9._][A-Za-z0-9._-]{0,99}$', maxLength: 100 })),
    statusOnly: Type.Optional(Type.Boolean()),
    background: Type.Optional(Type.Boolean()),
    intervalSeconds: Type.Optional(Type.Integer({ minimum: 10, maximum: 3600 })),
    sweepIntervalSeconds: Type.Optional(Type.Integer({ minimum: 10, maximum: 86_400 })),
    timeoutSeconds: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TIMEOUT_SECONDS })),
    maxQueryErrors: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    allowDraft: Type.Optional(Type.Boolean())
  },
  { additionalProperties: false }
)
type WatchParams = Static<typeof watchPrParameters>

export interface WatchPrOptions {
  executable?: string
  executableArgs?: readonly string[]
  originExecutable?: string
  originExecutableArgs?: readonly string[]
  deadlineGraceMs?: number
  currentRunId?: () => string | undefined
}

type DriverOptions = Required<Omit<WatchPrOptions, 'currentRunId'>>
type Mode = 'single' | 'stack' | 'queued-stack'
type Forge = 'github' | 'origin'
type Done = GithubDone | OriginDone

export interface WatchReport {
  id: string
  forge: Forge
  mode: Mode
  background: boolean
  startedAt: string
  outcome: WatcherExit<Done>['status']
  summary: string
  evidence: string
  pr?: number
  exitCode?: number
  reason?: string
  stderr?: string
  evidenceDropped?: number
  evidenceError?: string
  continuationError?: string
  verdict?: Record<string, unknown>
  output?: string
  snapshotError?: string
}
export interface WatchDetails {
  id: string
  state: 'running' | WatchReport['outcome']
  summary: string
  runId?: string
}

interface PlanBase {
  forge: Forge
  mode: Mode
  background: boolean
  hardTimeoutMs: number
  pr: number | undefined
  evidenceExt: 'ndjson' | 'log'
}

interface DriverResult {
  exit: WatcherExit<Done>
  summary?: string | undefined
  statusFields?: Pick<WatchReport, 'exitCode' | 'snapshotError'> | undefined
  payload?: Pick<WatchReport, 'verdict' | 'output'> | undefined
}

interface DriverContext {
  cwd: string
  signal: AbortSignal
  evidence: EvidenceLog
  onProgress: (summary: string) => void
  options: DriverOptions
}

interface PlannedWatch extends PlanBase {
  run: (ctx: DriverContext) => Promise<DriverResult>
  continuationNote: (report: WatchReport) => string
}

const isSuccessOutcome = (outcome: WatchReport['outcome']) => outcome === 'verdict' || outcome === 'completed'

function planOrigin(p: WatchParams, timeoutSeconds: number): PlannedWatch {
  const target = originWatchTarget(p)
  const watching = p.statusOnly !== true
  const hardTimeoutMs = timeoutSeconds * MILLISECONDS_PER_SECOND
  return {
    forge: 'origin',
    mode: 'single',
    background: p.background === true,
    hardTimeoutMs,
    pr: target.pr,
    evidenceExt: 'log',
    async run(ctx) {
      const outcome = await runOriginWatch({
        executable: ctx.options.originExecutable,
        args: ctx.options.originExecutableArgs,
        cwd: ctx.cwd,
        env: originEnv(),
        signal: ctx.signal,
        hardTimeoutMs,
        target,
        watching,
        evidence: ctx.evidence,
        onProgress: ctx.onProgress
      })
      return {
        exit: outcome.exit,
        summary: outcome.summary,
        statusFields: {
          ...(outcome.exit.status === 'completed' && { exitCode: outcome.exit.exitCode }),
          ...(outcome.snapshotError !== undefined && { snapshotError: outcome.snapshotError })
        },
        payload: outcome.output !== undefined ? { output: outcome.output } : undefined
      }
    },
    continuationNote: (report) => originContinuationNote(target, report.evidence)
  }
}

function planGithub(p: WatchParams, timeoutSeconds: number, graceMs: number): PlannedWatch {
  // The watcher gets the effective cap so it can end with its own TIMEOUT verdict before the grace-extended kill.
  const { mode, argv } = githubWatchArgv({ ...p, timeoutSeconds })
  const hardTimeoutMs = timeoutSeconds * MILLISECONDS_PER_SECOND + graceMs
  return {
    forge: 'github',
    mode,
    background: p.background === true,
    hardTimeoutMs,
    pr: p.pr,
    evidenceExt: 'ndjson',
    async run(ctx) {
      const exit = await runGithubWatch({
        executable: ctx.options.executable,
        args: ctx.options.executableArgs,
        argv,
        cwd: ctx.cwd,
        signal: ctx.signal,
        hardTimeoutMs,
        evidence: ctx.evidence,
        onProgress: ctx.onProgress
      })
      const verdict = exit.status === 'verdict' ? exit.verdict : undefined
      return {
        exit,
        statusFields: verdict && { exitCode: verdict.exitCode },
        payload: verdict && { verdict: verdict.raw }
      }
    },
    continuationNote: (report) => githubContinuationNote(report.evidence)
  }
}

function planWatch(p: WatchParams, graceMs: number): PlannedWatch {
  if (p.statusOnly && p.background) fail('statusOnly runs in the foreground')
  const timeoutSeconds = p.statusOnly ? STATUS_ONLY_TIMEOUT_SECONDS : (p.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS)
  return p.forge === 'origin' ? planOrigin(p, timeoutSeconds) : planGithub(p, timeoutSeconds, graceMs)
}

type StatusUi = ExtensionContext['ui']
type OnProgress = (id: string, summary: string) => void

class Watch {
  readonly id: string
  readonly number: number
  readonly plan: PlannedWatch
  readonly startedAt = new Date().toISOString()
  readonly controller = new AbortController()
  readonly settled = Promise.withResolvers<WatchReport>()
  readonly epoch: number
  ui: StatusUi | undefined
  onProgress: OnProgress | undefined
  last = 'starting'

  constructor(
    number: number,
    plan: PlannedWatch,
    ui: StatusUi | undefined,
    onProgress: OnProgress | undefined,
    epoch: number
  ) {
    this.number = number
    this.epoch = epoch
    this.id = `watch-${number}-${randomUUID().slice(0, ID_SUFFIX_LENGTH)}`
    this.plan = plan
    this.ui = ui
    this.onProgress = plan.background ? undefined : onProgress
  }

  observe(summary: string) {
    this.last = summary
    this.ui?.setStatus(`pstack-watch-${this.id}`, `pr-watch ${this.number}: ${summary}`)
    this.onProgress?.(this.id, summary)
  }

  release() {
    this.ui?.setStatus(`pstack-watch-${this.id}`, undefined)
    this.ui = undefined
    this.onProgress = undefined
  }
}

const headline = (report: WatchReport) =>
  isSuccessOutcome(report.outcome)
    ? report.summary
    : `${report.outcome}${report.reason ? `: ${sanitizeTerminal(report.reason, SUMMARY_LIMIT)}` : ''}`

const WAKE_OPTIONS = { triggerTurn: true, deliverAs: 'followUp' } as const

async function attempt(action: () => unknown, onError: (message: string) => unknown) {
  try {
    await action()
  } catch (error) {
    await onError(redact(errorMessage(error)))
  }
}

function verdictEntry(report: WatchReport) {
  return {
    source: 'watch-pr',
    id: report.id,
    forge: report.forge,
    mode: report.mode,
    ...(report.pr !== undefined && { pr: report.pr }),
    verdict: report.summary,
    ...(report.exitCode !== undefined && { exitCode: report.exitCode }),
    evidence: report.evidence
  }
}

const canDeliver = (ctx: ExtensionContext) => ctx.mode === 'tui' || ctx.mode === 'rpc'

function continuation(report: WatchReport, note: string) {
  const exit = report.exitCode === undefined ? '' : ` (exit ${report.exitCode})`
  const head = `PR watch ${report.id} finished: ${headline(report)}${exit}. ${note}`
  const problem =
    report.evidenceError === undefined
      ? ''
      : ` Artifacts incomplete (${sanitizeTerminal(report.evidenceError, SUMMARY_LIMIT)}). Read the result with action list and id ${report.id}.`
  return {
    customType: 'pstack-watch-pr',
    content: head.slice(0, CONTINUATION_LIMIT - problem.length) + problem,
    display: true,
    details: {
      id: report.id,
      outcome: report.outcome,
      error: !isSuccessOutcome(report.outcome),
      exitCode: report.exitCode,
      evidence: report.evidence
    }
  }
}

async function stopped(watch: Watch) {
  const wait = new AbortController()
  try {
    return await Promise.race([watch.settled.promise, delay(STOP_WAIT_MS, undefined, { signal: wait.signal })])
  } finally {
    wait.abort()
  }
}

class Watches {
  readonly pi: ExtensionAPI
  readonly options: DriverOptions
  readonly active = new Map<string, Watch>()
  readonly retained = new Map<string, WatchReport>()
  admission: 'open' | 'paused' | 'closed' = 'open'
  epoch = 0
  stopping: Promise<boolean> | undefined = undefined
  counter = 0

  constructor(pi: ExtensionAPI, options: WatchPrOptions) {
    this.pi = pi
    this.options = {
      executable: options.executable ?? BUNDLED_WATCHER,
      executableArgs: options.executableArgs ?? [],
      originExecutable: options.originExecutable ?? 'origin',
      originExecutableArgs: options.originExecutableArgs ?? [],
      deadlineGraceMs: options.deadlineGraceMs ?? DEADLINE_GRACE_MS
    }
  }

  async observe(watch: Watch, ctx: ExtensionContext, files: EvidenceFiles) {
    const log = evidenceLog(files.evidence)
    let seen: DriverResult
    try {
      await mkdir(files.dir, { recursive: true, mode: PRIVATE_DIR_MODE })
      await atomicWrite(files.status, JSON.stringify({ ...files.base, state: 'running' }))
      seen = await watch.plan.run({
        cwd: ctx.cwd,
        signal: watch.controller.signal,
        evidence: log,
        onProgress: (summary) => watch.observe(summary),
        options: this.options
      })
    } catch (error) {
      seen = { exit: { status: 'failed', reason: redact(errorMessage(error)), stderr: '' } }
    }
    return { ...seen, ...(await log.finish()) }
  }

  statusRecord(
    watch: Watch,
    files: EvidenceFiles,
    seen: DriverResult & { dropped: number; failure?: string | undefined }
  ): Omit<WatchReport, 'verdict' | 'output'> {
    const { exit, dropped, failure, statusFields } = seen
    return {
      ...files.base,
      outcome: exit.status,
      summary: seen.summary ?? watch.last,
      ...statusFields,
      ...(exit.status === 'failed' && { reason: exit.reason }),
      ...(exit.status === 'failed' && exit.stderr && { stderr: exit.stderr }),
      ...(dropped && { evidenceDropped: dropped }),
      ...(failure && { evidenceError: failure })
    }
  }

  async run(watch: Watch, ctx: ExtensionContext, files: EvidenceFiles): Promise<WatchReport> {
    const seen = await this.observe(watch, ctx, files)
    const baseStatus = this.statusRecord(watch, files, seen)
    const initialReport: WatchReport = { ...baseStatus, ...seen.payload }
    const persist = (error?: string) =>
      atomicWrite(
        files.status,
        JSON.stringify({
          ...baseStatus,
          ...(error !== undefined && { continuationError: error }),
          state: initialReport.outcome,
          finishedAt: new Date().toISOString()
        })
      )
    const report = { ...initialReport }
    try {
      await attempt(persist, (error) => (report.evidenceError ??= error))
      if (watch.epoch === this.epoch && isSuccessOutcome(report.outcome)) {
        await attempt(
          () => this.pi.appendEntry(VERDICT_ENTRY, verdictEntry(report)),
          (error) => (report.evidenceError ??= error)
        )
      }
      if (this.deliverable(watch, ctx, report)) {
        await attempt(
          () => this.pi.sendMessage(continuation(report, watch.plan.continuationNote(report)), WAKE_OPTIONS),
          async (error) => {
            report.continuationError = error
            await attempt(
              () => persist(error),
              (persistError) => (report.evidenceError ??= persistError)
            )
          }
        )
      }
    } finally {
      this.active.delete(watch.id)
      watch.release()
    }
    if (watch.plan.background && watch.epoch === this.epoch) this.retain(report)
    return report
  }

  deliverable(watch: Watch, ctx: ExtensionContext, report: WatchReport) {
    return (
      watch.plan.background &&
      report.outcome !== 'cancelled' &&
      watch.epoch === this.epoch &&
      !watch.controller.signal.aborted &&
      canDeliver(ctx)
    )
  }

  retain(report: WatchReport) {
    this.retained.set(report.id, report)
    for (const id of this.retained.keys()) {
      if (this.retained.size <= MAX_RETAINED) break
      this.retained.delete(id)
    }
  }

  async start(
    ctx: ExtensionContext,
    p: WatchParams,
    signal: AbortSignal | undefined,
    onProgress: OnProgress
  ): Promise<{ kind: 'background'; watch: Watch } | { kind: 'completed'; report: WatchReport }> {
    const watchPlan = planWatch(p, this.options.deadlineGraceMs)
    if (watchPlan.background && !canDeliver(ctx)) {
      fail('background watches need a TUI or RPC session to deliver their result; run this watch in the foreground')
    }
    if (this.admission === 'closed') fail('The session has shut down')
    if (this.admission === 'paused') fail('The watcher session is pausing')
    if (this.active.size >= MAX_WATCHES) fail(`At most ${MAX_WATCHES} PR watches can run at once`)
    if (signal?.aborted) {
      return {
        kind: 'completed',
        report: {
          id: 'watch-0',
          forge: watchPlan.forge,
          mode: watchPlan.mode,
          background: watchPlan.background,
          startedAt: new Date().toISOString(),
          outcome: 'cancelled',
          summary: 'cancelled',
          evidence: '',
          ...(watchPlan.pr !== undefined && { pr: watchPlan.pr })
        }
      }
    }
    this.counter += 1
    const watch = new Watch(this.counter, watchPlan, ctx.hasUI ? ctx.ui : undefined, onProgress, this.epoch)
    const files = evidenceFiles(ctx, watch)
    watch.observe('starting')
    this.active.set(watch.id, watch)
    void this.run(watch, ctx, files).then(watch.settled.resolve)
    if (watch.plan.background) return { kind: 'background', watch }
    const abort = () => watch.controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      return { kind: 'completed', report: await watch.settled.promise }
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  list() {
    return [...this.active.values()]
      .filter((watch) => watch.epoch === this.epoch)
      .map(({ id, plan, startedAt, last }) => ({
        id,
        forge: plan.forge,
        mode: plan.mode,
        background: plan.background,
        startedAt,
        last
      }))
  }

  lookup(id: string) {
    const running = this.list().find((entry) => entry.id === id)
    if (running) return { ...result(running), isError: false }
    const report = this.retained.get(id)
    if (!report) fail(`No PR watch ${id} in this session branch`)
    const { outcome, summary } = report
    return { ...result(report), details: { id, state: outcome, summary }, isError: !isSuccessOutcome(outcome) }
  }

  async stop(id: string) {
    const watch = this.active.get(id)
    if (!watch || watch.epoch !== this.epoch) fail(`No running PR watch ${id} in this session`)
    watch.controller.abort()
    const report = await stopped(watch)
    return { id: watch.id, outcome: report?.outcome ?? 'stopping' }
  }

  stopAll(reason: 'pause' | 'tree' | 'shutdown' = 'pause') {
    if (reason !== 'pause') {
      this.epoch += 1
      this.retained.clear()
    }
    if (reason === 'shutdown') this.admission = 'closed'
    else if (this.admission === 'open') this.admission = 'paused'
    this.stopping ??= (async () => {
      const running = Array.from(this.active.values())
      for (const watch of running) watch.controller.abort()
      const outcomes = await Promise.all(running.map(stopped))
      return outcomes.every((outcome) => outcome !== undefined)
    })().finally(() => {
      if (this.admission === 'paused') this.admission = 'open'
      this.stopping = undefined
    })
    return this.stopping
  }
}

interface EvidenceFiles {
  dir: string
  evidence: string
  status: string
  base: Pick<WatchReport, 'id' | 'forge' | 'mode' | 'background' | 'startedAt' | 'evidence' | 'pr'>
}

function evidenceFiles(ctx: ExtensionContext, watch: Watch): EvidenceFiles {
  const dir = join(artifacts(ctx), 'watch-pr')
  const { id, plan, startedAt } = watch
  const { forge, mode, background, pr, evidenceExt } = plan
  const evidence = join(dir, `${id}.${evidenceExt}`)
  return {
    dir,
    evidence,
    status: join(dir, `${id}.status.json`),
    base: { id, forge, mode, background, startedAt, evidence: redact(evidence), ...(pr !== undefined && { pr }) }
  }
}

export function registerWatchPr(pi: ExtensionAPI, options: WatchPrOptions = {}) {
  const watches = new Watches(pi, options)
  pi.on('session_shutdown', async () => {
    await watches.stopAll('shutdown')
    for (const watch of watches.active.values()) watch.release()
  })
  pi.on('session_tree', async () => {
    await watches.stopAll('tree')
  })
  pi.registerTool<typeof watchPrParameters, WatchDetails | undefined>({
    name: 'pstack_watch_pr',
    label: 'Pstack PR watch',
    description: `Observe a PR (default action watch). forge github (default) watches a PR, connected stack or queued stack with the bundled read-only watch-pr executable and needs gh and bun; verdicts stream as progress and the terminal verdict returns with evidence paths. forge origin needs pr and runs \`origin pr checks <pr> --watch\` and then \`origin pr view <pr> --checks\` once; the Origin CLI polls every 10 seconds, has no stack watcher, and a completed watch returns the CLI's exit code (0 checks passed, 1 failed or none reported) with its text in the evidence file, so re-read the PR before acting. statusOnly returns one status in the foreground. background returns an id and wakes the parent once on a terminal result. Limits: ${MAX_WATCHES} concurrent watches, local runtime cap ${DEFAULT_TIMEOUT_SECONDS}s unless timeoutSeconds is set (maximum ${MAX_TIMEOUT_SECONDS}), stackPrs at most ${MAX_STACK}. action list shows running watches, or with id the result of a finished background watch from this branch, and action stop cancels one by id. Never writes to GitHub or Origin.`,
    parameters: watchPrParameters,
    async execute(_id, p, signal, onUpdate, ctx) {
      if (p.action === 'list') return p.id === undefined ? result(watches.list()) : watches.lookup(p.id)
      if (p.action === 'stop') {
        if (!p.id) fail('Provide a PR watch id to stop.')
        return result(await watches.stop(p.id))
      }
      const runId = options.currentRunId?.()
      const epoch = watches.epoch
      const progress: OnProgress = (id, summary) =>
        onUpdate?.({ content: [{ type: 'text', text: summary }], details: { id, state: 'running', summary } })
      const started = await watches.start(ctx, p, signal, progress)
      if (started.kind === 'background') {
        const next =
          'The parent wakes once on a terminal result. Use action list (with this id for the result) to check or action stop with this id.'
        return {
          ...result({ id: started.watch.id, background: true, next }),
          details: { id: started.watch.id, state: 'running', summary: started.watch.last }
        }
      }
      const { id, outcome, summary } = started.report
      const isError = !isSuccessOutcome(outcome)
      return {
        ...result(started.report),
        details: { id, state: outcome, summary, ...(runId !== undefined && epoch === watches.epoch && { runId }) },
        isError
      }
    }
  })
  return () => watches.stopAll()
}
