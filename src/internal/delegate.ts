import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'

import { getSupportedThinkingLevels, type ModelThinkingLevel } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { isKeyRelease, matchesKey } from '@earendil-works/pi-tui'

import { arenaJudgment } from './arena.ts'
import { activeWorkerBatches, type BackgroundWorkers, workerBatchEntry } from './background.ts'
import { gitIn } from './git.ts'
import { authorizeProjectMcp, writeMcpGrant } from './mcp-authorize.ts'
import { type AuthorizedRemote, authorizeRemote, runRemoteWorker } from './remote-transport.ts'
import { type DelegateParams, parameters, type Thinking, thinkingLevels } from '../lib/delegate-parameters.ts'
import { isBennyRun } from '../lib/jobs.ts'
import { isServerName, type McpGrant } from '../lib/mcp-access.ts'
import {
  aliases,
  type Budget,
  crossJudge,
  effort,
  isRole,
  modelFor,
  type Role,
  type RoleConfig,
  selectPanel
} from '../lib/models.ts'
import type { PoolResult } from '../lib/pool.ts'
import { isRecord, parseJson } from '../lib/validation.ts'
import { availableWorkerModels, modelName, modelsInScope, readConfig, workerExtensions } from '../models.ts'
import { type ParentDiff, saveParentDiff } from './parent-diff.ts'
import { artifacts, atomicWrite, fail, piBin, result } from './support.ts'
import { workerArgs, workerPrompt } from './worker-kickoff.ts'
import { runWorkerProcess, type WorkerActivity } from './worker-process.ts'
import { runSdkWorker, type SdkModel } from './worker-sdk.ts'
import { renderWorkerCall, renderWorkerResult, WorkerLog, type RenderTheme, type WorkerDetails } from '../ui.ts'
import { type BusyPaths, createWorktree, resolveWorktreeCommit } from './worktrees.ts'

export { workerArgs } from './worker-kickoff.ts'

interface WorkerRole {
  alwaysReadOnly: boolean
  modelRole: Role
  contract?: string
  shell?: boolean
}
export const workerRoles = new Map<string, WorkerRole>([
  ['poteto-agent', { alwaysReadOnly: false, modelRole: 'feature, refactoring', contract: 'poteto-agent.md' }],
  ['comment-sicko', { alwaysReadOnly: false, modelRole: 'judgment and prose', contract: 'comment-sicko.md' }],
  ['ci-watcher', { alwaysReadOnly: true, shell: true, modelRole: 'swarm workers', contract: 'ci-watcher.md' }],
  [
    'thermo-nuclear-code-quality-review',
    {
      alwaysReadOnly: true,
      modelRole: 'judgment and prose',
      contract: 'thermo-nuclear-code-quality-review.md'
    }
  ],
  ['general-purpose', { alwaysReadOnly: false, modelRole: 'judgment and prose' }]
])
const panelModelRoles: Partial<Record<DelegateParams['mode'], Role>> = {
  arena: 'arena runners',
  interrogate: 'interrogate reviewers',
  swarm: 'swarm workers'
}

