import { createHash, randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  SessionManager,
  truncateHead
} from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'
import { Value } from 'typebox/value'
import { availableModels, modelDefaultsVersion, modelId, readModels, roles, selectModel } from './models.ts'
import { isWithin, type Outcome, runWorker, workerWorktree } from './worker-session.ts'
import { enumSchema, safeDisplay, textResult } from './workflow.ts'

const workerEntry = 'pstack.worker.v1'
const maxActive = 6
const maxSessionWorkers = 64
const maxWorkerFileBytes = 16_000_000
const workerDeadlineMs = 900_000
const startDeadlineMs = 150_000
const shutdownGraceMs = 3000
const identifier = /^[a-f0-9-]{36}$/
const fileName = /^[0-9TZ_a-f.-]{10,95}\.jsonl$/
const accessModes = ['read', 'worktree'] as const
const kinds = ['poteto-agent', 'general', 'comment-sicko'] as const
const delegates = Type.Object(
  {
    brief: Type.String({ minLength: 1, maxLength: 16_000 }),
    role: enumSchema(roles),
    seat: Type.Optional(Type.Integer({ minimum: 1, maximum: 12, description: 'One-based position in a panel.' })),
    adjustment: Type.Optional(
      Type.Integer({ minimum: -4, maximum: 1, description: 'Effort steps. Ignored for panels.' })
    ),
    kind: Type.Optional(enumSchema(kinds)),
    access: Type.Optional(enumSchema(accessModes)),
    base: Type.Optional(Type.String({ pattern: '^(?:[a-f0-9]{40}|[a-f0-9]{64})$' })),
    resume: Type.Optional(Type.String({ pattern: identifier.source }))
  },
  { additionalProperties: false }
)

const workerRef = Type.Object({
  id: Type.String({ pattern: identifier.source }),
  access: enumSchema(accessModes),
  kind: enumSchema(kinds),
  file: Type.String({ pattern: fileName.source })
})
type WorkerRef = Static<typeof workerRef>

interface Job {
  controller: AbortController
  result: Promise<Outcome>
  model: string
  outcome?: Outcome
}

function workerRefs(ctx: ExtensionContext): WorkerRef[] {
  return ctx.sessionManager.getBranch().flatMap((entry) => {
    if (entry.type !== 'custom' || entry.customType !== workerEntry) return []
    return Value.Check(workerRef, entry.data) ? [entry.data] : []
  })
}

function workerRoot(ctx: ExtensionContext): string {
  const owner = createHash('sha256')
    .update(ctx.cwd)
    .update('\0')
    .update(ctx.sessionManager.getSessionId())
    .digest('hex')
  return join(getAgentDir(), 'pstack', 'delegates', owner)
}

async function resumeReadWorker(
  ctx: ExtensionContext,
  ref: WorkerRef,
  cwd: string,
  destination: string
): Promise<SessionManager> {
  const home = await realpath(workerRoot(ctx))
  const path = await realpath(join(home, ref.id, ref.file))
  if (!isWithin(home, path)) throw new Error('Worker session escaped its storage directory.')
  const info = await lstat(path)
  if (!info.isFile() || info.size > maxWorkerFileBytes) throw new Error('Worker session is not a bounded regular file.')
  return SessionManager.forkFrom(path, cwd, destination)
}

async function approveWorktree(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
  if (!ctx.hasUI || !ctx.isProjectTrusted())
    throw new Error('Writable delegation requires a trusted project and an operator dialog.')
  const approved = await ctx.ui.confirm(
    'Allow a writable local delegate?',
    'The delegate will run in a detached Git worktree. Its shell has the same OS permissions as Pi.',
    { signal, timeout: 120_000 }
  )
  if (!approved) throw new Error('The operator did not approve writable delegation.')
}

