import { randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { mkdir, realpath, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { type ExtensionAPI, type ExtensionContext, SessionManager, truncateHead } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'
import {
  availableModels,
  modelDefaultsVersion,
  modelId,
  readModels,
  requestModel,
  roles,
  selectModel
} from './models.ts'
import { type Outcome, runWorker, workerWorktree, worktreeSource } from './worker-session.ts'
import {
  accessModes,
  kinds,
  type StoredWorkerRef,
  transcriptLocator,
  type WorkerRef,
  workerEntry,
  workerIdPattern,
  workerRefs,
  workerRoot
} from './worker-refs.ts'
import { enumSchema, safeDisplay, textResult } from './workflow.ts'

const maxActive = 6
const maxSessionWorkers = 64
const workerDeadlineMs = 900_000
const startDeadlineMs = 150_000
const shutdownGraceMs = 3000
const delegates = Type.Object(
  {
    brief: Type.String({ minLength: 1, maxLength: 16_000 }),
    role: enumSchema(roles),
    model: Type.Optional(
      Type.String({
        minLength: 3,
        maxLength: 200,
        description:
          'A catalog model for this job, as provider/model-id or provider/model-id:effort. Defaults to the role.'
      })
    ),
    seat: Type.Optional(Type.Integer({ minimum: 1, maximum: 12, description: 'One-based position in a panel.' })),
    adjustment: Type.Optional(
      Type.Integer({ minimum: -4, maximum: 1, description: 'Effort steps. Ignored for panels.' })
    ),
    kind: Type.Optional(enumSchema(kinds)),
    access: Type.Optional(enumSchema(accessModes)),
    base: Type.Optional(Type.String({ pattern: '^(?:[a-f0-9]{40}|[a-f0-9]{64})$' })),
    resume: Type.Optional(Type.String({ pattern: workerIdPattern.source }))
  },
  { additionalProperties: false }
)

interface Job {
  controller: AbortController
  result: Promise<Outcome>
  model: string
  outcome?: Outcome
  /** A wait or cancel collected this result, so it must not also wake the parent. */
  awaited?: boolean
  /** Finished while nobody was waiting. The parent hears about it once its turn settles. */
  unreported?: boolean
}

function outcomeText(entries: [id: string, outcome: Outcome][], hint: string): string {
  const content = entries.map(([id, { state, text }]) => `${id} ${state}:\n${text}`).join('\n\n')
  const bounded = truncateHead(safeDisplay(content), { maxBytes: 40_000, maxLines: 1500 })
  return bounded.content + (bounded.truncated ? `\n[Truncated. ${hint}]` : '')
}

async function resumeReadWorker(
  ctx: ExtensionContext,
  ref: WorkerRef,
  cwd: string,
  destination: string,
  signal: AbortSignal
): Promise<SessionManager> {
  const path = await transcriptLocator(ctx, signal)(ref)
  signal.throwIfAborted()
  if (!path) throw new Error('The worker transcript is not reachable from this session or its clone and fork parents.')
  return SessionManager.forkFrom(path, cwd, destination)
}

async function approveWorktree(ctx: ExtensionContext, signal: AbortSignal): Promise<void> {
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
  const catalog = availableModels(ctx).filter((model) => !rejected.has(modelId(model)))
  const roleSelection = selectModel(
    settings,
    catalog,
    ctx.model,
    ctx.thinkingLevel ?? 'off',
    args.role,
    (args.seat ?? 1) - 1,
    args.adjustment ?? 0
  )
  const selection = args.model ? requestModel(args.model, args.role, roleSelection, catalog, ctx.model) : roleSelection
  if (rejected.has(modelId(selection.model))) {
    throw new Error(
      'No fallback delegate model remains after provider rejection. Choose another model in /setup-pstack.'
    )
  }
  if (access === 'worktree' && (!ctx.hasUI || !ctx.isProjectTrusted()))
    throw new Error('Writable delegation requires a trusted project and an operator dialog.')
  const source = access === 'worktree' ? await worktreeSource(ctx.cwd, args.base ?? 'HEAD', signal) : undefined
  if (source) await approveWorktree(ctx, signal)
  signal.throwIfAborted()
  const id = randomUUID()
  const parentSession = ctx.sessionManager.getSessionId()
  const directory = join(workerRoot(ctx.cwd, parentSession), id)
  const created = await mkdir(directory, { recursive: true, mode: 0o700 })
  try {
    const cwd = source ? await workerWorktree(ctx.cwd, directory, source, signal) : await realpath(ctx.cwd)
    const session = previous
      ? await resumeReadWorker(ctx, previous, cwd, directory, signal)
      : SessionManager.create(cwd, directory)
    const file = session.getSessionFile()
    if (!file) throw new Error('Pi did not allocate a persistent worker session.')
    return { id, access, kind, cwd, session, parentSession, file, selection, settings }
  } catch (error) {
    await rm(created ?? directory, { recursive: true, force: true })
    throw error
  }
}

async function startWorker(
  pi: ExtensionAPI,
  args: Static<typeof delegates>,
  ctx: ExtensionContext,
  signal: AbortSignal,
  jobs: Map<string, Job>,
  warnOnOldSettings: () => string,
  closed: () => boolean,
  report: () => void
) {
  const { id, access, kind, cwd, session, parentSession, file, selection, settings } = await prepareWorker(
    args,
    ctx,
    signal,
    jobs
  )
  pi.appendEntry(workerEntry, {
    id,
    access,
    kind,
    file: basename(file),
    session: parentSession
  } satisfies StoredWorkerRef)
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
    if (closed()) return
    if (ctx.hasUI) ctx.ui.notify(`Pstack worker ${id}: ${outcome.state}.`)
    if (job.awaited) return
    job.unreported = true
    if (ctx.isIdle()) report()
  })
  const details = { id, cwd, file, model: modelId(selection.model), effort: selection.effort }
  const notice = selection.notice ? ` ${selection.notice}` : ''
  const old = settings.defaults !== modelDefaultsVersion ? warnOnOldSettings() : ''
  return { ...textResult(`Started ${id} in ${cwd} using ${details.model}:${details.effort}.${notice}${old}`), details }
}