function resolveWorkers(
  p: DelegateParams,
  config: RoleConfig,
  parent: { model: string; thinking: ModelThinkingLevel },
  available: ReadonlySet<string>
) {
  const role = p.role ?? (p.mode === 'single' ? 'poteto-agent' : 'general-purpose')
  const worker = workerRoles.get(role)
  if (!worker) fail('Unknown worker role')
  const modelRole = p.modelRole ?? panelModelRoles[p.mode] ?? worker.modelRole
  if (!isRole(modelRole)) fail('Unknown model role')
  const provesFindingsInOwnWorktree = p.mode === 'interrogate'
  const readOnly = worker.alwaysReadOnly || (p.readOnly ?? !provesFindingsInOwnWorktree)
  if (p.mode !== 'swarm' && p.tasks.length !== 1) fail('Single, arena and interrogate require one shared task')
  if (p.mode === 'arena' && !p.rubric?.trim()) fail('Arena requires a common evaluation rubric')
  const panel = p.mode === 'arena' || p.mode === 'interrogate'
  const choices = panel ? (p.models ?? config.roles[modelRole]) : config.roles[modelRole]
  if (panel && (p.model || p.thinking))
    fail('Panel seats use their configured models and levels; omit model and thinking')
  if (panel && choices.length < 2) fail('A panel needs at least two seats')
  const tasks = panel ? choices.flatMap(() => p.tasks) : p.tasks
  const selections = workerModels(p, { panel, choices, count: tasks.length }, config, modelRole)
  const workers = tasks.flatMap((task, i) =>
    selections.slice(i, i + 1).map((selection) => {
      const model = modelFor(selection, parent.model)
      const inherited = parent.thinking === 'max' ? 'xhigh' : parent.thinking
      const thinking = p.thinking ?? (aliases.includes(selection) ? inherited : effort(modelRole, config.budget, model))
      return { task, model, thinking }
    })
  )
  assertReachable(
    available,
    workers.map(({ model }) => model)
  )
  const judge = p.mode === 'arena' ? crossJudge(config, parent.model, available) : undefined
  const shell = readOnly && worker.shell === true
  return { role, modelRole, readOnly, shell, workers, judge }
}

function workerModels(
  p: DelegateParams,
  batch: { panel: boolean; choices: string[]; count: number },
  config: RoleConfig,
  modelRole: Role
) {
  if (batch.panel) return batch.choices
  if (p.models) {
    if (p.mode !== 'swarm' || p.models.length !== batch.count)
      fail('Outside a panel, models takes one entry per swarm task')
    if (p.model) fail('Pass model or models, not both')
    return p.models
  }
  const { model } = p
  if (model) return Array.from({ length: batch.count }, () => model)
  return selectPanel(config, modelRole, batch.count)
}

const REPORT_SUMMARY_LIMIT = 6_000
const WORKER_TIMEOUT_MS = 1_800_000
const DEFAULT_CONCURRENCY = 3
const ID_SUFFIX_LENGTH = 8

interface WorkerRequest {
  task: string
  model: string
  index: number
  readOnly: boolean
  role: string
  modelRole: Role
  thinking?: Thinking | undefined
  id?: string
  shell?: boolean | undefined
  mcp?: McpGrant | undefined
}

type CheckoutBase = { ok: true; commit: string } | { ok: false; failure: unknown }

interface RunnerOptions {
  dir: string
  budget: Budget
  extensions: ReadonlyMap<string, string>
  workerRubric: string | undefined
  base: CheckoutBase | undefined
  detachReadOnly: boolean
  remote?: AuthorizedRemote | undefined
  runtime?: 'rpc' | 'sdk' | undefined
  sdkModel?: ((id: string) => SdkModel | undefined) | undefined
  timeoutMs?: number | 'none'
  diff: ParentDiff | undefined
  signal: AbortSignal | undefined
  log: WorkerLog | undefined
}

async function singleTranscript(sessionDir: string) {
  const sessions = (await readdir(sessionDir, { recursive: true })).filter((path) => path.endsWith('.jsonl'))
  const [session, ...others] = sessions
  return session !== undefined && !others.length ? join(sessionDir, session) : null
}

interface WorkerCheckout {
  path: string
  base: string | null
  detached: boolean
}
interface WorkerRecord {
  id: string
  sessionDir: string
  cwd: string
  model: string
  role?: string
  base?: string | null
  branch?: string | null
  detached?: boolean
  readOnly: boolean
  shell?: boolean | undefined
  thinking: Thinking
  extension?: string | undefined
  mcpServers?: string[]
  runtime?: 'rpc' | 'sdk'
  remote?: { target: string; repo: string; sha: string }
}
const isThinking = (value: unknown): value is Thinking => thinkingLevels.some((level) => level === value)
const isOptionalString = (value: unknown) => value === undefined || typeof value === 'string'
const isOptionalNullableString = (value: unknown) => value === undefined || value === null || typeof value === 'string'
const isOptionalBoolean = (value: unknown) => value === undefined || typeof value === 'boolean'
const isRemoteRef = (value: unknown): value is { target: string; repo: string; sha: string } =>
  isRecord(value) && typeof value.target === 'string' && typeof value.repo === 'string' && typeof value.sha === 'string'
