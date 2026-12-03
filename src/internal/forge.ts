import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

import { VERDICT_ENTRY } from '../lib/audit.ts'
import { isBennyRun } from '../lib/jobs.ts'
import { pool } from '../lib/pool.ts'
import type { Plan } from '../lib/state.ts'
import { sanitizeTerminal } from '../lib/text.ts'
import { errorMessage, isRecord, parseJson, stringEnum } from '../lib/validation.ts'
import { originPrArgv, originRedactor, parseOriginPr } from './origin.ts'
import { appendAuthorization, fail, result, text } from './support.ts'

const checksFields =
  'number,url,headRefOid,state,isDraft,mergeable,mergeStateStatus,statusCheckRollup,reviewDecision,baseRefName'
const GH_MAX_BUFFER = 4_194_304
const MERGE_MAX_BUFFER = 1_048_576
const ORIGIN_STDERR_LIMIT = 500
const DEFAULT_EXEC_TIMEOUT_MS = 30_000
const MERGE_TIMEOUT_MS = 60_000
const PR_FETCH_CONCURRENCY = 4

const verificationVerdicts = ['PASS', 'PASS+NOTES', 'FAIL'] as const
export interface Proof {
  number: number
  head: string
  evidence: string
  independent: boolean
  verdict?: (typeof verificationVerdicts)[number]
}
interface PullRequestStatus {
  number: number
  url: string
  headRefOid: string
  state: string
  isDraft: boolean
  mergeable: string
  mergeStateStatus: string
  baseRefName: string
  statusCheckRollup: { status?: string; conclusion?: string; state?: string }[] | null
}

const passingConclusions = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
const checksPass = (pr: PullRequestStatus) =>
  !!pr.statusCheckRollup?.length &&
  pr.statusCheckRollup.every((check) =>
    check.status === 'COMPLETED' ? passingConclusions.has(check.conclusion ?? '') : check.state === 'SUCCESS'
  )
const proven = (proof: Proof, pr: PullRequestStatus, trunk: string) =>
  proof.verdict !== 'FAIL' &&
  !!proof.evidence.trim() &&
  proof.independent &&
  proof.head === pr.headRefOid &&
  pr.baseRefName === trunk
const landed = (proof: Proof, pr: PullRequestStatus, trunk: string) => proven(proof, pr, trunk) && pr.state === 'MERGED'
const mergeReady = (proof: Proof, pr: PullRequestStatus, trunk: string) =>
  proven(proof, pr, trunk) &&
  pr.state === 'OPEN' &&
  !pr.isDraft &&
  pr.mergeable === 'MERGEABLE' &&
  pr.mergeStateStatus === 'CLEAN' &&
  checksPass(pr)

type Approved = Proof & { url: string; landed: boolean }

export function verifiedPrefix(proofs: Proof[], statuses: PullRequestStatus[], trunk: string): Approved[] {
  const byNumber = new Map(statuses.map((status) => [status.number, status]))
  const prefix: Approved[] = []
  let pending = false
  for (const proof of proofs) {
    const pr = byNumber.get(proof.number)
    if (!pr) break
    const done: boolean = !pending && landed(proof, pr, trunk)
    if (!done && !mergeReady(proof, pr, trunk)) break
    pending ||= !done
    const { number, head, evidence, independent, verdict } = proof
    prefix.push({ number, head, evidence, independent, ...(verdict && { verdict }), url: pr.url, landed: done })
  }
  return prefix
}

function prUrl(value: unknown, number: number): value is string {
  return (
    typeof value === 'string' &&
    /^https:\/\/[a-z0-9.:-]+\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/pull\/\d+$/i.test(value) &&
    value.endsWith(`/pull/${number}`)
  )
}

function isStatus(value: unknown, number: number): value is PullRequestStatus {
  return (
    isRecord(value) &&
    value.number === number &&
    prUrl(value.url, number) &&
    typeof value.headRefOid === 'string' &&
    /^[0-9a-f]{40}$/i.test(value.headRefOid) &&
    typeof value.state === 'string' &&
    typeof value.isDraft === 'boolean' &&
    typeof value.mergeable === 'string' &&
    typeof value.mergeStateStatus === 'string' &&
    typeof value.baseRefName === 'string' &&
    (value.statusCheckRollup === null ||
      (Array.isArray(value.statusCheckRollup) &&
        value.statusCheckRollup.every(
          (check: unknown) =>
            isRecord(check) &&
            [check.status, check.conclusion, check.state].every(
              (field) => field === undefined || typeof field === 'string'
            )
        )))
  )
}

async function execOrFail(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  bin: string,
  args: string[],
  label: string,
  options: {
    timeout?: number
    maxBuffer: number
    signal?: AbortSignal | undefined
    formatStderr?: (s: string) => string
  }
) {
  const r = await pi.exec(bin, args, {
    cwd: ctx.cwd,
    timeout: options.timeout ?? DEFAULT_EXEC_TIMEOUT_MS,
    maxBuffer: options.maxBuffer,
    ...(options.signal && { signal: options.signal })
  })
  if (r.truncated || r.killed) fail(`${label} failed: output truncated or process stopped`)
  if (r.code !== 0) fail(`${label} failed: ${options.formatStderr ? options.formatStderr(r.stderr) : r.stderr}`)
  return r.stdout
}

