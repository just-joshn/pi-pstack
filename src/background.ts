import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import { pool } from './lib/pool.ts'
import { errorMessage, isRecord, parseJson } from './lib/validation.ts'
import { artifacts, atomicWrite, fail, hasErrorCode, result, stringEnum } from './support.ts'
import type { BusyPaths } from './worktrees.ts'

export interface BackgroundJob {
  id: string
  run: (signal: AbortSignal) => Promise<unknown>
}

const STATUS_SUFFIX = '.status.json'
const STOP_TIMEOUT_MS = 3_000
const statusFile = (dir: string, id: string) => join(dir, `${id}${STATUS_SUFFIX}`)
const writeStatus = (dir: string, id: string, status: object) =>
  atomicWrite(statusFile(dir, id), JSON.stringify({ ...status, at: new Date().toISOString() }))

interface Registry {
  workers: Map<string, Worker>
  closed: boolean
}

type TerminalStatus = { state: 'done' } | { state: 'failed'; error: string } | { state: 'stopped'; error?: string }
export type ForegroundSettlement = TerminalStatus | { state: 'write-failed'; error: string }
type OnSettled = (id: string, outcome: ForegroundSettlement) => void

class Worker {
  readonly id: string
  readonly dir: string
  readonly fields: object
  readonly controller = new AbortController()
  readonly #completion = Promise.withResolvers<void>()
  readonly completed = this.#completion.promise
  #terminalWrite: Promise<void> | undefined = undefined
  state: 'admitting' | 'queued' | 'running' = 'admitting'

  constructor(id: string, dir: string, fields: object) {
    this.id = id
    this.dir = dir
    this.fields = fields
  }

  release(registry: Registry) {
    if (registry.workers.get(this.id) === this) registry.workers.delete(this.id)
    this.#completion.resolve()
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
      output = await run()
    } catch (error) {
      const state = this.controller.signal.aborted ? 'stopped' : 'failed'
      await this.finish(registry, { state, error: errorMessage(error) }, onSettled)
      throw error
    }
    await this.finish(registry, { state: 'done' }, onSettled)
    return output
  }
}

async function enqueue(registry: Registry, dir: string, ids: readonly string[], fields: object = {}) {
  if (registry.closed) fail('The worker session has shut down')
  if (new Set(ids).size !== ids.length || ids.some((id) => registry.workers.has(id)))
    fail('A worker with the same ID is already active')
  const queue = ids.map((id) => new Worker(id, dir, fields))
  for (const worker of queue) registry.workers.set(worker.id, worker)
  const writes = await Promise.allSettled(ids.map((id) => writeStatus(dir, id, { state: 'queued' })))
  const failure = writes.find((write) => write.status === 'rejected')
  if (failure || registry.closed) {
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
  }
  return queue
}

async function startBackground(registry: Registry, dir: string, jobs: readonly BackgroundJob[], concurrency: number) {
  const queue = await enqueue(
    registry,
    dir,
    jobs.map((job) => job.id)
  )
  const byId = new Map(jobs.map((job) => [job.id, job]))
  const done = pool(queue, concurrency, (worker) =>
    worker.run(registry, () => {
      const job = byId.get(worker.id)
      if (!job) fail(`Missing job for worker ${worker.id}`)
      return job.run(worker.controller.signal)
    })
  )
  return { ids: jobs.map((job) => job.id), done }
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
  const queue = await enqueue(registry, dir, ids, options.fields)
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

export function backgroundWorkers() {
  const registry: Registry = { workers: new Map(), closed: false }
  return {
    start: (dir: string, jobs: readonly BackgroundJob[], concurrency: number) =>
      startBackground(registry, dir, jobs, concurrency),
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
    async stop(id: string) {
      const worker = registry.workers.get(id)
      if (!worker || worker.state === 'admitting') fail(`No queued or running worker ${id} in this session`)
      worker.controller.abort()
      if (worker.state === 'queued') await worker.finish(registry, { state: 'stopped' })
    },
    async stopAll() {
      registry.closed = true
      const stopping = Array.from(registry.workers.values(), (worker) => {
        worker.controller.abort()
        return worker.state === 'queued' ? worker.finish(registry, { state: 'stopped' }) : worker.completed
      })
      if (!stopping.length) return
      const deadline = new AbortController()
      try {
        const completed = await Promise.race([
          Promise.allSettled(stopping),
          delay(STOP_TIMEOUT_MS, undefined, { signal: deadline.signal })
        ])
        if (completed !== undefined) {
          const errors = completed.flatMap((item) => (item.status === 'rejected' ? [item.reason] : []))
          if (errors.length === 1) throw errors[0]
          if (errors.length) throw new AggregateError(errors, 'Could not stop workers')
        }
      } finally {
        deadline.abort()
      }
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

export async function listWorkers(root: string, background: BackgroundWorkers, active: BusyPaths) {
  const batches = (await entries(root)).filter((e) => e.isDirectory())
  const found = await Promise.all(
    batches.map(async (batch) => {
      const dir = join(root, batch.name)
      const listed = await entries(dir)
      const ids = new Set([
        ...listed.filter((e) => e.isDirectory() && e.name.startsWith('worker-')).map((e) => e.name),
        ...listed.flatMap((e) => (e.name.endsWith(STATUS_SUFFIX) ? [e.name.slice(0, -STATUS_SUFFIX.length)] : []))
      ])
      return Promise.all(
        [...ids].map(async (id) => {
          const sessionDir = join(dir, id)
          const record = await readJson(join(sessionDir, 'worker.json'))
          const status = await readJson(statusFile(dir, id))
          const saved = status?.state
          const unsettled = saved === 'queued' || saved === 'running'
          const live = background.state(id) ?? (active.has(sessionDir) ? 'running' : undefined)
          const state = live ?? (unsettled ? 'interrupted' : (saved ?? 'finished'))
          const { model, cwd, readOnly } = record ?? {}
          const error = status?.error
          const activity = await lastActivity(sessionDir)
          const report = typeof status?.report === 'string' ? status.report : join(dir, `${id}.txt`)
          return {
            id,
            state,
            error,
            model,
            cwd,
            readOnly,
            sessionDir,
            report,
            lastActivity: activity
          }
        })
      )
    })
  )
  return found.flat().toSorted((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''))
}

export function registerBackground(pi: ExtensionAPI, background: BackgroundWorkers, active: BusyPaths) {
  pi.on('session_shutdown', () => background.stopAll())
  pi.registerTool({
    name: 'pstack_workers',
    label: 'Pstack workers',
    description:
      "List this session's pstack workers (state queued, running, done, failed, stopped, interrupted (its session closed first) or finished, with the error of a failed one; model; checkout; sessionDir; report; lastActivity, the newest write in its session), or stop a queued or running worker by id.",
    parameters: Type.Object({
      action: stringEnum(['list', 'stop']),
      id: Type.Optional(Type.String())
    }),
    async execute(_id, p, _signal, _update, ctx) {
      if (p.action === 'stop') await background.stop(p.id ?? '')
      return result(await listWorkers(join(artifacts(ctx), 'workers'), background, active))
    }
  })
}
