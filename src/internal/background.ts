import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import { pool } from '../lib/pool.ts'
import { errorMessage, isRecord, parseJson } from '../lib/validation.ts'
import { artifacts, atomicWrite, fail, hasErrorCode, notifier, result, stringEnum } from './support.ts'
import {
  assertWriterSettled,
  inspectWriter,
  proofText,
  recordGroupGone,
  settleWriter,
  summarizeWriter
} from './worker-recovery.ts'
import type { BusyPaths } from './worktrees.ts'

export interface BackgroundJob<T = unknown> {
  id: string
  run: (signal: AbortSignal) => Promise<T>
}

export const workerBatchEntry = 'pstack.worker'
const STATUS_SUFFIX = '.status.json'
const STOP_TIMEOUT_MS = 3_000
const WRITER_WAIT_MS = 15_000
const RECOVERY_NOTICE_ROWS = 8
const statusFile = (dir: string, id: string) => join(dir, `${id}${STATUS_SUFFIX}`)
const writeStatus = (dir: string, id: string, status: object) =>
  atomicWrite(statusFile(dir, id), JSON.stringify({ ...status, at: new Date().toISOString() }))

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
  } else {
    for (const worker of queue) worker.state = 'queued'
    registry.refresh?.()
  }
  return queue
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
  onAdmitted?.()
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
    canNotify: () => registry.admission === 'open' && queue.some((worker) => !worker.controller.signal.aborted)
  }
}

interface ForegroundOptions {
  signal?: AbortSignal | undefined
  fields?: object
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
  const dir = dirname(sessionDir)
  const [status, record] = await Promise.all([readJson(statusFile(dir, id)), readJson(join(sessionDir, 'worker.json'))])
  const saved = status?.state
  await assertWriterSettled(
    {
      dir,
      id,
      sessionDir,
      saved: typeof saved === 'string' ? saved : undefined,
      remote: isRecord(record?.remote)
    },
    { signal }
  )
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
    writerSettled: (id: string, sessionDir: string, signal?: AbortSignal) => checkWriterSettled(id, sessionDir, signal),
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

async function entries(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return []
    throw error
  }
}
async function lastActivity(dir: string) {
  const files = await entries(dir)
  const times = await Promise.all(
    files
      .filter((f) => f.isFile())
      .map(async (f) => {
        try {
          return (await stat(join(dir, f.name))).mtimeMs
        } catch (error) {
          if (!hasErrorCode(error, 'ENOENT')) throw error
          return undefined
        }
      })
  )
  const latest = times.reduce<number>((max, time) => Math.max(max, time ?? -Infinity), -Infinity)
  return latest === -Infinity ? null : new Date(latest).toISOString()
}
async function readJson(path: string) {
  try {
    const value: unknown = parseJson(await readFile(path, 'utf8'), path)
    return isRecord(value) ? value : undefined
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return undefined
    throw error
  }
}

const isUnsettled = (state: unknown) => state === 'queued' || state === 'running'

async function workerState(dir: string, id: string, background: BackgroundWorkers, active: BusyPaths) {
  const sessionDir = join(dir, id)
  const status = await readJson(statusFile(dir, id))
  const saved = status?.state
  const unsettled = isUnsettled(saved)
  const live = background.state(id) ?? (active.has(sessionDir) ? 'running' : undefined)
  const state = live ?? (unsettled ? 'interrupted' : (saved ?? 'finished'))
  const record = state === 'interrupted' ? await readJson(join(sessionDir, 'worker.json')) : undefined
  const report =
    state !== 'interrupted'
      ? undefined
      : await inspectWriter({
          dir,
          id,
          sessionDir,
          saved: typeof saved === 'string' ? saved : undefined,
          remote: isRecord(record?.remote)
        })
  return { dir, id, sessionDir, status, state, unsettled, report, record }
}