const isWorkerRecord = (value: unknown): value is WorkerRecord =>
  isRecord(value) &&
  ['id', 'sessionDir', 'cwd', 'model'].every((key) => typeof value[key] === 'string') &&
  typeof value.readOnly === 'boolean' &&
  isOptionalString(value.role) &&
  isOptionalNullableString(value.base) &&
  isOptionalNullableString(value.branch) &&
  isOptionalBoolean(value.detached) &&
  isOptionalBoolean(value.shell) &&
  isOptionalString(value.extension) &&
  (value.runtime === undefined || value.runtime === 'rpc' || value.runtime === 'sdk') &&
  (value.remote === undefined || isRemoteRef(value.remote)) &&
  (value.mcpServers === undefined || (Array.isArray(value.mcpServers) && value.mcpServers.every(isServerName))) &&
  isThinking(value.thinking)

function scopedModelLookup(ctx: ExtensionContext) {
  const byId = new Map(modelsInScope(ctx).map((candidate) => [modelName(candidate), candidate]))
  return (id: string) => byId.get(id)
}

function holdWorkerPaths<T>(
  active: BusyPaths,
  sessionDir: string,
  cwd: string,
  lockCwd: boolean,
  work: () => Promise<T>
) {
  const run = () => active.hold(sessionDir, work)
  return lockCwd ? active.hold(cwd, run) : run()
}

function supportedThinking(lookup: (id: string) => SdkModel | undefined, model: string, requested: Thinking): Thinking {
  const resolved = lookup(model)
  if (!resolved) fail(`Worker model ${model} is no longer available`)
  const allowed = getSupportedThinkingLevels(resolved)
  const level = thinkingLevels.findLast(
    (candidate, i) => i <= thinkingLevels.indexOf(requested) && allowed.includes(candidate)
  )
  return level ?? fail(`Worker model ${model} has no supported thinking level at or below ${requested}`)
}

type WorkerKickoff = {
  thinking: Thinking
  prompt: string
  report: string
  mcpGrant?: string | undefined
  resumeFile?: string | undefined
}

function launchLocalWorker(
  options: Pick<RunnerOptions, 'signal' | 'timeoutMs' | 'runtime' | 'sdkModel'>,
  worker: WorkerRecord,
  run: WorkerKickoff,
  onActivity: ((activity: WorkerActivity) => void) | undefined
) {
  const timeoutMs = options.timeoutMs !== 'none' ? (options.timeoutMs ?? WORKER_TIMEOUT_MS) : undefined
  if ((worker.runtime ?? options.runtime) === 'sdk') {
    const model = options.sdkModel?.(worker.model) ?? fail(`SDK worker model ${worker.model} is not in scope`)
    return runSdkWorker({
      cwd: worker.cwd,
      sessionDir: worker.sessionDir,
      ...(run.resumeFile && { resumeFile: run.resumeFile }),
      model,
      thinkingLevel: run.thinking,
      prompt: run.prompt,
      readOnly: worker.readOnly,
      shell: worker.shell,
      ...(timeoutMs !== undefined && { timeoutMs }),
      signal: options.signal,
      onActivity
    })
  }
  const args = workerArgs({
    model: worker.model,
    readOnly: worker.readOnly,
    shell: worker.shell,
    extension: worker.extension,
    mcpGrant: run.mcpGrant,
    sessionDir: worker.sessionDir,
    sessionId: worker.id,
    thinking: run.thinking,
    prompt: run.prompt
  })
  return runWorkerProcess({
    bin: piBin(),
    args,
    cwd: worker.cwd,
    lease: { dir: dirname(worker.sessionDir), id: worker.id },
    expectedModel: worker.model,
    expectedThinking: run.thinking,
    ...(timeoutMs !== undefined && { timeoutMs }),
    signal: options.signal,
    onActivity
  })
}

