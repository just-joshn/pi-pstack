import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'

import { packageRoot } from '../lib/resources.ts'
import { sanitizeTerminal } from '../lib/text.ts'
import { errorMessage, isRecord, parseJson } from '../lib/validation.ts'
import {
  type OriginDone,
  type OriginOutcome,
  type OriginTarget,
  originEnv,
  originRepo,
  runOriginWatch
} from './origin.ts'
import { artifacts, atomicWrite, fail, result, stringEnum } from './support.ts'
import { type EvidenceLog, evidenceLog, type Protocol, redact, runWatcher, type WatcherExit } from './watch-process.ts'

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

/** Set on every watcher so `gh` never prompts, checks for updates or colors output. */
const FORCED_ENV: readonly (readonly [string, string])[] = [
  ['GH_PROMPT_DISABLED', '1'],
  ['GH_NO_UPDATE_NOTIFIER', '1'],
  ['NO_COLOR', '1']
]
const ENV_ALLOWLIST = [
  'PATH',
  'SystemRoot',
  'TEMP',
  'USERPROFILE',
  'HOME',
  'USER',
  'LOGNAME',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_HOST',
  'GH_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'BUN_INSTALL'
] as const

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
  /** The Origin CLI, and arguments placed before its subcommand. */
  originExecutable?: string
  originExecutableArgs?: readonly string[]
  deadlineGraceMs?: number
}

type Mode = 'single' | 'stack' | 'queued-stack'
type Forge = 'github' | 'origin'
type Verdict = { kind: string; sequence: number; raw: Record<string, unknown> } & (
  | { terminal: false }
  | { terminal: true; exitCode: number }
)
type TerminalVerdict = Extract<Verdict, { terminal: true }>
type GithubDone = { status: 'verdict'; verdict: TerminalVerdict }
type Done = GithubDone | OriginDone

const VERDICT_KINDS = new Set([
  'QUEUE',
  'STATUS',
  'WAITING',
  'ADVANCE',
  'RETRY',
  'READY',
  'COMPLETE',
  'BLOCKER',
  'TIMEOUT'
])

function parseVerdict(line: string): Verdict {
  const raw = parseJson(line, 'watcher verdict')
  if (
    !isRecord(raw) ||
    raw.schemaVersion !== 1 ||
    typeof raw.kind !== 'string' ||
    !VERDICT_KINDS.has(raw.kind) ||
    !Number.isInteger(raw.sequence) ||
    typeof raw.terminal !== 'boolean'
  )
    fail('Unexpected watcher verdict shape')
  const common = { kind: raw.kind, sequence: Number(raw.sequence), raw }
  if (!raw.terminal) return { ...common, terminal: false }
  if (!Number.isInteger(raw.exitCode)) fail('Terminal verdict has no exit code')
  return { ...common, terminal: true, exitCode: Number(raw.exitCode) }
}

const prNumber = (value: unknown) =>
  isRecord(value) && typeof value.number === 'number' ? `#${value.number}` : undefined

function summarize({ kind, raw }: Verdict) {
  const detail = [
    prNumber(raw.frontier),
    isRecord(raw.blocker) && typeof raw.blocker.kind === 'string' ? raw.blocker.kind : undefined,
    Array.isArray(raw.rows) ? `${raw.rows.length} PRs` : undefined,
    Array.isArray(raw.queue) ? `${raw.queue.length} queued` : undefined,
    typeof raw.remaining === 'number' ? `${raw.remaining} left` : undefined,
    typeof raw.consecutiveFailures === 'number' ? `${raw.consecutiveFailures} query errors` : undefined
  ].filter((part) => part !== undefined)
  return sanitizeTerminal(detail.length ? `${kind} ${detail.join(', ')}` : kind, SUMMARY_LIMIT)
}

