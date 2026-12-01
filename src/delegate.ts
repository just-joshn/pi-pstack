import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'

import { getSupportedThinkingLevels, type ModelThinkingLevel } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { isKeyRelease, matchesKey } from '@earendil-works/pi-tui'

import { activeWorkerBatches, type BackgroundWorkers, workerBatchEntry } from './background.ts'
import { gitIn } from './git.ts'
import { authorizeProjectMcp, writeMcpGrant } from './jobs/mcp-authorize.ts'
import { type AuthorizedRemote, authorizeRemote, runRemoteWorker } from './jobs/remote-transport.ts'
import { type DelegateParams, parameters, type Thinking, thinkingLevels } from './lib/delegate-parameters.ts'
import { srcDir } from './lib/resources.ts'
import { isBennyRun } from './lib/jobs.ts'
import { isServerName, type McpGrant, mcpExtensions, mcpGrantArgs, mcpTools } from './lib/mcp-access.ts'
import {
  aliases,
  type Budget,
  crossJudge,
  effort,
  isRole,
  judgeRole,
  modelFor,
  type Role,
  type RoleConfig,
  selectPanel
} from './lib/models.ts'
import type { PoolResult } from './lib/pool.ts'
import { blindTranscript, readPaths } from './lib/transcript.ts'
import { errorMessage, isRecord, parseJson } from './lib/validation.ts'
import {
  availableWorkerModels,
  modelName,
  modelsInScope,
  readConfig,
  workerExtensions,
  workerIsolation
} from './models.ts'
import { type ParentDiff, saveParentDiff } from './parent-diff.ts'
import { artifacts, atomicWrite, fail, piBin, result } from './support.ts'
import { runWorkerProcess, type WorkerActivity } from './worker-process.ts'
import { renderWorkerCall, renderWorkerResult, WorkerLog, type RenderTheme, type WorkerDetails } from './worker-view.ts'
import { type BusyPaths, createWorktree, resolveWorktreeCommit } from './worktrees.ts'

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

const readTools = 'read,grep,find,ls'
/** Untracked paths listed inline in the kickoff, and the tail kept of each worker report. */
const OMITTED_PATHS_SHOWN = 50
const REPORT_SUMMARY_LIMIT = 6_000
const WORKER_TIMEOUT_MS = 1_800_000
const DEFAULT_CONCURRENCY = 3
const ID_SUFFIX_LENGTH = 8
export function workerArgs(options: {
  model: string
  thinking: Thinking
  readOnly: boolean
  shell?: boolean | undefined
  extension?: string | undefined
  mcpGrant?: string | undefined
  sessionDir: string
  sessionId: string
  prompt: string
}) {
  const benny = isBennyRun()
  const mcp = !options.readOnly && !benny
  return [
    '--mode',
    'json',
    ...(mcp
      ? [
          ...workerIsolation.filter((f) => f !== '--no-mcp'),
          ...mcpExtensions.flatMap((extension) => ['-e', extension]),
          ...(options.mcpGrant ? mcpGrantArgs(options.mcpGrant) : [])
        ]
      : workerIsolation),
    ...(options.extension && !benny ? ['-e', options.extension] : []),
    '--tools',
    options.readOnly
      ? `${readTools}${options.shell ? ',bash' : ''}`
      : [readTools, 'bash,edit,write', ...(mcp ? mcpTools : [])].join(','),
    '--session-dir',
    options.sessionDir,
    '--session-id',
    options.sessionId,
    '--model',
    options.model,
    '--thinking',
    options.thinking,
    '--',
    options.prompt
  ]
}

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
  timeoutMs?: number | 'none'
  diff: ParentDiff | undefined
  signal: AbortSignal | undefined
  log: WorkerLog | undefined
}

function diffNotes(diff: ParentDiff | undefined) {
  if (!diff) return ['Parent diff artifact unavailable; uncommitted parent changes are not described anywhere.']
  const more = diff.omitted.length > OMITTED_PATHS_SHOWN ? ` and ${diff.omitted.length - OMITTED_PATHS_SHOWN} more` : ''
  return [
    `Parent diff artifact (changes since ${diff.base}, including commits, tracked changes and untracked files): ${diff.path}. Write worktrees start at the selected committed base and do not include uncommitted changes.`,
    diff.omitted.length &&
      `Untracked files omitted from the artifact (too large, too many or unreadable): ${diff.omitted.slice(0, OMITTED_PATHS_SHOWN).join(', ')}${more}.`
  ]
}

