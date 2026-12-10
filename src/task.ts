import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { StringEnum } from '@earendil-works/pi-ai'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'
import { AGENT_KINDS, type AgentKind, isAgentKind, loadBundledAgent } from './agents.ts'
import { isThinkingLevel, type ModelSelection, resolveModel, sessionModels } from './models.ts'
import { boundedText, OUTPUT_LIMIT_NOTE } from './output.ts'
import { getAdapterDocPath, getPackageRoot, getPotetoSkillPath, getWorkerPath, resolveAttachmentPath } from './paths.ts'
import { type ChildRunResult, type ChildSpec, runPiChild } from './task-runner.ts'
import {
  createTaskWorktree,
  finalizeWorktree,
  parseWorktreeHandle,
  type WorktreeHandle,
  type WorktreeOutcome
} from './worktree.ts'

export type TaskStatus = 'running' | 'completed' | 'failed' | 'aborted'

/** What a finished task leaves on the session branch, so `resume` survives reload, resume, and /tree. */
export interface TaskRecord {
  readonly id: string
  readonly agent: AgentKind
  readonly status: TaskStatus
  readonly sessionDir: string
  readonly sessionFile?: string
  readonly cwd: string
  /** Kept so that `resume` runs with the same isolation and read-only mode by default. */
  readonly isolated: boolean
  readonly readOnly: boolean
  readonly worktree?: WorktreeHandle
}

/** The parts of the caller's context a task needs, read before the first await so a replaced session is never touched. */
interface CallerSnapshot {
  readonly cwd: string
  readonly sessionFile: string | undefined
  readonly trusted: boolean
  readonly mode: ExtensionContext['mode']
  readonly selection: ModelSelection
}

/** Runtime-only handle. `record` and `message` are replaced once, when the child settles. */
interface LiveTask {
  record: TaskRecord
  message?: string
  readonly controller: AbortController
  readonly done: Promise<TaskRecord>
}

const TASK_ENTRY = 'pstack:task'
const TASK_MESSAGE = 'pstack:task-done'
// Claude Code sets no subagent deadline; this one only bounds a hung child, so it is long enough for overnight work.
const DEFAULT_TIMEOUT_SECONDS = 14_400
const MAX_TIMEOUT_SECONDS = 86_400
/** Finished results kept in memory for get/wait; older ones stay resumable through their branch record. */
const MAX_RETAINED = 50
const MS_PER_SECOND = 1_000
const MAX_RUNNING = 8
const ID_CHARS = 12

const ThinkingSchema = StringEnum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const)

const TaskParams = Type.Object({
  prompt: Type.String({ description: 'The brief. For poteto-agent, open with the worker.md line.' }),
  agent: Type.Optional(
    StringEnum(AGENT_KINDS, {
      description: 'general (generalPurpose), poteto-agent, or comment-sicko'
    })
  ),
  readonly: Type.Optional(Type.Boolean({ description: 'Read tools plus gated read-only bash, no MCP' })),
  isolation: Type.Optional(StringEnum(['local', 'worktree'] as const)),
  baseBranch: Type.Optional(Type.String({ description: 'Branch or commit the worktree starts from' })),
  model: Type.Optional(
    Type.String({ description: 'Pi provider/id, a Cursor slug, a role value, or inherit-parent/auto' })
  ),
  thinking: Type.Optional(ThinkingSchema),
  background: Type.Optional(Type.Boolean({ description: 'Return at once and notify when done (default: agent file)' })),
  resume: Type.Optional(Type.String({ description: 'taskId whose conversation this task continues' })),
  fileAttachments: Type.Optional(Type.Array(Type.String(), { description: 'Paths listed in the brief' })),
  timeoutSeconds: Type.Optional(
    Type.Number({ description: `Default ${DEFAULT_TIMEOUT_SECONDS}, max ${MAX_TIMEOUT_SECONDS}` })
  )
})

const StatusParams = Type.Object({
  action: StringEnum(['list', 'get', 'wait', 'stop'] as const),
  taskId: Type.Optional(Type.String({ description: 'Task ID for get, wait, or stop' }))
})

