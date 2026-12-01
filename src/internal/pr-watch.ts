import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'

import { packageRoot } from '../lib/resources.ts'
import { sanitizeTerminal } from '../lib/text.ts'
import { errorMessage } from '../lib/validation.ts'
import { type GithubDone, runGithubWatch } from './github-watch.ts'
import { type OriginDone, type OriginTarget, originEnv, originRepo, runOriginWatch } from './origin.ts'
import { artifacts, atomicWrite, fail, result, stringEnum } from './support.ts'
import { type EvidenceLog, evidenceLog, type WatcherExit } from './watch-process.ts'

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
}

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
  extra?: Pick<WatchReport, 'exitCode' | 'verdict' | 'output' | 'snapshotError'> | undefined
}

interface DriverContext {
  cwd: string
  signal: AbortSignal
  evidence: EvidenceLog
  onProgress: (summary: string) => void
  options: Required<WatchPrOptions>
}

interface PlannedWatch extends PlanBase {
  run: (ctx: DriverContext) => Promise<DriverResult>
  continuationNote: (report: WatchReport) => string
}

const ORIGIN_UNSUPPORTED = [
  'stackPrs',
  'intervalSeconds',
  'sweepIntervalSeconds',
  'maxQueryErrors',
  'allowDraft'
] as const

const isSuccessOutcome = (outcome: WatchReport['outcome']) => outcome === 'verdict' || outcome === 'completed'

function planOrigin(p: WatchParams, timeoutSeconds: number): PlannedWatch {
  if (p.pr === undefined) fail('forge origin requires pr')
  const unsupported: string[] = ORIGIN_UNSUPPORTED.filter((name) => p[name] !== undefined)
  if (p.mode !== undefined && p.mode !== 'single') unsupported.push('mode')
  if (unsupported.length) fail(`forge origin does not support ${unsupported.join(', ')}`)
  const target: OriginTarget = { pr: p.pr, repo: originRepo(p.owner, p.repo) }
  const watching = p.statusOnly !== true
  const hardTimeoutMs = timeoutSeconds * MILLISECONDS_PER_SECOND
  return {
    forge: 'origin',
    mode: 'single',
    background: p.background === true,
    hardTimeoutMs,
    pr: p.pr,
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
        extra: {
          ...(outcome.exit.status === 'completed' && { exitCode: outcome.exit.exitCode }),
          ...(outcome.output !== undefined && { output: outcome.output }),
          ...(outcome.snapshotError !== undefined && { snapshotError: outcome.snapshotError })
        }
      }
    },
    continuationNote: (report) =>
      `The Origin output for #${report.pr} is in ${report.evidence}. Read it, apply the babysit or shipping policy, and re-read live state with \`origin pr view ${report.pr} --checks\` before acting.`
  }
}