async function workerPrompt(request: WorkerRequest, options: RunnerOptions) {
  const kickoffPath = join(srcDir, 'skills', 'poteto-mode', 'worker.md')
  const contract = workerRoles.get(request.role)?.contract
  return [
    options.remote
      ? 'Read the worker.md text below before anything else.'
      : `Read ${kickoffPath} before anything else.`,
    await readFile(kickoffPath, 'utf8'),
    contract
      ? (await readFile(join(srcDir, 'agents', contract), 'utf8')).replace(/^---\n[\s\S]*?\n---\n/, '')
      : 'Independent scoped worker.',
    request.role === 'poteto-agent' && (await readFile(join(srcDir, 'skills', 'poteto-mode', 'SKILL.md'), 'utf8')),
    options.remote &&
      `Remote worker: your checkout is ${options.remote.target.repo} at ${options.remote.sha}, read-only. Parent filesystem paths are not accessible here.`,
    `Assigned task: ${request.task}`,
    options.workerRubric && `Finish predicate / rubric: ${options.workerRubric}`,
    ...diffNotes(options.diff)
  ]
    .filter(Boolean)
    .join('\n')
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
  remote?: { target: string; repo: string; sha: string }
}
const isThinking = (value: unknown): value is Thinking => thinkingLevels.some((level) => level === value)
const isWorkerRecord = (value: unknown): value is WorkerRecord =>
  isRecord(value) &&
  ['id', 'sessionDir', 'cwd', 'model'].every((key) => typeof value[key] === 'string') &&
  typeof value.readOnly === 'boolean' &&
  (value.base === undefined || value.base === null || typeof value.base === 'string') &&
  (value.detached === undefined || typeof value.detached === 'boolean') &&
  (value.mcpServers === undefined || (Array.isArray(value.mcpServers) && value.mcpServers.every(isServerName))) &&
  isThinking(value.thinking)

function supportedThinking(ctx: ExtensionContext, model: string, requested: Thinking): Thinking {
  const resolved = modelsInScope(ctx).find((candidate) => modelName(candidate) === model)
  if (!resolved) fail(`Worker model ${model} is no longer available`)
  const allowed = getSupportedThinkingLevels(resolved)
  const level = thinkingLevels.findLast(
    (candidate, i) => i <= thinkingLevels.indexOf(requested) && allowed.includes(candidate)
  )
  return level ?? fail(`Worker model ${model} has no supported thinking level at or below ${requested}`)
}

type WorkerKickoff = { thinking: Thinking; prompt: string; report: string; mcpGrant?: string | undefined }

function launchLocalWorker(
  options: Pick<RunnerOptions, 'signal' | 'timeoutMs'>,
  worker: WorkerRecord,
  run: WorkerKickoff,
  onActivity: ((activity: WorkerActivity) => void) | undefined
) {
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
    bin: piBin,
    args,
    cwd: worker.cwd,
    lease: { dir: dirname(worker.sessionDir), id: worker.id },
    expectedModel: worker.model,
    ...(options.timeoutMs !== 'none' && { timeoutMs: options.timeoutMs ?? WORKER_TIMEOUT_MS }),
    signal: options.signal,
    onActivity
  })
}

async function execWorker(
  options: Pick<RunnerOptions, 'signal' | 'log' | 'timeoutMs' | 'remote'>,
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
      ctx,
      request.model,
      request.thinking ?? effort(request.modelRole, options.budget, request.model)
    ),
    extension: options.extensions.get(request.model),
    ...(request.mcp && { mcpServers: Object.keys(request.mcp) }),
    ...(options.remote && {
      remote: { target: options.remote.target.name, repo: options.remote.target.repo, sha: options.remote.sha }
    })
  }
  await atomicWrite(join(sessionDir, 'worker.json'), JSON.stringify(worker, null, 2))
  return execWorker(options, worker, {
    thinking: worker.thinking,
    prompt: await workerPrompt(request, options),
    report: join(options.dir, `${id}.txt`),
    mcpGrant: request.mcp && (await writeMcpGrant(sessionDir, request.mcp))
  })
}