/** The bundled GitHub watcher prints one JSON verdict per line and ends with a terminal one. */
function verdictProtocol(onVerdict: (verdict: Verdict, line: string) => void): Protocol<GithubDone> {
  let terminal: TerminalVerdict | undefined
  return {
    line(line) {
      if (!line.trim()) return
      if (terminal) fail('Output after the terminal verdict')
      const verdict = parseVerdict(line)
      onVerdict(verdict, line)
      if (verdict.terminal) terminal = verdict
    },
    end(code, signal, pending) {
      if (pending.length) return { status: 'failed', reason: 'incomplete verdict line' }
      if (!terminal)
        return { status: 'failed', reason: `watcher exited (${signal ?? code}) without a terminal verdict` }
      if (terminal.exitCode !== code)
        return { status: 'failed', reason: `watcher exited ${code} after verdict ${terminal.exitCode}` }
      return { status: 'verdict', verdict: terminal }
    }
  }
}

export interface WatchReport {
  id: string
  forge: Forge
  mode: Mode
  background: boolean
  startedAt: string
  /** `verdict` is a GitHub watcher verdict. `completed` is an Origin command that ran to its end. */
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
  /** Origin status text, bounded. The evidence file holds the rest. */
  output?: string
  snapshotError?: string
}
export interface WatchDetails {
  id: string
  state: 'running' | WatchReport['outcome']
  summary: string
}

type Plan = { mode: Mode; background: boolean; hardTimeoutMs: number; pr: number | undefined } & (
  | { forge: 'github'; argv: string[] }
  | { forge: 'origin'; target: OriginTarget; watching: boolean }
)

const ORIGIN_UNSUPPORTED = [
  'stackPrs',
  'intervalSeconds',
  'sweepIntervalSeconds',
  'maxQueryErrors',
  'allowDraft'
] as const

/** Origin has no stack watcher: its CLI polls one change on its own schedule, so only a single `pr` is accepted. */
function originPlan(p: WatchParams): Plan {
  if (p.pr === undefined) fail('forge origin requires pr')
  const unsupported: string[] = ORIGIN_UNSUPPORTED.filter((name) => p[name] !== undefined)
  if (p.mode !== undefined && p.mode !== 'single') unsupported.push('mode')
  if (unsupported.length) fail(`forge origin does not support ${unsupported.join(', ')}`)
  if (p.statusOnly && p.background) fail('statusOnly runs in the foreground')
  const seconds = p.statusOnly ? STATUS_ONLY_TIMEOUT_SECONDS : (p.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS)
  return {
    forge: 'origin',
    mode: 'single',
    background: p.background === true,
    // The CLI has no deadline of its own, so the local cap is the deadline.
    hardTimeoutMs: seconds * MILLISECONDS_PER_SECOND,
    pr: p.pr,
    target: { pr: p.pr, repo: originRepo(p.owner, p.repo) },
    watching: p.statusOnly !== true
  }
}

function plan(p: WatchParams, graceMs: number): Plan {
  if (p.forge === 'origin') return originPlan(p)
  const mode = p.mode ?? 'single'
  if (p.stackPrs && mode !== 'queued-stack') fail('stackPrs requires mode queued-stack')
  if (p.statusOnly && p.background) fail('statusOnly runs in the foreground')
  const timeoutSeconds = p.statusOnly ? STATUS_ONLY_TIMEOUT_SECONDS : (p.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS)
  // Each value is attached to its flag with `=`, so none can be read as another option.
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
  return {
    forge: 'github',
    argv,
    mode,
    pr: p.pr,
    background: p.background === true,
    hardTimeoutMs: timeoutSeconds * MILLISECONDS_PER_SECOND + graceMs
  }
}