async function prepareWorker(
  args: Static<typeof delegates>,
  ctx: ExtensionContext,
  signal: AbortSignal,
  jobs: Map<string, Job>
) {
  if (!ctx.model) throw new Error('Choose a parent model before delegating.')
  const previous = args.resume ? workerRefs(ctx).find(({ id }) => id === args.resume) : undefined
  if (args.resume && (!previous || (jobs.get(args.resume)?.outcome === undefined && jobs.has(args.resume)))) {
    throw new Error('Resume requires a finished worker on this session branch.')
  }
  const access = args.access ?? previous?.access ?? 'read'
  const kind = args.kind ?? previous?.kind ?? 'general'
  if (previous && (access !== previous.access || kind !== previous.kind))
    throw new Error('A resumed worker keeps its access and role kind.')
  if (previous?.access === 'worktree') throw new Error('Writable worker resume is unavailable.')
  const settings = await readModels()
  const rejected = new Set(
    [...jobs.values()]
      .filter(({ outcome }) => outcome?.state === 'failed' && outcome.modelRejected)
      .map(({ model }) => model)
  )
  const selection = selectModel(
    settings,
    availableModels(ctx).filter((model) => !rejected.has(modelId(model))),
    ctx.model,
    ctx.thinkingLevel ?? 'off',
    args.role,
    (args.seat ?? 1) - 1,
    args.adjustment ?? 0
  )
  if (rejected.has(modelId(selection.model))) {
    throw new Error(
      'No fallback delegate model remains after provider rejection. Choose another model in /setup-pstack.'
    )
  }
  if (access === 'worktree') await approveWorktree(ctx, signal)
  signal.throwIfAborted()
  const id = randomUUID()
  const directory = join(workerRoot(ctx), id)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const cwd =
    access === 'worktree'
      ? await workerWorktree(ctx.cwd, directory, args.base ?? 'HEAD', signal)
      : await realpath(ctx.cwd)
  const session = previous
    ? await resumeReadWorker(ctx, previous, cwd, directory)
    : SessionManager.create(cwd, directory)
  const file = session.getSessionFile()
  if (!file) throw new Error('Pi did not allocate a persistent worker session.')
  return { id, access, kind, cwd, session, file, selection, settings }
}

async function startWorker(
  pi: ExtensionAPI,
  args: Static<typeof delegates>,
  ctx: ExtensionContext,
  signal: AbortSignal,
  jobs: Map<string, Job>,
  warnOnOldSettings: () => string
) {
  const { id, access, kind, cwd, session, file, selection, settings } = await prepareWorker(args, ctx, signal, jobs)
  pi.appendEntry(workerEntry, { id, access, kind, file: basename(file) } satisfies WorkerRef)
  const controller = new AbortController()
  const deadline = AbortSignal.timeout(workerDeadlineMs)
  const result = runWorker(
    ctx,
    selection,
    access,
    { cwd, session },
    kind,
    args.brief,
    AbortSignal.any([controller.signal, deadline])
  ).catch(
    (): Outcome => ({
      state: controller.signal.aborted ? 'cancelled' : 'failed',
      text: controller.signal.aborted
        ? 'Worker cancelled.'
        : deadline.aborted
          ? 'Worker timed out.'
          : 'Worker failed to run. Inspect its Pi session or retry with a fresh worker.'
    })
  )
  const job: Job = { controller, result, model: modelId(selection.model) }
  jobs.set(id, job)
  void result.then((outcome) => {
    job.outcome = outcome
    if (ctx.hasUI && !controller.signal.aborted) ctx.ui.notify(`Pstack worker ${id}: ${outcome.state}.`)
  })
  const details = { id, cwd, file, model: modelId(selection.model), effort: selection.effort }
  const notice = selection.notice ? ` ${selection.notice}` : ''
  const old = settings.defaults !== modelDefaultsVersion ? warnOnOldSettings() : ''
  return { ...textResult(`Started ${id} in ${cwd} using ${details.model}:${details.effort}.${notice}${old}`), details }
}

async function waitForJobs(jobs: Job[], signal: AbortSignal | undefined): Promise<Outcome[]> {
  const cancellation =
    signal &&
    addAbortListener(signal, () => {
      for (const job of jobs) job.controller.abort()
    })
  try {
    return await Promise.all(jobs.map((job) => job.result))
  } finally {
    cancellation?.[Symbol.dispose]()
  }
}

