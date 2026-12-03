import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import { pool } from '../lib/pool.ts'
import { errorMessage, isRecord, stringEnum } from '../lib/validation.ts'
import { artifacts, fail, notifier, result } from './support.ts'
import { assertWriterSettled, settleWriter } from './worker-recovery.ts'
import {
  findWorker,
  listWorkers,
  loadWriterTarget,
  recoverWorkers,
  recoveryNotice,
  writeStatus
} from './worker-store.ts'
import type { BusyPaths } from './worktrees.ts'

export { listWorkers }

export interface BackgroundJob<T = unknown> {
  id: string
  run: (signal: AbortSignal) => Promise<T>
}

export const workerBatchEntry = 'pstack.worker'
const STOP_TIMEOUT_MS = 3_000
const WRITER_WAIT_MS = 15_000

interface Registry {
  workers: Map<string, Worker>
  admission: 'open' | 'paused' | 'closed'
  refresh?: (() => void) | undefined
}

type TerminalStatus = { state: 'done' } | { state: 'failed'; error: string } | { state: 'stopped'; error?: string }
export type ForegroundSettlement = TerminalStatus | { state: 'write-failed'; error: string }
type OnSettled = (id: string, outcome: ForegroundSettlement) => void

class Worker {
  readonly id: string
  readonly dir: string
  readonly fields: object
  readonly background: boolean
  readonly controller = new AbortController()
  readonly #completion = Promise.withResolvers<void>()
  readonly completed = this.#completion.promise
  #terminalWrite: Promise<void> | undefined = undefined
  state: 'admitting' | 'queued' | 'running' = 'admitting'

  constructor(id: string, dir: string, fields: object, background: boolean) {
    this.id = id
    this.dir = dir
    this.fields = fields
    this.background = background
  }

  release(registry: Registry) {
    if (registry.workers.get(this.id) === this) registry.workers.delete(this.id)
    this.#completion.resolve()
    registry.refresh?.()
  }

  finish(registry: Registry, status: TerminalStatus, onSettled?: OnSettled) {
    this.#terminalWrite ??= writeStatus(this.dir, this.id, { ...status, ...this.fields }).finally(() =>
      this.release(registry)
    )
    if (!onSettled) return this.#terminalWrite
    return this.#terminalWrite.then(
      () => onSettled(this.id, status),
      (error: unknown) => {
        onSettled(this.id, { state: 'write-failed', error: errorMessage(error) })
        throw error
      }
    )
  }

  async run<T>(registry: Registry, run: () => Promise<T>, onSettled?: OnSettled) {
    let output: T
    try {
      if (this.controller.signal.aborted) fail(`Worker ${this.id} was stopped before it started`)
      this.state = 'running'
      registry.refresh?.()
      output = await run()
      this.controller.signal.throwIfAborted()
    } catch (error) {
      const state = this.controller.signal.aborted ? 'stopped' : 'failed'
      await this.finish(registry, { state, error: errorMessage(error) }, onSettled)
      throw error
    }
    await this.finish(registry, { state: 'done' }, onSettled)
    return output
  }
}

async function enqueue(registry: Registry, dir: string, ids: readonly string[], fields: object, background = false) {
  if (registry.admission === 'closed') fail('The worker session has shut down')
  if (registry.admission !== 'open') fail('The worker session is pausing')
  if (new Set(ids).size !== ids.length || ids.some((id) => registry.workers.has(id)))
    fail('A worker with the same ID is already active')
  const queue = ids.map((id) => new Worker(id, dir, fields, background))
  for (const worker of queue) registry.workers.set(worker.id, worker)
  const writes = await Promise.allSettled(ids.map((id) => writeStatus(dir, id, { state: 'queued' })))
  const failure = writes.find((write) => write.status === 'rejected')
  if (failure || registry.admission !== 'open' || queue.some((worker) => worker.controller.signal.aborted)) {
    const cleanup = await Promise.allSettled(
      queue.map((worker, i) => {
        worker.controller.abort()
        if (writes[i]?.status === 'fulfilled') return worker.finish(registry, { state: 'stopped' })
        return worker.release(registry)
      })
    )
    const errors = [...writes, ...cleanup].flatMap((write) => (write.status === 'rejected' ? [write.reason] : []))
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, 'Could not queue workers')
    fail('The worker session has shut down or paused during admission')
  }
  for (const worker of queue) worker.state = 'queued'
  registry.refresh?.()
  return queue
}

