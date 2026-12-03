import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { type Thinking, thinkingLevels } from '../lib/delegate-parameters.ts'
import { atomicWrite } from '../lib/fs.ts'
import { isServerName } from '../lib/mcp-access.ts'
import { pool } from '../lib/pool.ts'
import { hasErrorCode, isRecord, parseJson } from '../lib/validation.ts'
import { inspectWriter, proofText, recordSettlement, summarizeWriter, type WriterTarget } from './worker-recovery.ts'
import type { BusyPaths } from './worktrees.ts'

export const STATUS_SUFFIX = '.status.json'
const RECOVERY_NOTICE_ROWS = 8
const IO_CONCURRENCY = 8

async function mapBounded<T, U>(items: readonly T[], fn: (item: T) => Promise<U>): Promise<U[]> {
  const results = await pool(items, IO_CONCURRENCY, fn)
  return results.map((entry) => {
    if (entry.status === 'rejected') throw new Error(entry.reason)
    return entry.value
  })
}

export interface WorkerRecord {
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

export const isWorkerRecord = (value: unknown): value is WorkerRecord =>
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

export const statusFile = (dir: string, id: string) => join(dir, `${id}${STATUS_SUFFIX}`)
export const writeStatus = (dir: string, id: string, status: object) =>
  atomicWrite(statusFile(dir, id), JSON.stringify({ ...status, at: new Date().toISOString() }))

export async function readJson(path: string) {
  try {
    const value: unknown = parseJson(await readFile(path, 'utf8'), path)
    return isRecord(value) ? value : undefined
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return undefined
    throw error
  }
}

export function writerTarget(
  dir: string,
  id: string,
  sessionDir: string,
  status: Record<string, unknown> | undefined,
  record: Record<string, unknown> | undefined
): WriterTarget {
  const saved = status?.state
  return {
    dir,
    id,
    sessionDir,
    saved: typeof saved === 'string' ? saved : undefined,
    remote: isRecord(record?.remote)
  }
}

export async function loadWriterTarget(id: string, sessionDir: string): Promise<WriterTarget> {
  const dir = dirname(sessionDir)
  const [status, record] = await Promise.all([readJson(statusFile(dir, id)), readJson(join(sessionDir, 'worker.json'))])
  return writerTarget(dir, id, sessionDir, status, record)
}

async function entries(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return []
    throw error
  }
}

async function lastActivity(dir: string) {
  const files = (await entries(dir)).filter((f) => f.isFile())
  const times = await mapBounded(files, async (f) => {
    try {
      return (await stat(join(dir, f.name))).mtimeMs
    } catch (error) {
      if (!hasErrorCode(error, 'ENOENT')) throw error
      return undefined
    }
  })
  const latest = times.reduce<number>((max, time) => Math.max(max, time ?? -Infinity), -Infinity)
  return latest === -Infinity ? null : new Date(latest).toISOString()
}

export const isUnsettled = (state: unknown) => state === 'queued' || state === 'running'

export interface WorkerStateLookup {
  state(id: string): string | undefined
}

async function workerState(dir: string, id: string, background: WorkerStateLookup, active: BusyPaths) {
  const sessionDir = join(dir, id)
  const status = await readJson(statusFile(dir, id))
  const saved = status?.state
  const unsettled = isUnsettled(saved)
  const live = background.state(id) ?? (active.has(sessionDir) ? 'running' : undefined)
  const state = live ?? (unsettled ? 'interrupted' : (saved ?? 'finished'))
  const record = state === 'interrupted' ? await readJson(join(sessionDir, 'worker.json')) : undefined
  const report =
    state !== 'interrupted' ? undefined : await inspectWriter(writerTarget(dir, id, sessionDir, status, record))
  return { dir, id, sessionDir, status, state, unsettled, report, record }
}

async function workerRow(dir: string, id: string, background: WorkerStateLookup, active: BusyPaths) {
  const { sessionDir, status, state, report, record } = await workerState(dir, id, background, active)
  const source = record ?? (await readJson(join(sessionDir, 'worker.json'))) ?? {}
  const writer =
    report ??
    (source.runtime === 'sdk' && (state === 'stopped' || state === 'failed')
      ? await inspectWriter(writerTarget(dir, id, sessionDir, status, source))
      : undefined)
  return {
    id,
    state,
    error: status?.error,
    model: source.model,
    cwd: source.cwd,
    readOnly: source.readOnly,
    role: source.role,
    base: source.base,
    branch: source.branch,
    thinking: source.thinking,
    remote: source.remote,
    sessionDir,
    report: typeof status?.report === 'string' ? status.report : join(dir, `${id}.txt`),
    lastActivity: await lastActivity(sessionDir),
    ...(writer && (state === 'interrupted' || !writer.settled) && { writer: summarizeWriter(writer) })
  }
}

async function eachWorker<T>(root: string, visit: (dir: string, id: string) => Promise<T>) {
  const batches = (await entries(root)).filter((e) => e.isDirectory())
  const found = await mapBounded(batches, async (batch) => {
    const dir = join(root, batch.name)
    const listed = await entries(dir)
    const ids = new Set([
      ...listed.filter((e) => e.isDirectory() && e.name.startsWith('worker-')).map((e) => e.name),
      ...listed.flatMap((e) => (e.name.endsWith(STATUS_SUFFIX) ? [e.name.slice(0, -STATUS_SUFFIX.length)] : []))
    ])
    return mapBounded([...ids], (id) => visit(dir, id))
  })
  return found.flat()
}

export async function findWorker(root: string, id: string, background: WorkerStateLookup, active: BusyPaths) {
  const batches = (await entries(root)).filter((e) => e.isDirectory())
  for (const batch of batches) {
    const dir = join(root, batch.name)
    const listed = await entries(dir)
    const found = listed.some((e) => (e.isDirectory() && e.name === id) || e.name === `${id}${STATUS_SUFFIX}`)
    if (found) return workerRow(dir, id, background, active)
  }
  return undefined
}

export async function listWorkers(root: string, background: WorkerStateLookup, active: BusyPaths) {
  const rows = await eachWorker(root, (dir, id) => workerRow(dir, id, background, active))
  return rows.toSorted((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''))
}

export async function recoverWorkers(root: string, background: WorkerStateLookup, active: BusyPaths) {
  const reported: { id: string; writer: ReturnType<typeof summarizeWriter> }[] = []
  for (const { dir, id, unsettled, report } of await eachWorker(root, (dir, id) =>
    workerState(dir, id, background, active)
  )) {
    if (!report || (report.settled && !unsettled)) continue
    if (report.settled) {
      await recordSettlement(dir, report)
      if (isUnsettled((await readJson(statusFile(dir, id)))?.state))
        await writeStatus(dir, id, { state: 'interrupted', error: 'The supervising session ended first.' })
    }
    reported.push({ id, writer: summarizeWriter(report) })
  }
  return reported
}

export function recoveryNotice(rows: Awaited<ReturnType<typeof recoverWorkers>>) {
  const lines = rows.slice(0, RECOVERY_NOTICE_ROWS).map(({ id, writer }) => {
    if (writer.settled) return `${id}: interrupted; no writer remains (${proofText[writer.proof]}).`
    return `${id}: interrupted; its writer is not confirmed gone (${writer.reason}). ${writer.detail} Resume is blocked.`
  })
  if (rows.length > RECOVERY_NOTICE_ROWS) lines.push(`${rows.length - RECOVERY_NOTICE_ROWS} more in pstack_workers`)
  return `A previous session left ${rows.length} worker${rows.length === 1 ? '' : 's'} unfinished.\n${lines.join('\n')}`
}
