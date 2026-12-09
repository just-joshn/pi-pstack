import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionContext,
  truncateHead
} from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'
import { type AgentKind, loadBundledAgent } from './agents.ts'
import { type AvailablePiModel, isThinkingOption, resolvePiModel, type ThinkingOption } from './models.ts'
import { getAdapterDocPath, getPackageRoot, resolveSafeAttachmentPath } from './paths.ts'
import { type ChildRunResult, runPiChildProcess } from './task-runner.ts'
import {
  createIsolatedWorktree,
  removeIsolatedWorktree,
  summarizeWorktreeChanges,
  type WorktreeHandle
} from './worktree.ts'

interface ManagedTask {
  readonly id: string
  readonly agent: AgentKind
  readonly sessionFile: string
  readonly cwd: string
  readonly worktree?: WorktreeHandle
  readonly controller: AbortController
  status: 'running' | 'completed' | 'failed' | 'aborted'
  result?: ChildRunResult
  worktreeSummary?: string
  promise: Promise<void>
}

interface TaskStatusDetails {
  readonly count?: number
  readonly taskId?: string
  readonly status?: ManagedTask['status']
}

const DEFAULT_TIMEOUT_SECONDS = 600
const MAX_TIMEOUT_SECONDS = 1_800
const MS_PER_SECOND = 1_000
const ID_LENGTH = 8

const AgentSchema = Type.Union([Type.Literal('general'), Type.Literal('poteto-agent'), Type.Literal('comment-sicko')])
const IsolationSchema = Type.Union([Type.Literal('local'), Type.Literal('worktree')])
const ThinkingSchema = Type.Union([
  Type.Literal('off'),
  Type.Literal('minimal'),
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
  Type.Literal('xhigh')
])

const TaskParams = Type.Object({
  prompt: Type.String({ description: 'Task instructions for the isolated Pi subagent' }),
  agent: Type.Optional(AgentSchema),
  readonly: Type.Optional(Type.Boolean({ description: 'Restrict subagent to read-only tools' })),
  isolation: Type.Optional(IsolationSchema),
  baseBranch: Type.Optional(Type.String({ description: 'Git ref to check out when isolation="worktree"' })),
  model: Type.Optional(Type.String({ description: 'Pi provider/id, Cursor slug, or inherit-parent/auto' })),
  thinking: Type.Optional(ThinkingSchema),
  background: Type.Optional(Type.Boolean({ description: 'Return immediately with a taskId' })),
  resume: Type.Optional(Type.String({ description: 'Existing taskId to resume in its saved Pi session' })),
  fileAttachments: Type.Optional(Type.Array(Type.String({ description: 'Workspace-relative file paths to mention' }))),
  timeoutSeconds: Type.Optional(Type.Number({ description: 'Timeout in seconds (default 600, max 1800)' }))
})

const TaskStatusParams = Type.Object({
  action: Type.Union([Type.Literal('list'), Type.Literal('get'), Type.Literal('wait'), Type.Literal('stop')]),
  taskId: Type.Optional(Type.String({ description: 'Task ID for get, wait, or stop' }))
})

type TaskInput = Static<typeof TaskParams>
type TaskStatusInput = Static<typeof TaskStatusParams>
type ProgressCallback = ((update: { content: { type: 'text'; text: string }[]; details: unknown }) => void) | undefined

function buildPromptText(prompt: string, readonly: boolean, attachments: readonly string[]): string {
  const parts = [prompt]
  if (readonly) parts.push('Constraint: Do not edit, write, or delete any files.')
  if (attachments.length > 0) parts.push(`Attached files:\n${attachments.map((p) => `- ${p}`).join('\n')}`)
  return parts.join('\n\n')
}

function formatBoundedResult(task: ManagedTask, note?: string): string {
  const lines = [`taskId: ${task.id}`, `status: ${task.status}`, `sessionFile: ${task.sessionFile}`]
  if (task.worktree) lines.push(`worktree: ${task.worktree.path}`)
  if (note) lines.push(`note: ${note}`)
  if (task.worktreeSummary) lines.push(`changes:\n${task.worktreeSummary}`)
  const body = task.result?.output || task.result?.stderr || '(no output)'
  lines.push('', body)
  const truncated = truncateHead(lines.join('\n'), { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES })
  return truncated.truncated
    ? `${truncated.content}\n\n[Output truncated. Full session: ${task.sessionFile}]`
    : truncated.content
}