async function publishAdmissionOrStopQueue(
  registry: Registry,
  queue: readonly Worker[],
  onAdmitted: (() => void) | undefined
) {
  try {
    onAdmitted?.()
  } catch (error) {
    const cleanup = await Promise.allSettled(
      queue.map((worker) => {
        worker.controller.abort()
        return worker.finish(registry, { state: 'stopped', error: errorMessage(error) })
      })
    )
    const failures = cleanup.flatMap((write) => (write.status === 'rejected' ? [write.reason] : []))
    if (failures.length) throw new AggregateError([error, ...failures], 'Could not announce workers or settle them')
    throw error
  }
}

async function startBackground<T>(
  registry: Registry,
  dir: string,
  jobs: readonly BackgroundJob<T>[],
  concurrency: number,
  onAdmitted?: () => void
) {
  const queue = await enqueue(
    registry,
    dir,
    jobs.map((job) => job.id),
    {},
    true
  )
  await publishAdmissionOrStopQueue(registry, queue, onAdmitted)
  const byId = new Map(jobs.map((job) => [job.id, job]))
  const done = pool(queue, concurrency, (worker) =>
    worker.run(registry, () => {
      const job = byId.get(worker.id)
      if (!job) fail(`Missing job for worker ${worker.id}`)
      return job.run(worker.controller.signal)
    })
  )
  return {
    ids: jobs.map((job) => job.id),
    done,
    aborted: (id: string) => queue.find((worker) => worker.id === id)?.controller.signal.aborted === true,
    sessionClosed: () => registry.admission === 'closed',
    canNotify: () => registry.admission === 'open' && queue.some((worker) => !worker.controller.signal.aborted)
  }
}

interface ForegroundOptions {
  signal?: AbortSignal | undefined
  fields?: object
  onAdmitted?: (() => void) | undefined
  onSettled?: OnSettled | undefined
}

async function runForeground<T>(
  registry: Registry,
  dir: string,
  ids: readonly string[],
  concurrency: number,
  run: (id: string, stop: AbortSignal) => Promise<T>,
  options: ForegroundOptions
) {
  const queue = await enqueue(registry, dir, ids, options.fields ?? {})
  await publishAdmissionOrStopQueue(registry, queue, options.onAdmitted)
  const abortQueue = () => {
    for (const { controller } of queue) controller.abort()
  }
  if (options.signal?.aborted) abortQueue()
  else options.signal?.addEventListener('abort', abortQueue, { once: true })
  try {
    return await pool(queue, concurrency, (worker) =>
      worker.run(registry, () => run(worker.id, worker.controller.signal), options.onSettled)
    )
  } finally {
    options.signal?.removeEventListener('abort', abortQueue)
  }
}

async function cancelWorkers(registry: Registry, matches: (worker: Worker) => boolean) {
  const stopping: Promise<void>[] = []
  for (const worker of registry.workers.values()) {
    if (!matches(worker)) continue
    worker.controller.abort()
    stopping.push(worker.state === 'queued' ? worker.finish(registry, { state: 'stopped' }) : worker.completed)
  }
  if (!stopping.length) return true
  const deadline = new AbortController()
  try {
    const completed = await Promise.race([
      Promise.allSettled(stopping),
      delay(STOP_TIMEOUT_MS, undefined, { signal: deadline.signal })
    ])
    if (!completed) return false
    const errors = completed.flatMap((item) => (item.status === 'rejected' ? [item.reason] : []))
    if (errors.length === 1) throw errors[0]
    if (errors.length) throw new AggregateError(errors, 'Could not stop workers')
    return true
  } finally {
    deadline.abort()
  }
}

export function activeWorkerBatches(ctx: ExtensionContext) {
  const batches = new Set<string>()
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== 'custom' || entry.customType !== workerBatchEntry) continue
    if (isRecord(entry.data) && typeof entry.data.dir === 'string') batches.add(entry.data.dir)
  }
  return batches
}

async function waitForWorker(worker: Worker | undefined, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!worker) return
  const cancellation = Promise.withResolvers<never>()
  const abort = () => cancellation.reject(signal?.reason)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    await Promise.race([worker.completed, cancellation.promise])
  } finally {
    signal?.removeEventListener('abort', abort)
  }
}

function workerSummary(registry: Registry) {
  return Array.from(registry.workers.values())
    .filter((worker) => worker.state !== 'admitting')
    .map(({ id, state }) => ({ id, state }))
}

function workerWidgetRefresher(registry: Registry, ctx: ExtensionContext): (() => void) | undefined {
  if (!ctx.hasUI || ctx.mode !== 'tui') return undefined
  const limit = 8
  return () => {
    const active = workerSummary(registry)
    const rows = active.slice(0, limit).map(({ id, state }) => `${id} ${state}`)
    if (active.length > limit) rows.push(`${active.length - limit} more workers in pstack_workers`)
    ctx.ui.setWidget('pstack-workers', rows.length ? rows : undefined)
  }
}