async function execWorker(
  options: Pick<RunnerOptions, 'signal' | 'log' | 'timeoutMs' | 'remote' | 'runtime' | 'sdkModel'>,
  worker: WorkerRecord,
  run: WorkerKickoff
) {
  const log = options.log
  log?.update(worker.id, worker.model, { status: 'running', activity: { tool: null, preview: '' } })
  const activity =
    log && ((value: WorkerActivity) => log.update(worker.id, worker.model, { status: 'running', activity: value }))
  const execution = options.remote
    ? runRemoteWorker(options.remote, {
        id: worker.id,
        model: worker.model,
        thinking: run.thinking,
        prompt: run.prompt,
        sessionDir: worker.sessionDir,
        signal: options.signal,
        onActivity: activity
      })
    : launchLocalWorker(options, worker, run, activity)
  const exec = await execution.finally(async () => {
    if (run.mcpGrant) await rm(run.mcpGrant, { force: true })
  })
  const diagnosticPath = run.report.replace(/\.txt$/, '.stderr.txt')
  await Promise.all([
    writeFile(run.report, exec.report, { mode: 0o600 }),
    writeFile(diagnosticPath, exec.diagnostics, { mode: 0o600 })
  ])
  const reported = { usage: exec.usage, report: run.report, summary: exec.report }
  log?.stage(
    worker.id,
    worker.model,
    exec.status === 'failed'
      ? { ...reported, status: 'failed', reason: exec.reason }
      : { ...reported, status: exec.status }
  )
  if (exec.status !== 'success')
    fail(`Worker ${worker.id} failed (${exec.reason}); inspect ${run.report} and ${diagnosticPath}`)
  return {
    report: run.report,
    transcript: await singleTranscript(worker.sessionDir),
    sessionDir: worker.sessionDir,
    summary: exec.report.slice(-REPORT_SUMMARY_LIMIT),
    ...('evidence' in exec && { remote: exec.evidence })
  }
}

async function launchWorker(
  ctx: ExtensionContext,
  request: WorkerRequest,
  options: RunnerOptions,
  id: string,
  tree: WorkerCheckout
) {
  const sessionDir = join(options.dir, id)
  await mkdir(sessionDir, { mode: 0o700 })
  const worker: WorkerRecord = {
    id,
    sessionDir,
    cwd: tree.path,
    model: request.model,
    role: request.role,
    base: tree.base,
    ...(tree.detached && { branch: null, detached: true }),
    readOnly: request.readOnly,
    shell: request.shell,
    thinking: supportedThinking(
      options.sdkModel ?? scopedModelLookup(ctx),
      request.model,
      request.thinking ?? effort(request.modelRole, options.budget, request.model)
    ),
    extension: options.extensions.get(request.model),
    ...(request.mcp && { mcpServers: Object.keys(request.mcp) }),
    ...(options.runtime && { runtime: options.runtime }),
    ...(options.remote && {
      remote: { target: options.remote.target.name, repo: options.remote.target.repo, sha: options.remote.sha }
    })
  }
  await atomicWrite(join(sessionDir, 'worker.json'), JSON.stringify(worker, null, 2))
  return execWorker(options, worker, {
    thinking: worker.thinking,
    prompt: await workerPrompt(
      { role: request.role, task: request.task, contract: workerRoles.get(request.role)?.contract },
      options
    ),
    report: join(options.dir, `${id}.txt`),
    mcpGrant: request.mcp && (await writeMcpGrant(sessionDir, request.mcp))
  })
}

const resumeAllowed = new Set<string>(['mode', 'tasks', 'thinking', 'resume', 'model', 'background'])
const launchOptions = [
  'readOnly',
  'mcpServers',
  ...Object.keys(parameters.properties).filter(
    (key) => !resumeAllowed.has(key) && key !== 'readOnly' && key !== 'mcpServers'
  )
]
function assertResumable(p: DelegateParams) {
  if (p.mode !== 'single' || p.tasks.length !== 1 || p.model)
    fail('Resume takes mode single, one follow-up task, and no model')
  if (p.background) fail('Resume runs in the foreground; omit background')
  if (Object.entries(p).some(([key, value]) => value !== undefined && !resumeAllowed.has(key)))
    fail(`Resume continues the worker as it was; omit ${launchOptions.join(', ')}`)
}