function watcherEnv() {
  const env: NodeJS.ProcessEnv = Object.fromEntries(FORCED_ENV)
  for (const name of ENV_ALLOWLIST) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

type StatusUi = ExtensionContext['ui']
type OnProgress = (id: string, summary: string) => void

class Watch {
  readonly id: string
  readonly number: number
  readonly forge: Forge
  readonly mode: Mode
  readonly pr: number | undefined
  readonly background: boolean
  readonly startedAt = new Date().toISOString()
  readonly controller = new AbortController()
  readonly settled = Promise.withResolvers<WatchReport>()
  ui: StatusUi | undefined
  onProgress: OnProgress | undefined
  last = 'starting'

  constructor(
    number: number,
    { forge, mode, pr, background }: Plan,
    ui: StatusUi | undefined,
    onProgress: OnProgress | undefined
  ) {
    this.number = number
    this.id = `watch-${number}-${randomUUID().slice(0, ID_SUFFIX_LENGTH)}`
    this.forge = forge
    this.mode = mode
    this.pr = pr
    this.background = background
    this.ui = ui
    this.onProgress = background ? undefined : onProgress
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
  report.outcome === 'verdict' || report.outcome === 'completed'
    ? report.summary
    : `${report.outcome}${report.reason ? `: ${sanitizeTerminal(report.reason, SUMMARY_LIMIT)}` : ''}`

function continuation(report: WatchReport) {
  const exit = report.exitCode === undefined ? '' : ` (exit ${report.exitCode})`
  const finished = `PR watch ${report.id} finished: ${headline(report)}${exit}.`
  const content =
    report.forge === 'origin'
      ? `${finished} The Origin output for #${report.pr} is in ${report.evidence}. Read it, apply the babysit or shipping policy, and re-read live state with \`origin pr view ${report.pr} --checks\` before acting.`
      : `${finished} Verdict lines and status are in ${report.evidence}. Read the terminal verdict there, apply the babysit or shipping policy to it, and re-read live PR state before acting.`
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

type Seen = Omit<OriginOutcome, 'exit'> & { exit: WatcherExit<Done> }

class Watches {
  readonly pi: ExtensionAPI
  readonly executable: string
  readonly executableArgs: readonly string[]
  readonly originExecutable: string
  readonly originExecutableArgs: readonly string[]
  readonly graceMs: number
  readonly active = new Map<string, Watch>()
  closed: boolean = false
  paused: boolean = false
  counter = 0

  constructor(pi: ExtensionAPI, options: WatchPrOptions) {
    this.pi = pi
    this.executable = options.executable ?? BUNDLED_WATCHER
    this.executableArgs = options.executableArgs ?? []
    this.originExecutable = options.originExecutable ?? 'origin'
    this.originExecutableArgs = options.originExecutableArgs ?? []
    this.graceMs = options.deadlineGraceMs ?? DEADLINE_GRACE_MS
  }

  async watch(watch: Watch, ctx: ExtensionContext, watchPlan: Plan, log: EvidenceLog): Promise<Seen> {
    const { hardTimeoutMs } = watchPlan
    const signal = watch.controller.signal
    if (watchPlan.forge === 'origin')
      return runOriginWatch({
        executable: this.originExecutable,
        args: this.originExecutableArgs,
        cwd: ctx.cwd,
        env: originEnv(),
        signal,
        hardTimeoutMs,
        target: watchPlan.target,
        watching: watchPlan.watching,
        evidence: log,
        onProgress: (summary) => watch.observe(summary)
      })
    const exit = await runWatcher({
      executable: this.executable,
      argv: [...this.executableArgs, ...watchPlan.argv],
      cwd: ctx.cwd,
      env: watcherEnv(),
      signal,
      hardTimeoutMs,
      redact,
      protocol: verdictProtocol((verdict, line) => {
        log.append(line, verdict.terminal)
        watch.observe(summarize(verdict))
      })
    })
    return { exit }
  }

  async observe(watch: Watch, ctx: ExtensionContext, watchPlan: Plan, files: EvidenceFiles) {
    const log = evidenceLog(files.evidence)
    let seen: Seen
    try {
      await mkdir(files.dir, { recursive: true, mode: PRIVATE_DIR_MODE })
      await atomicWrite(files.status, JSON.stringify({ ...files.base, state: 'running' }))
      seen = await this.watch(watch, ctx, watchPlan, log)
    } catch (error) {
      seen = { exit: { status: 'failed', reason: errorMessage(error), stderr: '' } }
    }
    return { ...seen, ...(await log.finish()) }
  }

  report(
    watch: Watch,
    files: EvidenceFiles,
    seen: Seen & { dropped: number; failure?: string | undefined }
  ): WatchReport {
    const { exit, dropped, failure } = seen
    return {
      ...files.base,
      outcome: exit.status,
      summary: seen.summary ?? watch.last,
      ...(exit.status === 'verdict' && { exitCode: exit.verdict.exitCode }),
      ...(exit.status === 'completed' && { exitCode: exit.exitCode }),
      ...(seen.output !== undefined && { output: seen.output }),
      ...(seen.snapshotError !== undefined && { snapshotError: seen.snapshotError }),
      ...(exit.status === 'failed' && { reason: exit.reason }),
      ...(exit.status === 'failed' && exit.stderr && { stderr: exit.stderr }),
      ...(dropped && { evidenceDropped: dropped }),
      ...(failure && { evidenceError: failure }),
      ...(exit.status === 'verdict' && { verdict: exit.verdict.raw })
    }
  }

  async run(watch: Watch, ctx: ExtensionContext, watchPlan: Plan): Promise<WatchReport> {
    const files = evidenceFiles(ctx, watch)
    const seen = await this.observe(watch, ctx, watchPlan, files)
    const report = this.report(watch, files, seen)
    const persist = async () => {
      const { verdict: _verdict, output: _output, ...status } = report
      const finishedAt = new Date().toISOString()
      await atomicWrite(files.status, JSON.stringify({ ...status, state: report.outcome, finishedAt }))
    }
    try {
      await persist()
      if (report.outcome === 'verdict' || report.outcome === 'completed') {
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
        watch.background &&
        !watch.controller.signal.aborted &&
        !this.closed &&
        (ctx.mode === 'tui' || ctx.mode === 'rpc')
      ) {
        try {
          this.pi.sendMessage(continuation(report), { triggerTurn: true, deliverAs: 'followUp' })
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
    const watchPlan = plan(p, this.graceMs)
    if (this.closed) fail('The session has shut down')
    if (this.paused) fail('The watcher session is pausing')
    if (this.active.size >= MAX_WATCHES) fail(`At most ${MAX_WATCHES} PR watches can run at once`)
    this.counter += 1
    const watch = new Watch(this.counter, watchPlan, ctx.hasUI ? ctx.ui : undefined, onProgress)
    this.active.set(watch.id, watch)
    watch.observe('starting')
    void this.run(watch, ctx, watchPlan).then(watch.settled.resolve)
    if (watch.background && !signal?.aborted) return watch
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
    return Array.from(this.active.values(), ({ id, forge, mode, background, startedAt, last }) => ({
      id,
      forge,
      mode,
      background,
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

  async stopAll() {
    this.paused = true
    const running = Array.from(this.active.values())
    for (const watch of running) watch.controller.abort()
    const outcomes = await Promise.all(running.map(stopped))
    this.paused = false
    return outcomes.every((outcome) => outcome !== undefined)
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
  // The GitHub watcher writes one JSON verdict per line. Origin output is plain text.
  const evidence = join(dir, `${watch.id}.${watch.forge === 'origin' ? 'log' : 'ndjson'}`)
  const { id, forge, mode, background, startedAt, pr } = watch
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
    watches.closed = true
    await watches.stopAll()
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
      if (p.action === 'list') return { ...result(watches.list()), details: undefined }
      if (p.action === 'stop') return { ...result(await watches.stop(p.id)), details: undefined }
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
      const isError = outcome !== 'verdict' && outcome !== 'completed'
      return { ...result(started), details: { id, state: outcome, summary }, isError }
    }
  })
  return () => watches.stopAll()
}