function planGithub(p: WatchParams, timeoutSeconds: number, graceMs: number): PlannedWatch {
  const mode = p.mode ?? 'single'
  if (p.stackPrs && mode !== 'queued-stack') fail('stackPrs requires mode queued-stack')
  const argv = [
    ...(p.owner ? [`--owner=${p.owner}`] : []),
    ...(p.repo ? [`--repo=${p.repo}`] : []),
    ...(p.pr ? [`--pr=${p.pr}`] : []),
    ...(mode === 'stack' ? ['--stack'] : []),
    ...(mode === 'queued-stack' ? ['--queued-stack'] : []),
    ...(p.stackPrs ? [`--stack-prs=${p.stackPrs.join(',')}`] : []),
    ...(p.intervalSeconds ? [`--interval=${p.intervalSeconds}`] : []),
    ...(p.sweepIntervalSeconds ? [`--sweep-interval=${p.sweepIntervalSeconds}`] : []),
    ...(p.timeoutSeconds && !p.statusOnly ? [`--timeout=${p.timeoutSeconds}`] : []),
    ...(p.maxQueryErrors ? [`--max-query-errors=${p.maxQueryErrors}`] : []),
    ...(p.allowDraft ? ['--allow-draft'] : []),
    ...(p.statusOnly ? ['--status-only'] : [])
  ]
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
      return {
        exit,
        extra: exit.status === 'verdict' ? { exitCode: exit.verdict.exitCode, verdict: exit.verdict.raw } : undefined
      }
    },
    continuationNote: (report) =>
      `Verdict lines and status are in ${report.evidence}. Read the terminal verdict there, apply the babysit or shipping policy to it, and re-read live PR state before acting.`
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
  ui: StatusUi | undefined
  onProgress: OnProgress | undefined
  last = 'starting'

  constructor(number: number, plan: PlannedWatch, ui: StatusUi | undefined, onProgress: OnProgress | undefined) {
    this.number = number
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

function continuation(report: WatchReport, note: string) {
  const exit = report.exitCode === undefined ? '' : ` (exit ${report.exitCode})`
  const content = `PR watch ${report.id} finished: ${headline(report)}${exit}. ${note}`
  return {
    customType: 'pstack-watch-pr',
    content: content.slice(0, CONTINUATION_LIMIT),
    display: true,
    details: { id: report.id, outcome: report.outcome, exitCode: report.exitCode, evidence: report.evidence }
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
  readonly options: Required<WatchPrOptions>
  readonly active = new Map<string, Watch>()
  admission: 'open' | 'paused' | 'closed' = 'open'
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
      seen = { exit: { status: 'failed', reason: errorMessage(error), stderr: '' } }
    }
    return { ...seen, ...(await log.finish()) }
  }

  report(
    watch: Watch,
    files: EvidenceFiles,
    seen: DriverResult & { dropped: number; failure?: string | undefined }
  ): WatchReport {
    const { exit, dropped, failure, extra } = seen
    return {
      ...files.base,
      outcome: exit.status,
      summary: seen.summary ?? watch.last,
      ...extra,
      ...(exit.status === 'failed' && { reason: exit.reason }),
      ...(exit.status === 'failed' && exit.stderr && { stderr: exit.stderr }),
      ...(dropped && { evidenceDropped: dropped }),
      ...(failure && { evidenceError: failure })
    }
  }

  async run(watch: Watch, ctx: ExtensionContext): Promise<WatchReport> {
    const files = evidenceFiles(ctx, watch)
    const seen = await this.observe(watch, ctx, files)
    const report = this.report(watch, files, seen)
    const persist = async () => {
      const { verdict: _verdict, output: _output, ...status } = report
      const finishedAt = new Date().toISOString()
      await atomicWrite(files.status, JSON.stringify({ ...status, state: report.outcome, finishedAt }))
    }
    try {
      await persist()
      if (isSuccessOutcome(report.outcome)) {
        this.pi.appendEntry('pstack.verdict', {
          source: 'watch-pr',
          id: report.id,
          forge: report.forge,
          mode: report.mode,
          ...(report.pr !== undefined && { pr: report.pr }),
          verdict: report.summary,
          ...(report.exitCode !== undefined && { exitCode: report.exitCode }),
          evidence: report.evidence
        })
      }
      if (
        watch.plan.background &&
        !watch.controller.signal.aborted &&
        this.admission !== 'closed' &&
        (ctx.mode === 'tui' || ctx.mode === 'rpc')
      ) {
        try {
          this.pi.sendMessage(continuation(report, watch.plan.continuationNote(report)), {
            triggerTurn: true,
            deliverAs: 'followUp'
          })
        } catch (error) {
          report.continuationError = errorMessage(error)
          await persist()
        }
      }
    } catch (error) {
      report.evidenceError ??= errorMessage(error)
    } finally {
      this.active.delete(watch.id)
      watch.release()
    }
    return report
  }

  async start(ctx: ExtensionContext, p: WatchParams, signal: AbortSignal | undefined, onProgress: OnProgress) {
    const watchPlan = planWatch(p, this.options.deadlineGraceMs)
    if (this.admission === 'closed') fail('The session has shut down')
    if (this.admission === 'paused') fail('The watcher session is pausing')
    if (this.active.size >= MAX_WATCHES) fail(`At most ${MAX_WATCHES} PR watches can run at once`)
    this.counter += 1
    const watch = new Watch(this.counter, watchPlan, ctx.hasUI ? ctx.ui : undefined, onProgress)
    this.active.set(watch.id, watch)
    watch.observe('starting')
    void this.run(watch, ctx).then(watch.settled.resolve)
    if (watch.plan.background && !signal?.aborted) return watch
    const abort = () => watch.controller.abort()
    if (signal?.aborted) abort()
    else signal?.addEventListener('abort', abort, { once: true })
    try {
      return await watch.settled.promise
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  list() {
    return Array.from(this.active.values(), ({ id, plan, startedAt, last }) => ({
      id,
      forge: plan.forge,
      mode: plan.mode,
      background: plan.background,
      startedAt,
      last
    }))
  }

  async stop(id: string | undefined) {
    const watch = id === undefined ? undefined : this.active.get(id)
    if (!watch) fail(`No running PR watch ${id} in this session`)
    watch.controller.abort()
    const report = await stopped(watch)
    return { id: watch.id, outcome: report?.outcome ?? 'stopping' }
  }

  stopAll(close = false) {
    if (close) this.admission = 'closed'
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
    base: { id, forge, mode, background, startedAt, evidence, ...(pr !== undefined && { pr }) }
  }
}

export function registerWatchPr(pi: ExtensionAPI, options: WatchPrOptions = {}) {
  const watches = new Watches(pi, options)
  pi.on('session_shutdown', async () => {
    await watches.stopAll(true)
    for (const watch of watches.active.values()) watch.release()
  })
  pi.on('session_tree', async () => {
    await watches.stopAll()
  })
  pi.registerTool<typeof watchPrParameters, WatchDetails | undefined>({
    name: 'pstack_watch_pr',
    label: 'Pstack PR watch',
    description: `Observe a PR (default action watch). forge github (default) watches a PR, connected stack or queued stack with the bundled read-only watch-pr executable and needs gh and bun; verdicts stream as progress and the terminal verdict returns with evidence paths. forge origin needs pr and runs \`origin pr checks <pr> --watch\` and then \`origin pr view <pr> --checks\` once; the Origin CLI polls every 10 seconds, has no stack watcher, and a completed watch returns the CLI's exit code (0 checks passed, 1 failed or none reported) with its text in the evidence file, so re-read the PR before acting. statusOnly returns one status in the foreground. background returns an id and wakes the parent once on a terminal result. Limits: ${MAX_WATCHES} concurrent watches, local runtime cap ${DEFAULT_TIMEOUT_SECONDS}s unless timeoutSeconds is set (maximum ${MAX_TIMEOUT_SECONDS}), stackPrs at most ${MAX_STACK}. action list shows running watches and action stop cancels one by id. Never writes to GitHub or Origin.`,
    parameters: watchPrParameters,
    async execute(_id, p, signal, onUpdate, ctx) {
      if (p.action === 'list') return result(watches.list())
      if (p.action === 'stop') return result(await watches.stop(p.id))
      const progress: OnProgress = (id, summary) =>
        onUpdate?.({ content: [{ type: 'text', text: summary }], details: { id, state: 'running', summary } })
      const started = await watches.start(ctx, p, signal, progress)
      if (started instanceof Watch) {
        const next = 'The parent wakes once on a terminal result. Use action list to check or action stop with this id.'
        return {
          ...result({ id: started.id, background: true, next }),
          details: { id: started.id, state: 'running', summary: started.last }
        }
      }
      const { id, outcome, summary } = started
      const isError = !isSuccessOutcome(outcome)
      return { ...result(started), details: { id, state: outcome, summary }, isError }
    }
  })
  return () => watches.stopAll()
}