type TaskInput = Static<typeof TaskParams>
type StatusInput = Static<typeof StatusParams>
type TextResult<T> = { content: { type: 'text'; text: string }[]; details: T }
interface StatusDetails {
  readonly count?: number
  readonly taskId?: string
  readonly status?: TaskStatus
}

const TASK_STATUSES: ReadonlySet<unknown> = new Set(['running', 'completed', 'failed', 'aborted'])
const TASK_ID = /^[0-9a-f]{12}$/

function field(value: object, key: string): unknown {
  return key in value ? Reflect.get(value, key) : undefined
}

function isTaskStatus(value: unknown): value is TaskStatus {
  return TASK_STATUSES.has(value)
}

/**
 * Session entries are data, so a restored record is rebuilt field by field. A record left `running` belongs to a
 * runtime that has ended, which aborted its child.
 */
export function parseTaskRecord(value: unknown): TaskRecord | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const [id, agent, status, sessionDir, cwd, sessionFile] = [
    'id',
    'agent',
    'status',
    'sessionDir',
    'cwd',
    'sessionFile'
  ].map((key) => field(value, key))
  if (typeof id !== 'string' || !TASK_ID.test(id) || !isAgentKind(agent) || !isTaskStatus(status)) return undefined
  if (typeof sessionDir !== 'string' || typeof cwd !== 'string') return undefined
  if (sessionFile !== undefined && typeof sessionFile !== 'string') return undefined
  const handle = parseWorktreeHandle(field(value, 'worktree'))
  return {
    id,
    agent,
    status: status === 'running' ? 'aborted' : status,
    sessionDir,
    cwd,
    isolated: field(value, 'isolated') === true || handle !== undefined,
    readOnly: field(value, 'readOnly') === true,
    ...(sessionFile === undefined ? {} : { sessionFile }),
    ...(handle ? { worktree: handle } : {})
  }
}

export function readBranchTasks(ctx: ExtensionContext): Map<string, TaskRecord> {
  const records = new Map<string, TaskRecord>()
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== 'custom' || entry.customType !== TASK_ENTRY) continue
    const record = parseTaskRecord(entry.data)
    if (record) records.set(record.id, record)
  }
  return records
}

export function buildBrief(
  prompt: string,
  agent: AgentKind,
  readonly: boolean,
  attachments: readonly string[]
): string {
  const parts: string[] = []
  // poteto-mode requires this line first in every poteto-agent kickoff; add it when the parent left it out.
  if (agent === 'poteto-agent' && !prompt.includes('worker.md')) {
    parts.push(`Read ${getWorkerPath()} before anything else. Skill file: ${getPotetoSkillPath()}`)
  }
  parts.push(prompt)
  if (readonly) parts.push('Constraint: this is a read-only task. Do not edit, write, or delete files.')
  if (attachments.length > 0) parts.push(`Attached files:\n${attachments.map((p) => `- ${p}`).join('\n')}`)
  return parts.join('\n\n')
}

function childSystemPrompt(agentBody: string | undefined): string {
  const context = `<pstack> root: ${getPackageRoot()}\nPi harness adapter: ${getAdapterDocPath()}`
  return agentBody ? `${agentBody}\n\n${context}` : context
}

export function taskStatusOf(result: ChildRunResult): TaskStatus {
  if (result.aborted) return 'aborted'
  if (result.timedOut || result.exitCode !== 0 || result.errorMessage) return 'failed'
  return 'completed'
}

function formatOutcome(outcome: WorktreeOutcome | undefined): string[] {
  if (!outcome) return []
  if (outcome.kind === 'removed') return ['worktree: removed (no changes)']
  return [`worktree: ${outcome.path}`, `branch: ${outcome.branch}`, outcome.summary]
}

export function formatResult(record: TaskRecord, result: ChildRunResult, extras: readonly string[]): string {
  const failure = result.timedOut ? 'Timed out.' : (result.errorMessage ?? (result.exitCode === 0 ? '' : result.stderr))
  const lines = [
    `taskId: ${record.id}`,
    `agent: ${record.agent}`,
    `status: ${record.status}`,
    `session: ${record.sessionFile ?? '(not saved)'}`,
    ...extras,
    '',
    result.finalText || failure || '(no output)'
  ]
  if (record.status === 'failed' && result.finalText && failure) lines.push('', `error: ${failure}`)
  return boundedText(lines.join('\n'), `Read the full transcript at ${record.sessionFile ?? 'the task session'}.`)
}

