import { readdir, readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

import { hasErrorCode, isRecord } from '../lib/validation.ts'
import { fail } from './support.ts'
import {
  type Claim,
  FIRST_SIGNALLABLE_GROUP,
  groupStatus,
  guardStatus,
  guardSupported,
  isToken,
  latestClaim,
  type Lease,
  leasePath,
  publishReceipt,
  readFault,
  readReceipt,
  type Receipt
} from './worker-lease.mjs'

export type WriterReport =
  | { settled: true; proof: 'receipt'; outcome: Receipt['outcome'] }
  | { settled: true; proof: 'group-gone'; lease: Lease }
  | { settled: true; proof: 'supervisor-status' | 'never-launched' }
  | { settled: false; reason: UnsettledReason; detail: string }
type UnsettledReason = 'guard-live' | 'orphaned' | 'unverified'

export type WriterSummary =
  | {
      settled: true
      proof: 'receipt' | 'group-gone' | 'supervisor-status' | 'never-launched'
      outcome?: Receipt['outcome']
    }
  | { settled: false; reason: UnsettledReason; detail: string }

export const proofText: Record<Extract<WriterSummary, { settled: true }>['proof'], string> = {
  receipt: 'the previous writer has a release receipt',
  'group-gone': 'the kernel reports its process group empty',
  'supervisor-status': 'its supervisor recorded the exit',
  'never-launched': 'it never started'
}

export interface WriterTarget {
  dir: string
  id: string
  sessionDir: string
  saved: string | undefined
  remote?: boolean | undefined
}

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
  if (!isRecord(value) || !Number.isInteger(value.pgid) || Number(value.pgid) < FIRST_SIGNALLABLE_GROUP)
    return undefined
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

async function readLease(dir: string, id: string, run?: string): Promise<Lease | 'invalid' | undefined> {
  const value = await readState(leasePath(dir, id, run))
  if (value === undefined) return undefined
  const lease = parseLease(value)
  return lease?.id === id && (run === undefined || lease.run === run) ? lease : 'invalid'
}

async function hasSession(sessionDir: string) {
  try {
    return (await readdir(sessionDir, { recursive: true })).some((name) => name.endsWith('.jsonl'))
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return false
    throw error
  }
}

async function withoutLease({ sessionDir, saved, remote }: WriterTarget): Promise<WriterReport> {
  if (TERMINAL_STATES.has(saved)) return { settled: true, proof: 'supervisor-status' }
  if (remote)
    return {
      settled: false,
      reason: 'unverified',
      detail: 'The remote host has not reported worker shutdown.'
    }
  if (!(await hasSession(sessionDir))) return { settled: true, proof: 'never-launched' }
  const detail = guardSupported()
    ? 'No process-guard record exists for this worker.'
    : 'This OS has no process guard, so the exit of this worker was never recorded.'
  return { settled: false, reason: 'unverified', detail }
}

const UNREADABLE_RECORD = {
  settled: false,
  reason: 'unverified',
  detail: 'The process-guard record is unreadable.'
} as const

async function withLease(dir: string, lease: Lease): Promise<WriterReport> {
  const receipt = await readReceipt(dir, lease.id, lease.run)
  if (receipt === 'invalid') return UNREADABLE_RECORD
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

async function withClaim(dir: string, claim: Claim): Promise<WriterReport> {
  const { owner } = claim
  const fault = claim.kind === 'sdk' ? await readFault(dir, claim.id, claim.run) : undefined
  if (fault)
    return {
      settled: false,
      reason: 'unverified',
      detail: `SDK run ${claim.run} could not confirm its shutdown at ${fault.at}: ${fault.error}`
    }
  if (!owner)
    return {
      settled: false,
      reason: 'unverified',
      detail: `An earlier claim by run ${claim.run} recorded no owner or process group.`
    }
  const ownerAlive = (await guardStatus(owner)) === 'alive'
  if (claim.kind === 'sdk')
    return ownerAlive
      ? { settled: false, reason: 'guard-live', detail: `Pi process ${owner.pid} still runs this worker in-process.` }
      : {
          settled: false,
          reason: 'unverified',
          detail: 'The SDK owner exited without confirming shutdown of its worker and subprocesses.'
        }
  return ownerAlive
    ? { settled: false, reason: 'guard-live', detail: `Guard ${owner.pid} is still starting the worker.` }
    : { settled: false, reason: 'unverified', detail: 'The guard stopped before it recorded the worker group.' }
}

export async function inspectWriter(target: WriterTarget): Promise<WriterReport> {
  if (!isToken(target.id))
    return { settled: false, reason: 'unverified', detail: 'The worker ID cannot name a process-guard record.' }
  const { dir, id } = target
  const claim = await latestClaim(dir, id)
  if (claim === 'invalid') return UNREADABLE_RECORD
  if (claim) {
    const receipt = await readReceipt(dir, id, claim.run)
    if (receipt === 'invalid') return UNREADABLE_RECORD
    if (receipt) return { settled: true, proof: 'receipt', outcome: receipt.outcome }
    if (claim.kind === 'sdk') return withClaim(dir, claim)
  }
  const lease = await readLease(dir, id, claim?.gen ? claim.run : undefined)
  if (lease === 'invalid') return UNREADABLE_RECORD
  if (!claim) return lease ? withLease(dir, lease) : withoutLease(target)
  return lease?.run === claim.run ? withLease(dir, lease) : withClaim(dir, claim)
}

export function summarizeWriter(report: WriterReport): WriterSummary {
  if (!report.settled) return report
  if (report.proof === 'receipt') return { settled: true, proof: 'receipt', outcome: report.outcome }
  return { settled: true, proof: report.proof }
}

const recoveryReceipt = (id: string, run: string): Receipt => ({
  v: 1,
  id,
  run,
  outcome: 'recovered',
  exit: null,
  by: 'recovery',
  at: new Date().toISOString()
})

export const recordGroupGone = (dir: string, lease: Lease) => publishReceipt(dir, recoveryReceipt(lease.id, lease.run))

export async function recordSettlement(dir: string, report: WriterReport) {
  if (report.settled && report.proof === 'group-gone') await recordGroupGone(dir, report.lease)
}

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
  waitMs?: number
}

export async function settleWriter(target: WriterTarget, options: SettleOptions = {}) {
  const deadline = Date.now() + (options.waitMs ?? SETTLE_WAIT_MS)
  let report = await inspectWriter(target)
  while (!report.settled && report.reason === 'guard-live' && Date.now() < deadline) {
    await pause(options.signal)
    report = await inspectWriter(target)
  }
  await recordSettlement(target.dir, report)
  return report
}

export async function assertWriterSettled(target: WriterTarget, options: SettleOptions = {}) {
  const report = await settleWriter(target, options)
  if (!report.settled)
    fail(
      `Worker ${target.id} cannot be resumed: its previous writer is not confirmed gone. ${report.detail} ${advice[report.reason]}`
    )
}