async function checkWriterSettled(id: string, sessionDir: string, signal?: AbortSignal) {
  await assertWriterSettled(await loadWriterTarget(id, sessionDir), { signal })
}

export function backgroundWorkers() {
  const registry: Registry = { workers: new Map(), admission: 'open' }
  let pausing: Promise<boolean> | undefined
  return {
    start: <T>(dir: string, jobs: readonly BackgroundJob<T>[], concurrency: number, onAdmitted?: () => void) =>
      startBackground(registry, dir, jobs, concurrency, onAdmitted),
    foreground: <T>(
      dir: string,
      ids: readonly string[],
      concurrency: number,
      run: (id: string, stop: AbortSignal) => Promise<T>,
      options: ForegroundOptions = {}
    ) => runForeground(registry, dir, ids, concurrency, run, options),
    state(id: string) {
      const state = registry.workers.get(id)?.state
      return state === 'admitting' ? undefined : state
    },
    summary: () => workerSummary(registry),
    attachWidget(ctx: ExtensionContext) {
      const refresh = workerWidgetRefresher(registry, ctx)
      if (!refresh) return
      registry.refresh = refresh
      refresh()
    },
    wait: (id: string, signal?: AbortSignal) => waitForWorker(registry.workers.get(id), signal),
    writerSettled: checkWriterSettled,
    async stop(id: string) {
      const worker = registry.workers.get(id)
      if (!worker || worker.state === 'admitting') fail(`No queued or running worker ${id} in this session`)
      worker.controller.abort()
      if (worker.state === 'queued') await worker.finish(registry, { state: 'stopped' })
    },
    pause() {
      if (registry.admission === 'closed') return Promise.resolve(false)
      registry.admission = 'paused'
      pausing ??= cancelWorkers(registry, () => true).finally(() => {
        if (registry.admission === 'paused') registry.admission = 'open'
        pausing = undefined
      })
      return pausing
    },
    async stopAll() {
      registry.admission = 'closed'
      registry.refresh = undefined
      await cancelWorkers(registry, () => true)
    },
    stopOffBranch(batches: ReadonlySet<string>) {
      return cancelWorkers(registry, (worker) => worker.background && !batches.has(worker.dir))
    }
  }
}
export type BackgroundWorkers = ReturnType<typeof backgroundWorkers>

export function registerBackground(pi: ExtensionAPI, background: BackgroundWorkers, active: BusyPaths) {
  const notify = notifier(pi)
  pi.on('session_start', async (_event, ctx) => {
    background.attachWidget(ctx)
    try {
      const rows = await recoverWorkers(join(artifacts(ctx), 'workers'), background, active)
      if (rows.length) notify(ctx, recoveryNotice(rows))
    } catch (error) {
      notify(ctx, `Could not reconcile earlier workers: ${errorMessage(error)}`)
    }
  })
  pi.on('session_shutdown', () => background.stopAll())
  pi.on('session_tree', async (_event, ctx) => {
    if (!(await background.stopOffBranch(activeWorkerBatches(ctx))) && ctx.hasUI)
      ctx.ui.notify('Some workers on the previous branch have not confirmed cancellation.', 'warning')
  })
  pi.registerTool({
    name: 'pstack_workers',
    label: 'Pstack workers',
    description:
      'List session workers and their status, model, checkout, session and report. Use wait with a worker id to retrieve its status and report path after it settles, or stop with an id to cancel an active worker. Interrupted means its supervisor was lost; its writer field says whether the worker process is proven gone (a guard receipt or an empty process group) or may still be running, in which case resuming it is refused.',
    parameters: Type.Object({
      action: stringEnum(['list', 'stop', 'wait']),
      id: Type.Optional(Type.String({ maxLength: 64 }))
    }),
    async execute(_id, p, signal, _update, ctx) {
      if (p.action === 'stop') await background.stop(p.id ?? '')
      if (p.action === 'wait') {
        if (!p.id) fail('Worker id is required to wait')
        const id = p.id
        await background.wait(id, signal)
        const root = join(artifacts(ctx), 'workers')
        const find = () => findWorker(root, id, background, active)
        const row = await find()
        if (!row) fail(`No recorded worker ${p.id} in this session`)
        if (row.writer && !row.writer.settled && row.writer.reason === 'guard-live') {
          await settleWriter(await loadWriterTarget(row.id, row.sessionDir), { signal, waitMs: WRITER_WAIT_MS })
          return result((await find()) ?? row)
        }
        return result(row)
      }
      return result(await listWorkers(join(artifacts(ctx), 'workers'), background, active))
    }
  })
}