async function loadResumableWorker(
  ctx: ExtensionContext,
  workers: { active: BusyPaths; background: BackgroundWorkers },
  p: DelegateParams & { resume: string },
  signal: AbortSignal | undefined
) {
  assertResumable(p)
  const workersDir = join(artifacts(ctx), 'workers')
  const sessionDir = resolve(p.resume)
  if (!sessionDir.startsWith(workersDir + sep)) fail(`Resume a worker session under ${workersDir}`)
  const worker: unknown = parseJson(await readFile(join(sessionDir, 'worker.json'), 'utf8'), 'worker record')
  if (!isWorkerRecord(worker) || worker.sessionDir !== sessionDir) fail('Invalid worker record')
  if (worker.remote) fail(`Worker ${worker.id} ran remotely and cannot be resumed; start a new remote worker`)
  const sessions = (await readdir(sessionDir, { recursive: true })).filter((f) => f.endsWith('.jsonl'))
  if (!sessions.length) fail(`Worker ${worker.id} has no session to resume; start a new worker`)
  if (worker.runtime === 'sdk' && sessions.length !== 1)
    fail(`SDK worker ${worker.id} has ${sessions.length} transcripts in ${sessionDir}; start a new worker`)
  if (workers.background.state(worker.id) || workers.active.has(worker.sessionDir))
    fail(`Worker ${worker.id} is still running; resume it after it exits`)
  await workers.background.writerSettled(worker.id, sessionDir, signal)
  const [only] = sessions
  return { worker, sessionDir, resumeFile: sessions.length === 1 && only ? join(sessionDir, only) : undefined }
}

async function resumeWorker(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  workers: { active: BusyPaths; background: BackgroundWorkers },
  p: DelegateParams & { resume: string },
  options: Pick<RunnerOptions, 'signal' | 'log'>
) {
  const { worker, sessionDir, resumeFile } = await loadResumableWorker(ctx, workers, p, options.signal)
  const mcp = worker.mcpServers?.length
    ? await authorizeProjectMcp(pi, ctx, worker.mcpServers, options.signal)
    : undefined
  const report = join(sessionDir, `resume-${randomUUID().slice(0, ID_SUFFIX_LENGTH)}.txt`)
  const batchDir = dirname(sessionDir)
  const resumed = {
    id: worker.id,
    model: worker.model,
    role: worker.role,
    base: worker.base ?? null,
    cwd: worker.cwd,
    branch: worker.branch ?? null,
    sessionDir
  }
  pi.appendEntry(workerBatchEntry, { dir: batchDir, workers: [{ ...resumed, status: 'resumed' }] })
  const sdkModel = scopedModelLookup(ctx)
  const lockCwd = !worker.readOnly || Boolean(worker.detached)
  const outcome = await trackedRun(workers.background, batchDir, worker, { ...options, fields: { report } }, (stop) =>
    holdWorkerPaths(workers.active, sessionDir, worker.cwd, lockCwd, async () =>
      execWorker({ ...options, signal: stop, sdkModel }, worker, {
        thinking: supportedThinking(sdkModel, worker.model, p.thinking ?? worker.thinking),
        prompt: p.tasks.join('\n'),
        report,
        ...(resumeFile && { resumeFile }),
        mcpGrant: mcp && (await writeMcpGrant(sessionDir, mcp))
      })
    )
  )
  if (outcome.status === 'rejected') {
    pi.appendEntry(workerBatchEntry, {
      dir: batchDir,
      workers: [{ ...resumed, status: 'failed', error: outcome.reason }]
    })
    return { error: outcome.reason }
  }
  const value = { id: worker.id, model: worker.model, path: worker.cwd, base: worker.base ?? null, ...outcome.value }
  pi.appendEntry(workerBatchEntry, {
    dir: batchDir,
    workers: [{ ...resumed, status: 'done', report: outcome.value.report, transcript: outcome.value.transcript }]
  })
  return { outputs: [{ status: 'fulfilled', value }], dir: batchDir }
}

const workerId = (index: number) => `worker-${index + 1}-${randomUUID().slice(0, ID_SUFFIX_LENGTH)}`