async function fetchPr(pi: ExtensionAPI, ctx: ExtensionContext, id: number | string, signal?: AbortSignal) {
  const stdout = await execOrFail(pi, ctx, 'gh', ['pr', 'view', String(id), '--json', checksFields], 'gh pr view', {
    maxBuffer: GH_MAX_BUFFER,
    signal
  })
  const payload = parseJson(stdout, 'gh pr response')
  const number = typeof id === 'number' ? id : Number(id.split('/').at(-1))
  if (!isStatus(payload, number) || (typeof id === 'string' && payload.url !== id)) {
    fail(`Unexpected GitHub PR response for ${id}`)
  }
  return payload
}

async function fetchOriginPr(pi: ExtensionAPI, ctx: ExtensionContext, number: number, signal?: AbortSignal) {
  const redact = originRedactor()
  const stdout = await execOrFail(pi, ctx, 'origin', originPrArgv({ pr: number }), 'origin pr view', {
    maxBuffer: MERGE_MAX_BUFFER,
    signal,
    formatStderr: (stderr) => sanitizeTerminal(redact(stderr), ORIGIN_STDERR_LIMIT)
  })
  return parseOriginPr(redact(stdout), number)
}

const repoUrl = (prUrl: string) => prUrl.replace(/\/pull\/\d+$/, '')

async function defaultBranch(pi: ExtensionAPI, ctx: ExtensionContext, prUrl: string, signal?: AbortSignal) {
  const stdout = await execOrFail(
    pi,
    ctx,
    'gh',
    ['repo', 'view', repoUrl(prUrl), '--json', 'defaultBranchRef'],
    'gh repo view',
    { maxBuffer: MERGE_MAX_BUFFER, signal }
  )
  const payload = parseJson(stdout, 'gh repo response')
  const name = isRecord(payload) && isRecord(payload.defaultBranchRef) ? payload.defaultBranchRef.name : undefined
  if (typeof name !== 'string' || !name) fail(`Unexpected GitHub repository response for ${repoUrl(prUrl)}`)
  return name
}

export const mergeRoutes = ['shipping', 'autopilot-full']

async function previewPrefix(pi: ExtensionAPI, ctx: ExtensionContext, proofs: Proof[], signal?: AbortSignal) {
  signal?.throwIfAborted()
  const reads = await pool(proofs, PR_FETCH_CONCURRENCY, (proof) => fetchPr(pi, ctx, proof.number, signal))
  signal?.throwIfAborted()
  const statuses = reads.flatMap((read) => (read.status === 'fulfilled' ? [read.value] : []))
  const [first] = statuses
  const repo = first && repoUrl(first.url)
  if (repo && statuses.some((status) => repoUrl(status.url) !== repo))
    fail('The approved PR prefix must be in one repository')
  const trunk = first && (await defaultBranch(pi, ctx, first.url, signal))
  signal?.throwIfAborted()
  const prefix = trunk ? verifiedPrefix(proofs, statuses, trunk) : []
  const next = reads[prefix.length]
  const unread = proofs[prefix.length]
  const lookupFailure =
    unread && next?.status === 'rejected' ? { number: unread.number, error: next.reason } : undefined
  if (!trunk || !prefix.length)
    fail(
      lookupFailure
        ? `Could not check PR #${lookupFailure.number}: ${lookupFailure.error}`
        : 'No verified merge-ready prefix'
    )
  return { prefix, trunk, lookupFailure }
}

type MergeOutcome =
  | { confirmed: true; receipt: { number: number; head: string; url: string } }
  | { confirmed: false; error?: string }

async function mergeOne(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  proof: Approved,
  trunk: string,
  signal?: AbortSignal
): Promise<MergeOutcome> {
  try {
    await execOrFail(
      pi,
      ctx,
      'gh',
      ['pr', 'merge', proof.url, '--squash', '--match-head-commit', proof.head],
      'gh pr merge',
      {
        timeout: MERGE_TIMEOUT_MS,
        maxBuffer: MERGE_MAX_BUFFER,
        signal
      }
    )
    const after = await fetchPr(pi, ctx, proof.url, signal)
    if (!landed(proof, after, trunk)) return { confirmed: false }
    return { confirmed: true, receipt: { number: proof.number, head: after.headRefOid, url: after.url } }
  } catch (error) {
    return { confirmed: false, error: errorMessage(error) }
  }
}