async function findSessionFile(sessionDir: string, id: string): Promise<string | undefined> {
  const names = await readdir(sessionDir).catch(() => [])
  const name = names.find((n) => n.endsWith(`_${id}.jsonl`))
  return name ? join(sessionDir, name) : undefined
}

function clampTimeoutMs(seconds: number | undefined): number {
  const chosen = seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_TIMEOUT_SECONDS
  return Math.min(chosen, MAX_TIMEOUT_SECONDS) * MS_PER_SECOND
}

function newTaskId(): string {
  return randomUUID().replaceAll('-', '').slice(0, ID_CHARS)
}

/** Owns this session runtime's tasks. A new instance is created per runtime, as Pi rebinds extensions. */
export class TaskManager {
  private readonly pi: ExtensionAPI
  private readonly live = new Map<string, LiveTask>()
  private known = new Map<string, TaskRecord>()
  private ephemeralDir: Promise<string> | undefined
  /** Starts past admission but not yet tracked; counted against MAX_RUNNING so parallel calls cannot overshoot. */
  private starting = 0
  /** Kept worktrees claimed by a resume that is still starting, so two resumes cannot share one checkout. */
  private readonly claimed = new Set<string>()
  private disposed: boolean = false

  constructor(pi: ExtensionAPI) {
    this.pi = pi
  }

  /** A method, not a field read, because shutdown can happen during any await in start(). */
  private shuttingDown(): boolean {
    return this.disposed
  }

  restore(ctx: ExtensionContext): void {
    this.known = readBranchTasks(ctx)
  }

  private sessionDirFor(parent: string | undefined): Promise<string> {
    if (parent) return Promise.resolve(join(dirname(parent), basename(parent, '.jsonl'), 'subagents'))
    this.ephemeralDir ??= mkdtemp(join(tmpdir(), 'pstack-subagents-'))
    return this.ephemeralDir
  }

  private resolveSelection(params: TaskInput, ctx: ExtensionContext): ModelSelection {
    const parentModel = ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : undefined
    const thinking =
      typeof params.thinking === 'string' && isThinkingLevel(params.thinking) ? params.thinking : undefined
    return resolveModel(params.model, thinking, sessionModels(ctx), {
      ...(parentModel ? { model: parentModel } : {}),
      ...(ctx.thinkingLevel ? { thinking: ctx.thinkingLevel } : {})
    })
  }

  private running(): number {
    return [...this.live.values()].filter((t) => t.record.status === 'running').length + this.starting
  }

  private inUse(path: string): boolean {
    return this.claimed.has(path) || this.ownerOf(path) !== undefined
  }

  private ownerOf(path: string): LiveTask | undefined {
    return [...this.live.values()].find((t) => t.record.status === 'running' && t.record.worktree?.path === path)
  }

  private async prepareCwd(
    isolate: boolean,
    params: TaskInput,
    prior: TaskRecord | undefined,
    id: string,
    caller: CallerSnapshot,
    signal: AbortSignal | undefined
  ) {
    if (!isolate) return { cwd: prior?.cwd && existsSync(prior.cwd) ? prior.cwd : caller.cwd }
    if (prior?.worktree && existsSync(prior.worktree.path))
      return { cwd: prior.worktree.path, worktree: prior.worktree }
    const base = params.baseBranch ?? prior?.worktree?.baseRef
    const worktree = await createTaskWorktree(caller.cwd, `pstack/${id}`, base, signal)
    return { cwd: worktree.path, worktree }
  }

  private findPrior(resume: string | undefined): TaskRecord | undefined {
    if (resume === undefined) return undefined
    const prior = this.live.get(resume)?.record ?? this.known.get(resume)
    if (!prior) throw new Error(`Unknown taskId to resume: ${resume}`)
    if (prior.status === 'running') throw new Error(`Task ${prior.id} is still running; wait for it or stop it first.`)
    return prior
  }