function createRunner(pi: ExtensionAPI, ctx: ExtensionContext, active: BusyPaths, options: RunnerOptions) {
  return async (request: WorkerRequest) => {
    if (options.signal?.aborted) fail('Cancelled')
    const id = request.id ?? workerId(request.index)
    const detached = !options.remote && (!request.readOnly || options.detachReadOnly)
    if (detached && options.base?.ok === false) throw options.base.failure
    const base = options.base?.ok ? options.base.commit : undefined
    const checkout = detached
      ? await createWorktree(gitIn(pi, ctx.cwd, options.signal), ctx, id, base)
      : { path: options.remote ? join(options.dir, id) : ctx.cwd, base: options.remote?.sha ?? null }
    return holdWorkerPaths(active, join(options.dir, id), checkout.path, detached, async () => ({
      id,
      model: request.model,
      ...checkout,
      ...(await launchWorker(ctx, request, options, id, { ...checkout, detached }))
    }))
  }
}

type RunWorker = ReturnType<typeof createRunner>

async function trackedRun<T>(
  background: BackgroundWorkers,
  dir: string,
  worker: { id: string; model: string },
  { log, signal, fields }: Pick<RunnerOptions, 'log' | 'signal'> & { fields?: object },
  work: (stop: AbortSignal) => Promise<T>
) {
  const { id } = worker
  log?.plan([worker])
  const [outcome] = await background.foreground(dir, [id], 1, (_id, stop) => work(stop), {
    signal,
    ...(fields && { fields }),
    onSettled: log?.finish
  })
  return outcome ?? { status: 'rejected' as const, reason: `Worker ${id} did not run` }
}

function assertReachable(available: ReadonlySet<string>, models: string[]) {
  const unreachable = [...new Set(models)].filter((model) => !available.has(model))
  if (unreachable.length)
    fail(
      `Workers load no extension except the one that provides their model. Unavailable in the current worker scope: ${unreachable.join(', ')}. Choose an available model in /setup-pstack.`
    )
}

function assertBatchOptions(ctx: ExtensionContext, p: DelegateParams) {
  if (!ctx.model) fail('Select a parent model first')
  if (p.background && p.mode !== 'single' && p.mode !== 'swarm') fail('Background workers take mode single or swarm')
  if (p.remote !== undefined && p.mcpServers) fail('Remote delegates cannot receive project MCP grants')
  if (p.runtime === 'sdk' && p.remote !== undefined) fail('Remote workers use the remote runner; omit runtime sdk')
  if (p.runtime === 'sdk' && p.mcpServers) fail('Project MCP grants require subprocess workers; omit runtime sdk')
  return ctx.model
}

async function prepareBatch(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  p: DelegateParams,
  signal: AbortSignal | undefined,
  log: WorkerLog | undefined
) {
  const parentModel = assertBatchOptions(ctx, p)
  const remote =
    p.remote === undefined
      ? undefined
      : await authorizeRemote(gitIn(pi, ctx.cwd, signal), {
          remote: p.remote,
          mode: p.mode,
          readOnly: p.readOnly,
          base: p.base
        })
  const extensions = remote ? new Map<string, string>() : await workerExtensions(pi, ctx, signal)
  const listed = availableWorkerModels(ctx, extensions)
  const config = await readConfig(listed)
  const parent = { model: modelName(parentModel), thinking: pi.getThinkingLevel() }
  const resolved = resolveWorkers(p, config, parent, new Set(listed))
  if (remote && resolved.shell) fail('Remote read-only workers cannot use bash. Run the CI watcher locally.')
  if (p.mcpServers && resolved.readOnly) fail('Project MCP servers need write workers; set readOnly false')
  const ref = remote ? undefined : (p.base ?? (resolved.readOnly ? undefined : 'HEAD'))
  const base =
    ref === undefined
      ? undefined
      : await resolveWorktreeCommit(gitIn(pi, ctx.cwd, signal), ref).then(
          (commit): CheckoutBase => ({ ok: true, commit }),
          (failure: unknown): CheckoutBase => ({ ok: false, failure })
        )
  signal?.throwIfAborted()
  const mcp = p.mcpServers && (await authorizeProjectMcp(pi, ctx, p.mcpServers, signal))
  const dir = join(artifacts(ctx), 'workers', randomUUID())
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const options: RunnerOptions = {
    dir,
    signal,
    diff: remote ? undefined : await saveParentDiff(pi, ctx.cwd, dir, signal),
    budget: config.budget,
    extensions,
    base,
    remote,
    runtime: p.runtime,
    sdkModel: scopedModelLookup(ctx),
    detachReadOnly: p.base !== undefined,
    workerRubric: p.mode === 'arena' ? undefined : p.rubric,
    log
  }
  const { role, modelRole, readOnly, shell } = resolved
  const requests = resolved.workers.map(({ task, model, thinking }, index) => {
    const id = workerId(index)
    return { task, index, model, readOnly, shell, role, modelRole, thinking, id, mcp }
  })
  log?.plan(requests.map(({ id, model }) => ({ id, model })))
  return { dir, options, requests, judge: resolved.judge }
}