async function resolveSessionFile(tasks: ReadonlyMap<string, ManagedTask>, resumeId?: string): Promise<string> {
  if (resumeId) {
    const existing = tasks.get(resumeId)
    if (!existing) throw new Error(`Unknown taskId to resume: ${resumeId}`)
    if (existing.status === 'running') throw new Error(`Task ${resumeId} is still running; stop or wait first.`)
    return existing.sessionFile
  }
  const dir = join(tmpdir(), 'pstack-pi-adaptor-sessions')
  await mkdir(dir, { recursive: true })
  return join(dir, `task-${randomUUID().slice(0, ID_LENGTH)}.jsonl`)
}

function clampTimeoutMs(seconds?: number): number {
  const chosen = seconds ?? DEFAULT_TIMEOUT_SECONDS
  if (!Number.isFinite(chosen) || chosen <= 0) return DEFAULT_TIMEOUT_SECONDS * MS_PER_SECOND
  return Math.min(chosen, MAX_TIMEOUT_SECONDS) * MS_PER_SECOND
}

function toAvailableModels(
  models: ReadonlyArray<{ provider: string; id: string; reasoning: boolean }>
): AvailablePiModel[] {
  return models.map((m) => ({ provider: m.provider, id: m.id, reasoning: m.reasoning }))
}

function startChildPromise(
  tasks: Map<string, ManagedTask>,
  task: ManagedTask,
  params: TaskInput,
  attachments: readonly string[],
  resolved: ReturnType<typeof resolvePiModel>,
  systemPrompt: string | undefined,
  signal: AbortSignal | undefined,
  onUpdate: ProgressCallback
): Promise<void> {
  const forwardAbort = () => task.controller.abort()
  if (!params.background) {
    if (signal?.aborted) {
      forwardAbort()
    } else {
      signal?.addEventListener('abort', forwardAbort, { once: true })
    }
  }
  const readonly = params.readonly ?? false

  return runPiChildProcess({
    prompt: buildPromptText(params.prompt, readonly, attachments),
    cwd: task.cwd,
    sessionFile: task.sessionFile,
    readonly,
    ...(resolved.model ? { model: resolved.model } : {}),
    ...(resolved.thinking ? { thinking: resolved.thinking } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    timeoutMs: clampTimeoutMs(params.timeoutSeconds),
    signal: task.controller.signal,
    onProgress: (text) => {
      if (!params.background) {
        onUpdate?.({ content: [{ type: 'text', text }], details: { taskId: task.id, status: 'running' } })
      }
    }
  })
    .then(async (res) => {
      const current = tasks.get(task.id) ?? task
      const status = res.aborted ? 'aborted' : res.exitCode === 0 && !res.timedOut ? 'completed' : 'failed'
      const worktreeSummary = current.worktree ? await summarizeWorktreeChanges(current.worktree) : undefined
      tasks.set(task.id, {
        ...current,
        status,
        result: res,
        ...(worktreeSummary ? { worktreeSummary } : {})
      })
    })
    .catch((err: unknown) => {
      const current = tasks.get(task.id) ?? task
      tasks.set(task.id, {
        ...current,
        status: 'failed',
        result: {
          exitCode: 1,
          output: '',
          stderr: err instanceof Error ? err.message : String(err),
          aborted: false,
          timedOut: false
        }
      })
    })
    .finally(() => {
      signal?.removeEventListener('abort', forwardAbort)
    })
}

function buildChildSystemPrompt(agentBody: string | undefined): string {
  const context = `<pstack> root: ${getPackageRoot()}\nPi harness adapter: ${getAdapterDocPath()}`
  return agentBody ? `${agentBody}\n\n${context}` : context
}

async function cleanupTasks(tasks: Map<string, ManagedTask>): Promise<void> {
  const list = [...tasks.values()]
  for (const task of list) {
    if (task.status === 'running') task.controller.abort()
  }
  await Promise.allSettled(list.map((t) => t.promise))
  tasks.clear()
  const seenWorktrees = new Set<string>()
  for (const task of list) {
    if (task.worktree && !seenWorktrees.has(task.worktree.path)) {
      seenWorktrees.add(task.worktree.path)
      await removeIsolatedWorktree(task.worktree).catch(() => undefined)
    }
  }
}

async function waitWithSignal(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await promise
    return
  }
  if (signal.aborted) return
  await new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done, { once: true })
    promise.finally(done).catch(() => undefined)
  })
}