  private async prepare(
    params: TaskInput,
    prior: TaskRecord | undefined,
    caller: CallerSnapshot,
    signal: AbortSignal | undefined
  ) {
    const agent: AgentKind = isAgentKind(params.agent) ? params.agent : (prior?.agent ?? 'general')
    const attachments = (params.fileAttachments ?? []).map((p) => resolveAttachmentPath(caller.cwd, p))
    const forkFrom = prior ? (prior.sessionFile ?? (await findSessionFile(prior.sessionDir, prior.id))) : undefined
    if (prior && !forkFrom) throw new Error(`Task ${prior.id} left no transcript to resume from.`)
    const definition = await loadBundledAgent(agent)
    const id = newTaskId()
    const sessionDir = await this.sessionDirFor(caller.sessionFile)
    await mkdir(sessionDir, { recursive: true })
    const isolated = params.isolation === undefined ? (prior?.isolated ?? false) : params.isolation === 'worktree'
    const { cwd, worktree } = await this.prepareCwd(isolated, params, prior, id, caller, signal)
    const readonly = params.readonly ?? prior?.readOnly ?? false
    const spec: ChildSpec = {
      brief: buildBrief(params.prompt, agent, readonly, attachments),
      cwd,
      sessionDir,
      sessionId: id,
      ...(forkFrom ? { forkFrom } : {}),
      readonly,
      trusted: caller.trusted,
      systemPrompt: childSystemPrompt(definition?.body)
    }
    const record: TaskRecord = {
      id,
      agent,
      status: 'running',
      sessionDir,
      cwd,
      isolated,
      readOnly: readonly,
      ...(worktree ? { worktree } : {})
    }
    return { record, spec, isBackground: definition?.isBackground ?? false }
  }

  async start(params: TaskInput, signal: AbortSignal | undefined, onUpdate: Progress, ctx: ExtensionContext) {
    if (this.shuttingDown()) throw new Error('This session is shutting down; start the task in the new session.')
    if (this.running() >= MAX_RUNNING) {
      throw new Error(`${MAX_RUNNING} tasks are already running. Wait for one to finish.`)
    }
    const prior = this.findPrior(params.resume)
    const keptPath = prior?.worktree?.path
    if (keptPath && this.inUse(keptPath)) throw new Error(`Another task is already working in ${keptPath}.`)
    const caller: CallerSnapshot = {
      cwd: ctx.cwd,
      sessionFile: ctx.sessionManager.getSessionFile(),
      trusted: ctx.isProjectTrusted(),
      mode: ctx.mode,
      selection: this.resolveSelection(params, ctx)
    }
    this.starting += 1
    if (keptPath) this.claimed.add(keptPath)
    let prepared: Awaited<ReturnType<TaskManager['prepare']>>
    try {
      prepared = await this.prepare(params, prior, caller, signal)
    } finally {
      this.starting -= 1
      if (keptPath) this.claimed.delete(keptPath)
    }
    const { record, spec, isBackground } = prepared
    if (this.shuttingDown()) {
      if (record.worktree) await finishWorktree(record.worktree)
      throw new Error('This session shut down while the task was starting; start it in the new session.')
    }
    const { selection } = caller
    const background = this.effectiveBackground(params.background ?? isBackground, caller.mode)
    this.save(record)
    const controller = new AbortController()
    const run = runPiChild(
      {
        ...spec,
        ...(selection.model ? { model: selection.model } : {}),
        ...(selection.thinking ? { thinking: selection.thinking } : {})
      },
      {
        timeoutMs: clampTimeoutMs(params.timeoutSeconds),
        signal: controller.signal,
        ...(background.run ? {} : { onText: (text: string) => onUpdate?.(progress(record.id, text)) })
      }
    )
    const notes = [selection.note, background.note].filter((n): n is string => Boolean(n))
    return this.track(record, controller, run, spec.sessionDir, notes, background.run, signal)
  }

  private effectiveBackground(requested: boolean, mode: ExtensionContext['mode']): { run: boolean; note?: string } {
    if (!requested) return { run: false }
    // Print and JSON runs exit once the prompt settles, so a detached child would be killed unreported.
    if (mode === 'print' || mode === 'json') {
      return { run: false, note: `Ran in the foreground: ${mode} mode ends when the prompt does.` }
    }
    return { run: true }
  }