interface WorkerHandle {
  id: string
  model: string
  role: string
  base: string | null
  sessionDir: string
}

type WorkerOutput = Awaited<ReturnType<ReturnType<typeof createRunner>>>

function settledWorkerEntries(
  handles: readonly WorkerHandle[],
  outcomes: readonly PoolResult<WorkerOutput>[],
  wasStopped?: (id: string) => boolean
) {
  return handles.map((handle, i) => {
    const outcome = outcomes[i]
    if (outcome?.status === 'fulfilled') {
      const value = outcome.value
      return {
        ...handle,
        cwd: value.path,
        branch: null,
        status: 'done',
        report: value.report,
        transcript: value.transcript
      }
    }
    const status = wasStopped?.(handle.id) ? 'stopped' : 'failed'
    const error = outcome?.status === 'rejected' ? outcome.reason : 'Worker did not settle'
    return { ...handle, status, error }
  })
}

async function delegateBackground(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  workers: { active: BusyPaths; background: BackgroundWorkers },
  batchInfo: { dir: string; options: RunnerOptions; requests: WorkerRequest[]; handles: WorkerHandle[] },
  concurrency: number
) {
  const { dir, options, requests, handles } = batchInfo
  const jobs = requests.map((request) => ({
    id: request.id ?? workerId(request.index),
    run: (stop: AbortSignal) =>
      createRunner(pi, ctx, workers.active, { ...options, signal: stop, timeoutMs: 'none' })(request)
  }))
  const batch = await workers.background.start(dir, jobs, concurrency, () =>
    pi.appendEntry(workerBatchEntry, { dir, workers: handles.map((handle) => ({ ...handle, status: 'queued' })) })
  )
  void batch.done.then((outcomes) => {
    if (!activeWorkerBatches(ctx).has(dir)) return
    const settled = settledWorkerEntries(handles, outcomes, batch.aborted)
    pi.appendEntry(workerBatchEntry, { dir, workers: settled })
    if ((ctx.mode !== 'tui' && ctx.mode !== 'rpc') || !batch.canNotify()) return
    const rows = settled.map(({ id, status }) => `${id}: ${status}`)
    pi.sendMessage(
      {
        customType: 'pstack.workers-settled',
        content: `Background worker batch settled. Inspect pstack_workers and actual evidence before proceeding.\n${rows.join('\n')}`,
        display: true
      },
      { triggerTurn: true, deliverAs: 'followUp' }
    )
  })
  return { background: handles, dir, next: 'Check them with pstack_workers action list.' }
}