export function registerDelegation(pi: ExtensionAPI): void {
  const jobs = new Map<string, Job>()
  const cancelAll = async () => {
    for (const job of jobs.values()) job.controller.abort()
    await Promise.race([
      Promise.all([...jobs.values()].map((job) => job.result)),
      delay(shutdownGraceMs, undefined, { ref: false })
    ])
  }
  pi.on('session_shutdown', cancelAll)
  pi.on('session_tree', cancelAll)
  pi.on('agent_settled', async (event) => {
    if (event.aborted) await cancelAll()
  })
  registerWorkerStart(pi, jobs)
  registerWorkerQueue(pi, jobs)
}

function registerWorkerStart(pi: ExtensionAPI, jobs: Map<string, Job>): void {
  let warned = false
  const warnOnOldSettings = () => {
    if (warned) return ''
    warned = true
    return ' Model settings predate defaults 3. Run /setup-pstack to review them.'
  }
  pi.registerTool({
    name: 'pstack_delegate',
    label: 'Pstack delegate',
    description:
      'Start a Pi worker in the background. Read-only by default. A writable local worktree requires operator approval. Returns a worker ID.',
    parameters: delegates,
    executionMode: 'sequential',
    async execute(_id, args, signal, _update, ctx) {
      if (jobs.size >= maxSessionWorkers || [...jobs.values()].filter(({ outcome }) => !outcome).length >= maxActive) {
        throw new Error('Worker limit reached. Drain active jobs before starting more, or use a new session.')
      }
      const timeout = AbortSignal.timeout(startDeadlineMs)
      return startWorker(pi, args, ctx, signal ? AbortSignal.any([signal, timeout]) : timeout, jobs, warnOnOldSettings)
    }
  })
}

function reportWorkers(refs: WorkerRef[], jobs: Map<string, Job>, directory: string) {
  const lines = refs
    .slice(-maxSessionWorkers)
    .map(
      ({ id, access, file }) =>
        `${id} ${access}: ${jobs.get(id)?.outcome?.state ?? (jobs.has(id) ? 'running' : 'previous session')} (${join(directory, id, file)})`
    )
    .join('\n')
  const bounded = truncateHead(safeDisplay(lines), { maxBytes: 40_000, maxLines: maxSessionWorkers })
  return textResult(
    (bounded.content || 'No workers on this branch.') +
      (bounded.truncated ? '\n[Truncated. Inspect this session branch for the rest.]' : '')
  )
}

function registerWorkerQueue(pi: ExtensionAPI, jobs: Map<string, Job>): void {
  pi.registerTool({
    name: 'pstack_workers',
    label: 'Pstack workers',
    description: 'Report worker IDs on this branch, wait for results, or cancel active workers.',
    parameters: Type.Object(
      {
        action: enumSchema(['list', 'wait', 'cancel'] as const),
        ids: Type.Optional(
          Type.Array(Type.String({ pattern: identifier.source }), {
            minItems: 1,
            maxItems: maxActive,
            uniqueItems: true
          })
        )
      },
      { additionalProperties: false }
    ),
    async execute(_id, { action, ids }, signal, _update, ctx) {
      const refs = workerRefs(ctx)
      if (action === 'list') return reportWorkers(refs, jobs, workerRoot(ctx))
      if (!ids?.length) throw new Error('Provide the worker IDs to wait for or cancel.')
      const selected = ids.map((id) => {
        const job = jobs.get(id)
        if (!job || !refs.some((ref) => ref.id === id))
          throw new Error(`No active-runtime result for ${id} on this branch.`)
        return job
      })
      if (action === 'cancel') for (const job of selected) job.controller.abort()
      const outcomes = await waitForJobs(selected, signal)
      const content = outcomes.map(({ state, text }, index) => `${ids[index]} ${state}:\n${text}`).join('\n\n')
      const bounded = truncateHead(safeDisplay(content), { maxBytes: 40_000, maxLines: 1500 })
      return {
        ...textResult(
          bounded.content +
            (bounded.truncated ? '\n[Truncated. Wait on fewer worker IDs or use the session files.]' : '')
        ),
        details: { jobs: ids.map((id, index) => ({ id, state: outcomes[index]?.state })) }
      }
    }
  })
}