const launchOptions = [
  'readOnly',
  'mcpServers',
  'role',
  'modelRole',
  'models',
  'base',
  'remote',
  'rubric',
  'concurrency'
] as const
function assertResumable(p: DelegateParams) {
  if (p.mode !== 'single' || p.tasks.length !== 1 || p.model)
    fail('Resume takes mode single, one follow-up task, and no model')
  if (p.background) fail('Resume runs in the foreground; omit background')
  if (launchOptions.some((option) => p[option] !== undefined))
    fail(`Resume continues the worker as it was; omit ${launchOptions.join(', ')}`)
}

async function resumeWorker(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  workers: { active: BusyPaths; background: BackgroundWorkers },
  p: DelegateParams & { resume: string },
  options: Pick<RunnerOptions, 'signal' | 'log'>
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
  if (workers.background.state(worker.id) || workers.active.has(worker.sessionDir))
    fail(`Worker ${worker.id} is still running; resume it after it exits`)
  await workers.background.writerSettled(worker.id, sessionDir, options.signal)
  // The earlier approval covered the earlier process; resuming asks again about the entries as they are now.
  const mcp = worker.mcpServers?.length
    ? await authorizeProjectMcp(pi, ctx, worker.mcpServers, options.signal)
    : undefined
  const report = join(sessionDir, `resume-${randomUUID().slice(0, ID_SUFFIX_LENGTH)}.txt`)
  const run = (stop: AbortSignal) =>
    workers.active.hold(sessionDir, async () =>
      execWorker({ ...options, signal: stop }, worker, {
        thinking: supportedThinking(ctx, worker.model, p.thinking ?? worker.thinking),
        prompt: p.tasks.join('\n'),
        report,
        mcpGrant: mcp && (await writeMcpGrant(sessionDir, mcp))
      })
    )
  const outcome = await trackedRun(
    workers.background,
    dirname(sessionDir),
    worker,
    { ...options, fields: { report } },
    (stop) => (worker.readOnly && !worker.detached ? run(stop) : workers.active.hold(worker.cwd, () => run(stop)))
  )
  if (outcome.status === 'rejected') return { error: outcome.reason }
  const value = { id: worker.id, model: worker.model, path: worker.cwd, base: worker.base ?? null, ...outcome.value }
  return { outputs: [{ status: 'fulfilled', value }], dir: dirname(sessionDir) }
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
    const work = async () => ({
      id,
      model: request.model,
      ...checkout,
      ...(await active.hold(join(options.dir, id), () =>
        launchWorker(ctx, request, options, id, { ...checkout, detached })
      ))
    })
    return detached ? active.hold(checkout.path, work) : work()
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
type WorkerReport = Awaited<ReturnType<RunWorker>>
async function blindCandidates(dir: string, outputs: PoolResult<WorkerReport>[]) {
  const blindDir = join(dir, 'blinded')
  await mkdir(blindDir, { mode: 0o700 })
  return Promise.all(
    outputs.map(async (entry, i) => {
      if (entry.status !== 'fulfilled' || !entry.value.transcript) return null
      const { model, transcript, path: worktree } = entry.value
      const projection = blindTranscript(await readFile(transcript, 'utf8'), model)
      if (!projection.trim()) return null
      const path = join(blindDir, `candidate-${i + 1}.jsonl`)
      await writeFile(path, projection, { mode: 0o600 })
      return { path, label: `Candidate ${i + 1}: ${worktree}` }
    })
  )
}

async function judgeArena(
  dir: string,
  outputs: PoolResult<WorkerReport>[],
  rubric: string | undefined,
  judge: string,
  run: RunWorker
) {
  const projected = await blindCandidates(dir, outputs)
  const dropouts = projected.flatMap((entry, i) => (entry ? [] : [`candidate-${i + 1}`]))
  const candidates = projected.filter((entry) => entry !== null)
  if (!candidates.length) return { status: 'INCONCLUSIVE: every candidate dropped out', dropouts }
  const files = candidates.map((c) => c.path)
  const worktrees = candidates.map((c) => c.label).join('; ')
  const id = workerId(outputs.length)
  const assessment = await run({
    task: `Judge these ${files.length} anonymous candidate message transcripts: ${files.join(', ')}. Read every file in full, including tool results; rubric: ${rubric}. Score each candidate on each rubric criterion from actual evidence, recommend a base, and note missing artifacts or unverifiable claims. For write candidates, inspect candidate worktrees if necessary: ${worktrees}. Do not infer provider identity.`,
    model: judge,
    index: outputs.length,
    id,
    readOnly: true,
    role: 'general-purpose',
    modelRole: judgeRole
  })
  const reads = new Set(assessment.transcript ? readPaths(await readFile(assessment.transcript, 'utf8')) : [])
  const readAudit = files.map((path) => ({ path, read: reads.has(path) }))
  return {
    ...assessment,
    readAudit,
    dropouts,
    status: readAudit.every((entry) => entry.read)
      ? 'reviewed'
      : 'INCONCLUSIVE: judge did not read every projected transcript'
  }
}

const arenaJudgment = (
  dir: string,
  outputs: PoolResult<WorkerReport>[],
  rubric: string | undefined,
  judge: string | undefined,
  run: RunWorker
) =>
  judge
    ? judgeArena(dir, outputs, rubric, judge, run).catch((error: unknown) => ({
        status: 'INCONCLUSIVE: could not complete arena judgment',
        model: judge,
        error: errorMessage(error)
      }))
    : { status: "skipped: no available judge from a vendor other than the parent's" }

function assertReachable(available: ReadonlySet<string>, models: string[]) {
  const unreachable = [...new Set(models)].filter((model) => !available.has(model))
  if (unreachable.length)
    fail(
      `Workers load no extension except the one that provides their model. Unavailable in the current worker scope: ${unreachable.join(', ')}. Choose an available model in /setup-pstack.`
    )
}

async function prepareBatch(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  p: DelegateParams,
  signal: AbortSignal | undefined,
  log: WorkerLog | undefined
) {
  if (!ctx.model) fail('Select a parent model first')
  if (p.background && p.mode !== 'single' && p.mode !== 'swarm') fail('Background workers take mode single or swarm')
  if (p.remote !== undefined && p.mcpServers) fail('Remote delegates cannot receive project MCP grants')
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
  const parent = { model: modelName(ctx.model), thinking: pi.getThinkingLevel() }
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
  const handles = requests.map(({ id, model, role }) => ({ id, model, role, base, sessionDir: join(dir, id) }))
  if (p.background) {
    const jobs = requests.map((request) => ({
      id: request.id,
      run: (stop: AbortSignal) =>
        createRunner(pi, ctx, workers.active, {
          ...options,
          signal: stop,
          timeoutMs: 'none'
        })(request)
    }))
    const batch = await workers.background.start(dir, jobs, p.concurrency ?? DEFAULT_CONCURRENCY)
    pi.appendEntry(workerBatchEntry, { dir, workers: handles })
    if (ctx.mode === 'tui' || ctx.mode === 'rpc') {
      void batch.done.then((outcomes) => {
        if (!batch.canNotify() || !activeWorkerBatches(ctx).has(dir)) return
        const rows = batch.ids.map((id, i) => `${id}: ${outcomes[i]?.status === 'fulfilled' ? 'done' : 'failed'}`)
        pi.sendMessage(
          {
            customType: 'pstack.workers-settled',
            content: `Background worker batch settled. Inspect pstack_workers and actual evidence before proceeding.\n${rows.join('\n')}`,
            display: true
          },
          { triggerTurn: true, deliverAs: 'followUp' }
        )
      })
    }
    return { background: handles, dir, next: 'Check them with pstack_workers action list.' }
  }
  pi.appendEntry(workerBatchEntry, { dir, workers: handles })
  const runner = (stop: AbortSignal) => createRunner(pi, ctx, workers.active, { ...options, signal: stop })
  const run: RunWorker = async (request) => {
    const outcome = await trackedRun(
      workers.background,
      dir,
      { id: request.id ?? '', model: request.model },
      options,
      (stop) => runner(stop)(request)
    )
    if (outcome.status === 'rejected') fail(outcome.reason)
    return outcome.value
  }
  const byId = new Map(requests.map((request) => [request.id, request]))
  const outputs = await workers.background.foreground(
    dir,
    [...byId.keys()],
    p.concurrency ?? DEFAULT_CONCURRENCY,
    (id, stop) => runner(stop)(byId.get(id) ?? fail(`Unknown worker ${id}`)),
    { signal: options.signal, onSettled: log?.finish }
  )
  const judgment = p.mode === 'arena' ? await arenaJudgment(dir, outputs, p.rubric, judge, run) : undefined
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
    renderCall(args, theme: RenderTheme) {
      return renderWorkerCall(args, theme)
    },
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