async function workerRow(dir: string, id: string, background: BackgroundWorkers, active: BusyPaths) {
  const { sessionDir, status, state, report, record } = await workerState(dir, id, background, active)
  const { model, cwd, readOnly, role, base, branch, thinking, remote } =
    record ?? (await readJson(join(sessionDir, 'worker.json'))) ?? {}
  return {
    id,
    state,
    error: status?.error,
    model,
    cwd,
    readOnly,
    role,
    base,
    branch,
    thinking,
    remote,
    sessionDir,
    report: typeof status?.report === 'string' ? status.report : join(dir, `${id}.txt`),
    lastActivity: await lastActivity(sessionDir),
    ...(report && { writer: summarizeWriter(report) })
  }
}

async function eachWorker<T>(root: string, visit: (dir: string, id: string) => Promise<T>) {
  const batches = (await entries(root)).filter((e) => e.isDirectory())
  const found = await Promise.all(
    batches.map(async (batch) => {
      const dir = join(root, batch.name)
      const listed = await entries(dir)
      const ids = new Set([
        ...listed.filter((e) => e.isDirectory() && e.name.startsWith('worker-')).map((e) => e.name),
        ...listed.flatMap((e) => (e.name.endsWith(STATUS_SUFFIX) ? [e.name.slice(0, -STATUS_SUFFIX.length)] : []))
      ])
      return Promise.all([...ids].map((id) => visit(dir, id)))
    })
  )
  return found.flat()
}

async function findWorker(root: string, id: string, background: BackgroundWorkers, active: BusyPaths) {
  const batches = (await entries(root)).filter((e) => e.isDirectory())
  for (const batch of batches) {
    const dir = join(root, batch.name)
    const listed = await entries(dir)
    const found = listed.some((e) => (e.isDirectory() && e.name === id) || e.name === `${id}${STATUS_SUFFIX}`)
    if (found) return workerRow(dir, id, background, active)
  }
  return undefined
}

export async function listWorkers(root: string, background: BackgroundWorkers, active: BusyPaths) {
  const rows = await eachWorker(root, (dir, id) => workerRow(dir, id, background, active))
  return rows.toSorted((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''))
}

async function recoverWorkers(root: string, background: BackgroundWorkers, active: BusyPaths) {
  const reported: { id: string; writer: ReturnType<typeof summarizeWriter> }[] = []
  for (const { dir, id, unsettled, report } of await eachWorker(root, (dir, id) =>
    workerState(dir, id, background, active)
  )) {
    if (!report) continue
    if (!report.settled) reported.push({ id, writer: summarizeWriter(report) })
    else if (unsettled) {
      if (report.proof === 'group-gone') await recordGroupGone(dir, report.lease)
      if (isUnsettled((await readJson(statusFile(dir, id)))?.state))
        await writeStatus(dir, id, { state: 'interrupted', error: 'The supervising session ended first.' })
      reported.push({ id, writer: summarizeWriter(report) })
    }
  }
  return reported
}

function recoveryNotice(rows: Awaited<ReturnType<typeof recoverWorkers>>) {
  const lines = rows.slice(0, RECOVERY_NOTICE_ROWS).map(({ id, writer }) => {
    if (writer.settled) return `${id}: interrupted; no writer remains (${proofText[writer.proof]}).`
    return `${id}: interrupted; its writer is not confirmed gone (${writer.reason}). ${writer.detail} Resume is blocked.`
  })
  if (rows.length > RECOVERY_NOTICE_ROWS) lines.push(`${rows.length - RECOVERY_NOTICE_ROWS} more in pstack_workers`)
  return `A previous session left ${rows.length} worker${rows.length === 1 ? '' : 's'} unfinished.\n${lines.join('\n')}`
}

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
        await background.wait(p.id, signal)
        const root = join(artifacts(ctx), 'workers')
        const find = () => findWorker(root, p.id ?? '', background, active)
        const row = await find()
        if (!row) fail(`No recorded worker ${p.id} in this session`)
        if (row.writer && !row.writer.settled && row.writer.reason === 'guard-live') {
          const saved = typeof row.state === 'string' ? row.state : undefined
          const target = { dir: dirname(row.sessionDir), id: row.id, sessionDir: row.sessionDir, saved }
          await settleWriter(target, { signal, waitMs: WRITER_WAIT_MS })
          return result((await find()) ?? row)
        }
        return result(row)
      }
      return result(await listWorkers(join(artifacts(ctx), 'workers'), background, active))
    }
  })
}