async function executeTask(
  tasks: Map<string, ManagedTask>,
  params: TaskInput,
  signal: AbortSignal | undefined,
  onUpdate: ProgressCallback,
  ctx: ExtensionContext
) {
  const agent: AgentKind = params.agent ?? 'general'
  const attachments = (params.fileAttachments ?? []).map((p) => resolveSafeAttachmentPath(ctx.cwd, p))
  const resumed = params.resume ? tasks.get(params.resume) : undefined
  const sessionFile = await resolveSessionFile(tasks, params.resume)
  const worktree =
    resumed?.worktree ??
    (params.isolation === 'worktree' ? await createIsolatedWorktree(ctx.cwd, params.baseBranch) : undefined)
  const agentDef = await loadBundledAgent(agent)
  const thinking: ThinkingOption | undefined =
    params.thinking && isThinkingOption(params.thinking) ? params.thinking : undefined
  const resolved = resolvePiModel(params.model, thinking, toAvailableModels(ctx.modelRegistry.getAvailable()))
  const task: ManagedTask = {
    id: randomUUID().slice(0, ID_LENGTH),
    agent,
    sessionFile,
    cwd: worktree ? worktree.path : ctx.cwd,
    ...(worktree ? { worktree } : {}),
    controller: new AbortController(),
    status: 'running',
    promise: Promise.resolve()
  }
  const childSys = buildChildSystemPrompt(agentDef?.body)
  const promise = startChildPromise(tasks, task, params, attachments, resolved, childSys, signal, onUpdate)
  tasks.set(task.id, { ...task, promise })

  if (params.background) {
    const text = `Started background task ${task.id} (${agent}). Use pstack_task_status to inspect or wait.`
    return {
      content: [{ type: 'text' as const, text }],
      details: { taskId: task.id, status: 'running', sessionFile }
    }
  }
  await promise
  const done = tasks.get(task.id) ?? task
  const text = formatBoundedResult(done, resolved.note)
  if (done.status === 'failed') throw new Error(text)
  return {
    content: [{ type: 'text' as const, text }],
    details: { taskId: done.id, status: done.status, sessionFile, worktree: worktree?.path }
  }
}

async function executeTaskStatus(
  tasks: ReadonlyMap<string, ManagedTask>,
  params: TaskStatusInput,
  signal?: AbortSignal
): Promise<{ content: { type: 'text'; text: string }[]; details: TaskStatusDetails }> {
  if (params.action === 'list') {
    const rows = [...tasks.values()].map((t) => `${t.id} [${t.status}] (${t.agent}) ${t.sessionFile}`)
    return {
      content: [{ type: 'text' as const, text: rows.length > 0 ? rows.join('\n') : 'No tasks.' }],
      details: { count: rows.length }
    }
  }
  const task = params.taskId ? tasks.get(params.taskId) : undefined
  if (!task) throw new Error(`Task not found: ${params.taskId ?? '(missing)'}`)
  if (params.action === 'stop') {
    task.controller.abort()
    await task.promise
  } else if (params.action === 'wait') {
    await waitWithSignal(task.promise, signal)
  }
  const latest = tasks.get(task.id) ?? task
  return {
    content: [{ type: 'text' as const, text: formatBoundedResult(latest) }],
    details: { taskId: latest.id, status: latest.status }
  }
}

export function registerTaskTools(pi: ExtensionAPI): void {
  const tasks = new Map<string, ManagedTask>()

  pi.on('session_start', async () => cleanupTasks(tasks))
  pi.on('session_shutdown', async () => cleanupTasks(tasks))

  pi.registerTool({
    name: 'pstack_task',
    label: 'pstack Task',
    description:
      'Spawn an isolated Pi subagent (Cursor Task equivalent) with optional worktree, readonly, model, background, and resume.',
    parameters: TaskParams,
    execute: (_toolCallId, params, signal, onUpdate, ctx) => executeTask(tasks, params, signal, onUpdate, ctx)
  })

  pi.registerTool({
    name: 'pstack_task_status',
    label: 'pstack Task Status',
    description: 'List, inspect, wait for, or stop background pstack_task subagents.',
    parameters: TaskStatusParams,
    execute: (_toolCallId, params, signal) => executeTaskStatus(tasks, params, signal)
  })
}