async function waitForJobs(jobs: Job[], signal: AbortSignal | undefined): Promise<Outcome[]> {
  const stopped = Promise.withResolvers<never>()
  const listener = signal && addAbortListener(signal, () => stopped.reject(signal.reason))
  try {
    return await Promise.race([Promise.all(jobs.map((job) => job.result)), stopped.promise])
  } finally {
    listener?.[Symbol.dispose]()
  }
}

// Workers are background jobs, as in Claude Code: interrupting a turn or moving in /tree leaves them running.
// Only an explicit cancel, the deadline, or the end of the Pi session stops them.
export function registerDelegation(pi: ExtensionAPI): void {
  const jobs = new Map<string, Job>()
  let closed = false
  pi.on('session_shutdown', async (_event, ctx) => {
    closed = true
    const active = [...jobs.values()].filter(({ outcome }) => !outcome)
    if (active.length && ctx.hasUI)
      ctx.ui.notify(`Pstack is cancelling ${active.length} running worker(s) as the session ends.`)
    for (const job of active) job.controller.abort()
    await Promise.race([
      Promise.all(active.map((job) => job.result)),
      delay(shutdownGraceMs, undefined, { ref: false })
    ])
  })
  // As in Claude Code, a background worker that nobody collected reports back to the parent when it is idle. A
  // fan-out starts each worker before it waits, so a result collected by a wait in the same turn never wakes it.
  const report = () => {
    const finished = [...jobs].filter(([, job]) => job.unreported && !job.awaited)
    for (const [, job] of jobs) job.unreported = false
    if (closed || !finished.length) return
    pi.sendMessage(
      {
        customType: 'pstack.worker',
        content: `Background pstack worker finished. ${outcomeText(
          finished.map(([id, job]) => [id, job.outcome ?? { state: 'failed', text: 'No result.' }]),
          'Use the worker session files.'
        )}`,
        display: true
      },
      { triggerTurn: true }
    )
  }
  pi.on('agent_settled', report)
  registerWorkerStart(pi, jobs, () => closed, report)
  registerWorkerQueue(pi, jobs)
}

function registerWorkerStart(
  pi: ExtensionAPI,
  jobs: Map<string, Job>,
  closed: () => boolean,
  report: () => void
): void {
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
      const start = signal ? AbortSignal.any([signal, timeout]) : timeout
      return startWorker(pi, args, ctx, start, jobs, warnOnOldSettings, closed, report)
    }
  })
}

async function reportWorkers(ctx: ExtensionContext, jobs: Map<string, Job>, signal?: AbortSignal) {
  const locate = transcriptLocator(ctx, signal)
  const rows = []
  for (const ref of workerRefs(ctx).slice(-maxSessionWorkers)) {
    const state = jobs.get(ref.id)?.outcome?.state ?? (jobs.has(ref.id) ? 'running' : 'previous session')
    const path = await locate(ref).catch(() => undefined)
    signal?.throwIfAborted()
    rows.push(`${ref.id} ${ref.access}: ${state} (${path ?? 'transcript unavailable'})`)
  }
  const lines = rows.join('\n')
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
          Type.Array(Type.String({ pattern: workerIdPattern.source }), {
            minItems: 1,
            maxItems: maxActive,
            uniqueItems: true
          })
        )
      },
      { additionalProperties: false }
    ),
    async execute(_id, { action, ids }, signal, _update, ctx) {
      if (action === 'list') return reportWorkers(ctx, jobs, signal)
      if (!ids?.length) throw new Error('Provide the worker IDs to wait for or cancel.')
      const refs = workerRefs(ctx)
      const selected = ids.map((id) => {
        const job = jobs.get(id)
        if (!job || !refs.some((ref) => ref.id === id))
          throw new Error(`No active-runtime result for ${id} on this branch.`)
        return job
      })
      for (const job of selected) job.awaited = true
      if (action === 'cancel') for (const job of selected) job.controller.abort()
      // An interrupted wait hands unfinished workers back to the background, where they report when they end.
      const outcomes = await waitForJobs(selected, signal).catch((error: unknown) => {
        for (const job of selected) job.awaited = job.outcome !== undefined
        throw error
      })
      return {
        ...textResult(
          outcomeText(
            outcomes.map((outcome, index) => [ids[index] ?? '', outcome]),
            'Wait on fewer worker IDs or use the session files.'
          )
        ),
        details: { jobs: ids.map((id, index) => ({ id, state: outcomes[index]?.state })) }
      }
    }
  })
}
