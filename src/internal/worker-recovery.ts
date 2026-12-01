import { readdir, readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

import { isRecord } from '../lib/validation.ts'
import { fail, hasErrorCode } from './support.ts'
import {
  groupStatus,
  guardStatus,
  guardSupported,
  isToken,
  type Lease,
  leasePath,
  publishReceipt,
  type Receipt,
  receiptPath
} from './worker-lease.mjs'

/** Where one worker's run ended up, as proven by the operating system rather than by a timestamp. */
export type WriterReport =
  | { settled: true; proof: 'receipt'; outcome: Receipt['outcome'] }
  | { settled: true; proof: 'group-gone'; lease: Lease }
  | { settled: true; proof: 'supervisor-status' | 'never-launched' }
  | { settled: false; reason: UnsettledReason; detail: string }
type UnsettledReason = 'guard-live' | 'orphaned' | 'unverified'

/** What a listing or a startup notice shows: the proof or the reason, without the lease behind it. */
export type WriterSummary =
  | {
      settled: true
      proof: 'receipt' | 'group-gone' | 'supervisor-status' | 'never-launched'
      outcome?: Receipt['outcome']
    }
  | { settled: false; reason: UnsettledReason; detail: string }

export const proofText: Record<Extract<WriterSummary, { settled: true }>['proof'], string> = {
  receipt: 'the guard confirmed an empty process group',
  'group-gone': 'the kernel reports its process group empty',
  'supervisor-status': 'its supervisor recorded the exit',
  'never-launched': 'it never started'
}

export interface WriterTarget {
  dir: string
  id: string
  sessionDir: string
  /** The `state` in the worker's saved status file, when one exists. */
  saved: string | undefined
}

/** Process group IDs 0 and 1 mean "mine" and "everything" to kill(2); a persisted value must never reach them. */
const MIN_GROUP = 2
const SETTLE_WAIT_MS = 5000
const POLL_MS = 100
const TERMINAL_STATES: ReadonlySet<string | undefined> = new Set(['done', 'failed', 'stopped'])

const advice: Record<UnsettledReason, string> = {
  'guard-live':
    'Wait for it to settle with pstack_workers action wait; resuming now could run two writers in one checkout.',
  orphaned:
    'Stop that process group, or start a fresh worker with the prior report; resuming now could race the orphan.',
  unverified:
    'Start a fresh worker with the prior report, or confirm that no Pi process still uses its checkout; resuming now could race it.'
}

/** The parsed file, `undefined` when it is absent, or `null` when it is not valid JSON. */
async function readState(path: string): Promise<unknown> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return undefined
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

const startToken = (value: unknown) => (typeof value === 'string' ? value : null)

function parseGroup(value: unknown) {
  if (!isRecord(value) || !Number.isInteger(value.pgid) || Number(value.pgid) < MIN_GROUP) return undefined
  return { pgid: Number(value.pgid), start: startToken(value.start) }
}

function parseLease(value: unknown): Lease | undefined {
  if (!isRecord(value) || value.v !== 1 || !isToken(value.id) || !isToken(value.run)) return undefined
  const { guard, group, state, at } = value
  if ((state !== 'launching' && state !== 'running') || typeof at !== 'string') return undefined
  if (!isRecord(guard) || !Number.isInteger(guard.pid) || Number(guard.pid) < 1) return undefined
  const parsedGroup = group === null ? null : parseGroup(group)
  if (parsedGroup === undefined) return undefined
  return {
    v: 1,
    id: value.id,
    run: value.run,
    state,
    guard: { pid: Number(guard.pid), start: startToken(guard.start) },
    group: parsedGroup,
    at
  }
}

const outcomes: readonly Receipt['outcome'][] = ['exited', 'cancelled', 'supervisor-lost', 'launch-failed', 'recovered']

function parseReceipt(value: unknown): Receipt | undefined {
  if (!isRecord(value) || value.v !== 1 || !isToken(value.id) || !isToken(value.run)) return undefined
  const outcome = outcomes.find((candidate) => candidate === value.outcome)
  const { by, exit, at } = value
  if (!outcome || (by !== 'guard' && by !== 'recovery') || typeof at !== 'string') return undefined
  const parsedExit = isRecord(exit)
    ? {
        code: typeof exit.code === 'number' ? exit.code : null,
        signal: typeof exit.signal === 'string' ? exit.signal : null
      }
    : null
  return { v: 1, id: value.id, run: value.run, outcome, exit: parsedExit, by, at }
}

async function readLease(dir: string, id: string): Promise<Lease | 'invalid' | undefined> {
  const value = await readState(leasePath(dir, id))
  return value === undefined ? undefined : (parseLease(value) ?? 'invalid')
}

async function readReceipt(dir: string, id: string, run: string) {
  const receipt = parseReceipt(await readState(receiptPath(dir, id, run)))
  return receipt?.id === id && receipt.run === run ? receipt : undefined
}

async function hasSession(sessionDir: string) {
  try {
    return (await readdir(sessionDir, { recursive: true })).some((name) => name.endsWith('.jsonl'))
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return false
    throw error
  }
}

async function withoutLease({ sessionDir, saved }: WriterTarget): Promise<WriterReport> {
  if (TERMINAL_STATES.has(saved)) return { settled: true, proof: 'supervisor-status' }
  if (!(await hasSession(sessionDir))) return { settled: true, proof: 'never-launched' }
  const detail = guardSupported()
    ? 'No process-guard record exists for this worker.'
    : 'This OS has no process guard, so the exit of this worker was never recorded.'
  return { settled: false, reason: 'unverified', detail }
}

async function withLease(dir: string, lease: Lease): Promise<WriterReport> {
  const receipt = await readReceipt(dir, lease.id, lease.run)
  if (receipt) return { settled: true, proof: 'receipt', outcome: receipt.outcome }
  const guardAlive = (await guardStatus(lease.guard)) === 'alive'
  if (!lease.group)
    return guardAlive
      ? { settled: false, reason: 'guard-live', detail: `Guard ${lease.guard.pid} is still launching the worker.` }
      : { settled: false, reason: 'unverified', detail: 'The guard stopped before it recorded the worker group.' }
  const { pgid } = lease.group
  if ((await groupStatus(lease.group)) === 'gone') return { settled: true, proof: 'group-gone', lease }
  return guardAlive
    ? { settled: false, reason: 'guard-live', detail: `Guard ${lease.guard.pid} still owns process group ${pgid}.` }
    : { settled: false, reason: 'orphaned', detail: `Process group ${pgid} is still running and its guard is gone.` }
}

/**
 * Reads the proof for a worker's latest run without changing anything. A receipt is the guard's proof that the whole
 * group was empty. Without one, the lease's guard and group are checked against the kernel, comparing start times so a
 * reused process ID is not mistaken for the original.
 */
export async function inspectWriter(target: WriterTarget): Promise<WriterReport> {
  if (!isToken(target.id))
    return { settled: false, reason: 'unverified', detail: 'The worker ID cannot name a process-guard record.' }
  const lease = await readLease(target.dir, target.id)
  if (lease === 'invalid')
    return { settled: false, reason: 'unverified', detail: 'The process-guard record is unreadable.' }
  return lease ? withLease(target.dir, lease) : withoutLease(target)
}

export function summarizeWriter(report: WriterReport): WriterSummary {
  if (!report.settled) return report
  if (report.proof === 'receipt') return { settled: true, proof: 'receipt', outcome: report.outcome }
  return { settled: true, proof: report.proof }
}

/** Persists the group's absence as a receipt so later sessions need not probe again. */
export function recordGroupGone(dir: string, lease: Lease) {
  const receipt: Receipt = {
    v: 1,
    id: lease.id,
    run: lease.run,
    outcome: 'recovered',
    exit: null,
    by: 'recovery',
    at: new Date().toISOString()
  }
  return publishReceipt(dir, receipt)
}

/** Waits one polling interval, rejecting with the caller's own abort reason. */
async function pause(signal: AbortSignal | undefined) {
  try {
    await delay(POLL_MS, undefined, { signal })
  } catch (error) {
    signal?.throwIfAborted()
    throw error
  }
}

interface SettleOptions {
  signal?: AbortSignal | undefined
  /** How long to wait for a guard that is still cancelling its worker; defaults to a few seconds. */
  waitMs?: number
}

/**
 * Settles a worker's writer before anything restarts it. A live guard is given a short, abortable time to finish
 * cancelling; a group that is gone without a receipt is recorded as recovered. Anything else stays unsettled.
 */
export async function settleWriter(target: WriterTarget, options: SettleOptions = {}) {
  const deadline = Date.now() + (options.waitMs ?? SETTLE_WAIT_MS)
  let report = await inspectWriter(target)
  while (!report.settled && report.reason === 'guard-live' && Date.now() < deadline) {
    await pause(options.signal)
    report = await inspectWriter(target)
  }
  if (report.settled && report.proof === 'group-gone') await recordGroupGone(target.dir, report.lease)
  return report
}

/** Refuses to continue unless the previous run's writer is proven gone. */
export async function assertWriterSettled(target: WriterTarget, options: SettleOptions = {}) {
  const report = await settleWriter(target, options)
  if (!report.settled)
    fail(
      `Worker ${target.id} cannot be resumed: its previous writer is not confirmed gone. ${report.detail} ${advice[report.reason]}`
    )
}