  private track(
    record: TaskRecord,
    controller: AbortController,
    run: Promise<ChildRunResult>,
    sessionDir: string,
    notes: readonly string[],
    background: boolean,
    signal: AbortSignal | undefined
  ) {
    const forwardAbort = () => controller.abort()
    if (!background) {
      if (signal?.aborted) forwardAbort()
      else signal?.addEventListener('abort', forwardAbort, { once: true })
    }
    const settled = this.settle(record, run, sessionDir, notes)
      .catch((error: unknown) => this.finishFailure(record, error))
      .finally(() => {
        signal?.removeEventListener('abort', forwardAbort)
      })
    this.live.set(record.id, { record, controller, done: settled.then((s) => s.finished) })
    if (background) {
      void settled.then(({ finished, message }) => this.notifyDone(finished, message))
      const text = `Started background task ${record.id} (${record.agent}). You will be notified when it finishes.`
      return Promise.resolve(textResult(text, { taskId: record.id, status: record.status }))
    }
    return settled.then(({ finished, message }) => {
      if (finished.status === 'failed') throw new Error(message)
      return textResult(message, { taskId: finished.id, status: finished.status, sessionFile: finished.sessionFile })
    })
  }

  private async settle(record: TaskRecord, run: Promise<ChildRunResult>, sessionDir: string, notes: readonly string[]) {
    const result = await run.catch((error: unknown) => spawnFailure(error))
    const outcome = record.worktree ? await finishWorktree(record.worktree) : undefined
    const sessionFile = await findSessionFile(sessionDir, record.id)
    const kept = outcome?.kind === 'kept' ? record.worktree : undefined
    const finished: TaskRecord = {
      id: record.id,
      agent: record.agent,
      status: taskStatusOf(result),
      sessionDir,
      cwd: record.cwd,
      isolated: record.isolated,
      readOnly: record.readOnly,
      ...(sessionFile ? { sessionFile } : {}),
      ...(kept ? { worktree: kept } : {})
    }
    const message = formatResult(finished, result, [...notes.map((n) => `note: ${n}`), ...formatOutcome(outcome)])
    const live = this.live.get(record.id)
    if (live) {
      live.record = finished
      live.message = message
    }
    this.persist(finished, result)
    this.prune()
    return { finished, message }
  }

  private prune(): void {
    const finished = [...this.live.values()].filter((t) => t.record.status !== 'running')
    for (const task of finished.slice(0, Math.max(0, finished.length - MAX_RETAINED))) this.live.delete(task.record.id)
  }

  private save(record: TaskRecord): void {
    this.known.set(record.id, record)
    this.pi.appendEntry<TaskRecord>(TASK_ENTRY, record)
  }

  /** Keeps a task's promise total: an error while finishing (git, persistence) still yields a reported failure. */
  private finishFailure(record: TaskRecord, error: unknown): { finished: TaskRecord; message: string } {
    const finished: TaskRecord = { ...record, status: 'failed' }
    this.known.set(record.id, finished)
    const reason = error instanceof Error ? error.message : String(error)
    const message = `taskId: ${record.id}\nstatus: failed\n\nFailed while finishing the task: ${reason}`
    const live = this.live.get(record.id)
    if (live) {
      live.record = finished
      live.message = message
    }
    return { finished, message }
  }

  /** Skipped after shutdown: the replacement runtime owns the session, and its restore marks the task aborted. */
  private persist(record: TaskRecord, result: ChildRunResult): void {
    if (this.disposed) return
    this.save(record)
    for (const { provider, model, usage } of result.usages) {
      this.pi.appendUsage({ kind: 'subagent', provider, model, usage, note: `${record.agent} ${record.id}` })
    }
  }

  private notifyDone(record: TaskRecord, message: string): void {
    if (this.disposed) return
    this.pi.sendMessage(
      {
        customType: TASK_MESSAGE,
        content: message,
        display: true,
        details: { taskId: record.id, status: record.status }
      },
      { triggerTurn: true, deliverAs: 'followUp' }
    )
  }