async function mergePrefix(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  prefix: Approved[],
  approvedBase: string,
  requireActivePlan: () => void,
  signal?: AbortSignal
) {
  const merged: { number: number; head: string; url: string }[] = []
  for (const proof of prefix) {
    const stopped = { merged, stopped: proof.number }
    let fresh: PullRequestStatus
    let trunk: string
    try {
      requireActivePlan()
      ;[fresh, trunk] = await Promise.all([
        fetchPr(pi, ctx, proof.url, signal),
        defaultBranch(pi, ctx, proof.url, signal)
      ])
      requireActivePlan()
    } catch (error) {
      return {
        ...stopped,
        reason: 'Could not recheck readiness; merge not attempted',
        error: errorMessage(error)
      }
    }
    if (trunk !== approvedBase || !mergeReady(proof, fresh, approvedBase)) {
      return { ...stopped, reason: 'Head or readiness changed' }
    }

    const outcome = await mergeOne(pi, ctx, proof, approvedBase, signal)
    if (!outcome.confirmed)
      return {
        ...stopped,
        unconfirmed: proof.number,
        reason: 'Merge not confirmed; inspect forge state',
        error: outcome.error
      }
    merged.push(outcome.receipt)
  }
  return { merged, ceiling: prefix.at(-1)?.number }
}

async function ship(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  proofs: Proof[],
  currentRun: () => Pick<Plan, 'runId' | 'route'> | null,
  signal?: AbortSignal
) {
  const scope = currentRun()
  if (!ctx.hasUI || isBennyRun() || !scope || !mergeRoutes.includes(scope.route))
    fail('Merging requires a shipping or autopilot-full plan and interactive approval')
  const requireActivePlan = () => {
    if (currentRun()?.runId !== scope.runId) fail('The approval no longer covers the active Shipping run')
  }
  if (new Set(proofs.map((proof) => proof.number)).size !== proofs.length) fail('Duplicate PR')
  const { prefix, trunk, lookupFailure } = await previewPrefix(pi, ctx, proofs, signal)
  requireActivePlan()
  const alreadyLanded = prefix.filter((proof) => proof.landed).map(({ number, head, url }) => ({ number, head, url }))
  const pending = prefix.filter((proof) => !proof.landed)
  if (pending.length) {
    const targets = pending.map((proof) => ({ ...proof, base: trunk }))
    if (!(await ctx.ui.confirm('Merge these exact PR heads bottom-up?', text(targets)))) fail('Merge not authorized')
    signal?.throwIfAborted()
    if (currentRun()?.runId === scope.runId) {
      for (const { number, head, url, verdict = 'PASS', evidence } of targets) {
        pi.appendEntry(VERDICT_ENTRY, { runId: scope.runId, number, head, url, verdict, evidence })
      }
      appendAuthorization(pi, {
        action: 'ship',
        runId: scope.runId,
        base: trunk,
        targets: targets.map(({ number, head, url }) => ({ number, head, url }))
      })
    }
  }
  const outcome = pending.length
    ? await mergePrefix(pi, ctx, pending, trunk, requireActivePlan, signal)
    : { merged: [], ceiling: prefix.at(-1)?.number }
  const unconfirmed = 'unconfirmed' in outcome ? outcome.unconfirmed : undefined
  const unmerged = proofs
    .slice(alreadyLanded.length + outcome.merged.length)
    .map((proof) => proof.number)
    .filter((number) => number !== unconfirmed)
  const state =
    unconfirmed !== undefined
      ? 'unconfirmed'
      : 'stopped' in outcome
        ? 'stopped'
        : unmerged.length
          ? 'partial'
          : 'landed'
  return { ...outcome, state, runId: scope.runId, alreadyLanded, lookupFailure, unmerged }
}

export function registerForge(pi: ExtensionAPI, currentRun: () => Pick<Plan, 'runId' | 'route'> | null) {
  pi.registerTool({
    name: 'pstack_pr',
    label: 'Pstack PR state',
    description:
      'Fetch live PR head and state. forge github (default) returns the head and CI state and requires configured gh. forge origin returns the change status, refs, head and base SHAs and merge commit from `origin pr view`, and requires the Origin CLI; read CI and mergeability with pstack_watch_pr or `origin pr view --checks`. No writes.',
    parameters: Type.Object({
      number: Type.Integer({ minimum: 1 }),
      forge: Type.Optional(stringEnum(['github', 'origin']))
    }),
    async execute(_id, p, signal, _update, ctx) {
      return result(
        p.forge === 'origin' ? await fetchOriginPr(pi, ctx, p.number, signal) : await fetchPr(pi, ctx, p.number, signal)
      )
    }
  })
  pi.registerTool({
    name: 'pstack_ship',
    label: 'Pstack shipping gate',
    description:
      'Merge an explicitly approved contiguous verified GitHub PR prefix bottom-up. Requires independent evidence per head and fresh green checks, then explicit UI confirmation. Never used for autopilot-stack or Benny.',
    executionMode: 'sequential',
    parameters: Type.Object({
      proofs: Type.Array(
        Type.Object({
          number: Type.Integer({ minimum: 1 }),
          head: Type.String(),
          evidence: Type.String({ minLength: 1, maxLength: 4096 }),
          independent: Type.Boolean(),
          verdict: Type.Optional(stringEnum(verificationVerdicts))
        }),
        { minItems: 1, maxItems: 25 }
      )
    }),
    async execute(_id, p, signal, _update, ctx) {
      const outcome = await ship(pi, ctx, p.proofs, currentRun, signal)
      return { ...result(outcome), details: outcome }
    }
  })
}