async function delegate(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  workers: { active: BusyPaths; background: BackgroundWorkers },
  p: DelegateParams,
  signal: AbortSignal | undefined,
  log: WorkerLog | undefined
) {
  const { dir, options, requests, judge } = await prepareBatch(pi, ctx, p, signal, log)
  const base = options.remote?.sha ?? (options.base?.ok ? options.base.commit : null)
  const handles: WorkerHandle[] = requests.map(({ id, model, role }) => ({
    id,
    model,
    role,
    base,
    sessionDir: join(dir, id)
  }))
  const concurrency = p.concurrency ?? DEFAULT_CONCURRENCY
  if (p.background) return delegateBackground(pi, ctx, workers, { dir, options, requests, handles }, concurrency)
  pi.appendEntry(workerBatchEntry, { dir, workers: handles.map((handle) => ({ ...handle, status: 'queued' })) })
  const runner = (stop: AbortSignal) => createRunner(pi, ctx, workers.active, { ...options, signal: stop })
  const run: RunWorker = async (request) => {
    const id = request.id ?? workerId(request.index)
    const handle: WorkerHandle = { id, model: request.model, role: request.role, base, sessionDir: join(dir, id) }
    pi.appendEntry(workerBatchEntry, { dir, workers: [{ ...handle, status: 'queued' }] })
    const outcome = await trackedRun(workers.background, dir, { id, model: request.model }, options, (stop) =>
      runner(stop)({ ...request, id })
    )
    pi.appendEntry(workerBatchEntry, { dir, workers: settledWorkerEntries([handle], [outcome]) })
    if (outcome.status === 'rejected') fail(outcome.reason)
    return outcome.value
  }
  const byId = new Map(requests.map((request) => [request.id, request]))
  const outputs = await workers.background.foreground(
    dir,
    [...byId.keys()],
    concurrency,
    (id, stop) => runner(stop)(byId.get(id) ?? fail(`Unknown worker ${id}`)),
    { signal: options.signal, onSettled: log?.finish }
  )
  pi.appendEntry(workerBatchEntry, { dir, workers: settledWorkerEntries(handles, outputs) })
  const judgment =
    p.mode === 'arena' ? await arenaJudgment(dir, outputs, p.rubric, judge, workerId(outputs.length), run) : undefined
  return {
    outputs,
    judgment,
    dir,
    warning: options.remote
      ? 'Remote workers: inspect remote.verified and remote.limitation. The checkout receipt does not prove machine isolation.'
      : 'Local workers only. Review actual artifacts and rerun acceptance checks; report text is not proof.'
  }
}

export function registerDelegation(pi: ExtensionAPI, active: BusyPaths, background: BackgroundWorkers) {
  pi.registerTool<typeof parameters, WorkerDetails>({
    name: 'pstack_delegate',
    label: 'Pstack Pi workers',
    description:
      'Run independent Pi workers: single, swarm, arena or interrogate. Foreground workers stream progress. Read-only by default; write workers use detached worktrees. Child sessions and reports are retained. A named remote target can run read-only single or swarm delegates.',
    parameters,
    async execute(_id, p, signal, onUpdate, ctx) {
      if (isBennyRun()) fail('Benny must do this work in the coordinator because delegate isolation is not established')
      const log = p.background ? undefined : new WorkerLog(onUpdate)
      const stopOnCtrlC = p.background || !ctx.hasUI || ctx.mode !== 'tui' ? undefined : interruptKey(ctx)
      try {
        const { resume } = p
        const output =
          resume === undefined
            ? await delegate(pi, ctx, { active, background }, p, signal, log)
            : await resumeWorker(pi, ctx, { active, background }, { ...p, resume }, { signal, log })
        if ('error' in output && output.error !== undefined)
          return { ...result(output.error), details: log?.details() ?? { workers: [] }, isError: true }
        return {
          ...result(output),
          details: {
            ...(log?.details() ?? { workers: [] }),
            ...('judgment' in output && output.judgment ? { judgment: output.judgment.status } : {})
          },
          isError:
            p.mode === 'single' && 'outputs' in output && output.outputs.some((entry) => entry.status === 'rejected')
        }
      } finally {
        stopOnCtrlC?.()
      }
    },
    renderCall: renderWorkerCall,
    renderResult(result, options, theme: RenderTheme, context) {
      const [first] = result.content
      const fallback = first?.type === 'text' ? first.text : ''
      return renderWorkerResult(
        result.details?.workers ?? [],
        fallback,
        options.expanded,
        theme,
        context.keyHint('app.tools.expand', 'to expand'),
        result.details?.judgment
      )
    }
  })
}

function interruptKey(ctx: ExtensionContext) {
  return ctx.ui.onTerminalInput((data) => {
    if (isKeyRelease(data) || !matchesKey(data, 'ctrl+c')) return undefined
    ctx.abort()
    return { consume: true }
  })
}