  async status(params: StatusInput, signal: AbortSignal | undefined): Promise<TextResult<StatusDetails>> {
    if (params.action === 'list') {
      const rows = [...this.allRecords()].map((r) => `${r.id} [${r.status}] (${r.agent}) ${r.sessionFile ?? ''}`.trim())
      return textResult(boundedText(rows.length > 0 ? rows.join('\n') : 'No tasks.'), { count: rows.length })
    }
    const id = params.taskId ?? ''
    const live = this.live.get(id)
    const record = live?.record ?? this.known.get(id)
    if (!record) throw new Error(`Task not found: ${params.taskId ?? '(missing taskId)'}`)
    if (live && params.action === 'stop') live.controller.abort()
    if (live && params.action !== 'get') await waitFor(live.done, signal)
    const current = live?.record ?? record
    const header = [`taskId: ${current.id}`, `agent: ${current.agent}`, `status: ${current.status}`]
    const text = live?.message ?? [...header, `session: ${current.sessionFile ?? '(running)'}`].join('\n')
    return textResult(text, { taskId: current.id, status: current.status })
  }

  private *allRecords(): Iterable<TaskRecord> {
    const seen = new Set<string>()
    for (const task of this.live.values()) {
      seen.add(task.record.id)
      yield task.record
    }
    for (const record of this.known.values()) if (!seen.has(record.id)) yield record
  }

  /** Aborts running children and waits for them, so no process or pristine worktree outlives the runtime. */
  async dispose(): Promise<void> {
    this.disposed = true
    const tasks = [...this.live.values()]
    for (const task of tasks) task.controller.abort()
    await Promise.allSettled(tasks.map((t) => t.done))
    const ephemeral = await this.ephemeralDir?.catch(() => undefined)
    if (ephemeral) await rm(ephemeral, { recursive: true, force: true })
    this.ephemeralDir = undefined
  }
}

type Progress = ((update: TextResult<{ taskId: string; status: TaskStatus }>) => void) | undefined

function progress(taskId: string, text: string): TextResult<{ taskId: string; status: TaskStatus }> {
  return textResult(text, { taskId, status: 'running' })
}

function textResult<T>(text: string, details: T): TextResult<T> {
  return { content: [{ type: 'text', text }], details }
}

/** A failed cleanup check keeps the worktree and says so, rather than dropping the only handle to it. */
async function finishWorktree(handle: WorktreeHandle): Promise<WorktreeOutcome> {
  try {
    return await finalizeWorktree(handle)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      kind: 'kept',
      path: handle.path,
      branch: handle.branch,
      summary: `Kept: the cleanup check failed (${reason}).`
    }
  }
}

function spawnFailure(error: unknown): ChildRunResult {
  const reason = error instanceof Error ? error.message : String(error)
  return {
    exitCode: null,
    finalText: '',
    errorMessage: `Failed to start the subagent: ${reason}`,
    stderr: '',
    usages: [],
    aborted: false,
    timedOut: false
  }
}

function waitFor<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
  if (!signal) return promise
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const onAbort = () => resolve(undefined)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      () => resolve(undefined)
    )
  })
}

export function registerTaskTools(pi: ExtensionAPI): void {
  const manager = new TaskManager(pi)
  pi.on('session_start', async (_event, ctx) => manager.restore(ctx))
  pi.on('session_tree', async (_event, ctx) => manager.restore(ctx))
  pi.on('session_shutdown', async () => manager.dispose())

  pi.registerTool({
    name: 'pstack_task',
    label: 'pstack Task',
    description:
      'Cursor Task equivalent: run a Pi subagent (general, poteto-agent, comment-sicko) in its own session, ' +
      'optionally read-only, in an isolated git worktree, on a mapped model, in the background, or resuming a task. ' +
      `${OUTPUT_LIMIT_NOTE} The result names the full transcript.`,
    parameters: TaskParams,
    execute: (_id, params, signal, onUpdate, ctx) => manager.start(params, signal, onUpdate, ctx)
  })

  pi.registerTool({
    name: 'pstack_task_status',
    label: 'pstack Task Status',
    description: `List pstack tasks, or get, wait for, or stop one by taskId. ${OUTPUT_LIMIT_NOTE}`,
    parameters: StatusParams,
    execute: (_id, params, signal) => manager.status(params, signal)
  })
}
