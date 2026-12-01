import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, open } from 'node:fs/promises'
import { hostname } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

import type { Git } from '../internal/git.ts'
import { isBennyRun } from '../lib/jobs.ts'
import {
  checkProbe,
  isCommit,
  isolationNote,
  MAX_REMOTE_PROMPT_BYTES,
  normalizeRepo,
  PROBE_TYPE,
  parseRemoteConfig,
  REMOTE_CONFIG_FILE,
  REMOTE_PROTOCOL,
  type RemoteConfig,
  type RemoteReceipt,
  type RemoteRunRequest,
  type RemoteTarget,
  receiptGate,
  targetKind,
  transportCommand,
  transportEnv
} from '../lib/remote-workers.ts'
import { errorMessage, isRecord, parseJson } from '../lib/validation.ts'
import { agentDir, atomicWrite, fail, hasErrorCode } from '../internal/support.ts'
import { runWorkerProcess, type WorkerActivity, type WorkerRunOutcome } from '../internal/worker-process.ts'
import { resolveWorktreeCommit } from '../internal/worktrees.ts'
import { piCommand } from './pi-command.ts'

const MAX_CONFIG_BYTES = 65_536
const GROUP_OR_OTHER_WRITE = 0o022
const PROBE_TIMEOUT_MS = 30_000
const PROBE_MAX_BYTES = 65_536
const execFileAsync = promisify(execFile)

export const remoteConfigPath = () => join(agentDir(), 'pstack', REMOTE_CONFIG_FILE)

/**
 * Reads the operator's configuration, or returns undefined when none exists.
 * The file must belong to the user running Pi and must not be writable by anyone else.
 */
export async function loadRemoteConfig(path = remoteConfigPath()): Promise<RemoteConfig | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) return undefined
    throw error
  })
  if (!file) return undefined
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > MAX_CONFIG_BYTES)
      fail(`${path} must be a regular file of at most ${MAX_CONFIG_BYTES} bytes`)
    if (process.platform !== 'win32' && info.uid !== process.getuid?.())
      fail(`${path} must be owned by the user running Pi`)
    if (process.platform !== 'win32' && info.mode & GROUP_OR_OTHER_WRITE)
      fail(`${path} must not be writable by group or others`)
    const bytes = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead)
        return parseRemoteConfig(
          parseJson(bytes.subarray(0, offset).toString('utf8'), `remote worker configuration ${path}`)
        )
      offset += bytesRead
    }
    fail('Remote worker configuration changed while being read')
  } finally {
    await file.close()
  }
}

/** Resolves an executable to one absolute path now, so a later PATH change cannot redirect the transport. */
export async function resolveExecutable(bin: string, searchPath = process.env.PATH ?? '') {
  const candidates = isAbsolute(bin)
    ? [bin]
    : searchPath
        .split(delimiter)
        .filter(Boolean)
        .map((dir) => join(dir, bin))
  for (const candidate of candidates) {
    const mode = piCommand(candidate, [])[0] === candidate ? constants.X_OK : constants.R_OK
    if (
      await access(candidate, mode).then(
        () => true,
        () => false
      )
    )
      return candidate
  }
  return undefined
}

export interface RemoteSelection {
  remote: string
  mode: string
  readOnly: boolean | undefined
  base: string | undefined
}
export interface AuthorizedRemote {
  target: RemoteTarget
  /** The full commit every worker in the batch is pinned to. */
  sha: string
  /** The transport executable, resolved to an absolute path. */
  bin: string
}

async function pinnedCommit(git: Git, target: RemoteTarget, base: string | undefined) {
  const origin = await git.probe(['remote', 'get-url', 'origin'])
  const local = origin?.code === 0 ? normalizeRepo(origin.stdout) : undefined
  if (!local || local !== normalizeRepo(target.repo))
    fail(`Remote target ${target.name} serves ${target.repo}, which is not this repository's origin`)
  const sha = await resolveWorktreeCommit(git, base ?? 'HEAD')
  if (!isCommit(sha)) fail(`Could not pin ${base ?? 'HEAD'} to a full commit`)
  const pushed = await git.probe([
    'for-each-ref',
    '--count=1',
    '--format=%(refname)',
    '--contains',
    sha,
    'refs/remotes/origin'
  ])
  if (!pushed?.stdout.trim()) fail(`Commit ${sha} is not on origin. Push it before dispatching a remote worker.`)
  return sha
}

/**
 * Decides whether a remote request may proceed, before any local checkout, process or transfer exists.
 * Every refusal is final: nothing falls back to a local worker.
 */
export async function authorizeRemote(git: Git, selection: RemoteSelection): Promise<AuthorizedRemote> {
  if (isBennyRun()) fail('Remote workers are not available in Benny runs')
  if (selection.mode !== 'single' && selection.mode !== 'swarm') fail('Remote workers take mode single or swarm')
  if (selection.readOnly === false)
    fail(
      'Remote workers are read-only: their changes would stay on the remote host. Omit readOnly, or run this worker locally.'
    )
  const config = await loadRemoteConfig()
  if (!config)
    fail(
      `No remote workers are configured. The operator sets them up in ${remoteConfigPath()}; this request will not run locally instead.`
    )
  const target = config.get(selection.remote)
  if (!target) fail(`Unknown remote target. The operator configured: ${[...config.keys()].join(', ')}`)
  const bin = await resolveExecutable(transportCommand(target, 'run').bin)
  if (!bin) fail(`Remote target ${target.name}: its transport executable was not found`)
  return { target, bin, sha: await pinnedCommit(git, target, selection.base) }
}

export interface RemoteRun {
  id: string
  model: string
  thinking: string
  prompt: string
  sessionDir: string
  signal: AbortSignal | undefined
  onActivity: ((activity: WorkerActivity) => void) | undefined
}

export interface RemoteEvidence {
  target: string
  environment: RemoteTarget['environment']
  isolation: ReturnType<typeof isolationNote>
  repo: string
  dispatchedSha: string
  receipt: RemoteReceipt | null
  verified: boolean
  limitation: string
  evidencePath: string
}

const LIMITATION =
  "The receipt comes from the operator's runner. It records which commit that runner reports checking out; it does not prove where the worker ran or that the host is isolated. No local worktree was used."

function dispatchRequest({ target, sha }: AuthorizedRemote, run: RemoteRun): RemoteRunRequest {
  return {
    v: REMOTE_PROTOCOL,
    type: 'run',
    id: run.id,
    repo: target.repo,
    sha,
    model: run.model,
    thinking: run.thinking,
    readOnly: true,
    prompt: run.prompt,
    timeoutMs: target.timeoutMs
  }
}

function requireReceipt(outcome: WorkerRunOutcome, receipt: RemoteReceipt | null): WorkerRunOutcome {
  if (outcome.status !== 'success' || receipt) return outcome
  return { ...outcome, status: 'failed', reason: 'remote runner sent no checkout receipt' }
}

/**
 * Runs one worker through the operator's transport. The Pi stream is the same one local workers produce,
 * so the existing outcome handling applies. The run is a success only if the runner's receipt named the
 * exact dispatched repository and commit before any other record.
 */
export async function runRemoteWorker(remote: AuthorizedRemote, run: RemoteRun) {
  const { target, bin, sha } = remote
  if (Buffer.byteLength(run.prompt) > MAX_REMOTE_PROMPT_BYTES) fail('The worker brief is too large for a remote worker')
  const request = dispatchRequest(remote, run)
  const startedAt = new Date().toISOString()
  const { prompt, ...envelope } = request
  await atomicWrite(
    join(run.sessionDir, 'remote-request.json'),
    JSON.stringify({ target: target.name, startedAt, ...envelope, promptBytes: Buffer.byteLength(prompt) }, null, 2)
  )
  const gate = receiptGate({ id: run.id, repo: target.repo, sha })
  const finished = await runWorkerProcess({
    bin,
    args: transportCommand(target, 'run').args,
    cwd: run.sessionDir,
    env: transportEnv(target, process.env),
    input: `${JSON.stringify(request)}\n`,
    timeoutMs: target.timeoutMs,
    expectedModel: run.model,
    expectedThinking: run.thinking,
    onRecord: gate.onRecord,
    signal: run.signal,
    onActivity: run.onActivity
  })
  const receipt = gate.receipt() ?? null
  const outcome = requireReceipt(finished, receipt)
  const evidencePath = join(run.sessionDir, 'remote-receipt.json')
  const onLocalHost = receipt?.host === hostname()
  const evidence: RemoteEvidence = {
    target: target.name,
    environment: target.environment,
    isolation: isolationNote(target.environment.isolation, onLocalHost),
    repo: target.repo,
    dispatchedSha: sha,
    receipt,
    verified: receipt !== null,
    limitation: onLocalHost ? `${LIMITATION} The runner reported this machine's own host name.` : LIMITATION,
    evidencePath
  }
  const record = {
    ...evidence,
    transport: targetKind(target),
    startedAt,
    endedAt: new Date().toISOString(),
    outcome: { status: outcome.status, ...('reason' in outcome && { reason: outcome.reason }) }
  }
  await atomicWrite(evidencePath, JSON.stringify(record, null, 2))
  return { ...outcome, evidence }
}

export type Readiness =
  | {
      state: 'ready' | 'not-ready'
      checks: { name: string; ok: boolean; detail: string }[]
      probe: Record<string, unknown> | null
    }
  | { state: 'not-ready'; checks: []; probe: null; reason: string }

function probeRecord(stdout: string) {
  for (const line of stdout.split('\n')) {
    if (!line) continue
    const parsed: unknown = JSON.parse(line)
    if (isRecord(parsed) && parsed.type === PROBE_TYPE) return parsed
  }
  return undefined
}

/**
 * Asks the runner what it provides, through the same transport a worker would use. This contacts the
 * operator's host; it never sends a repository, a brief or a credential.
 */
export async function probeRemote(target: RemoteTarget, signal?: AbortSignal): Promise<Readiness> {
  const command = transportCommand(target, 'probe')
  const bin = await resolveExecutable(command.bin)
  if (!bin) return { state: 'not-ready', checks: [], probe: null, reason: 'the transport executable was not found' }
  const [file, args] = piCommand(bin, command.args)
  try {
    const running = execFileAsync(file, args, {
      env: transportEnv(target, process.env),
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_MAX_BYTES,
      ...(signal && { signal })
    })
    running.child.stdin?.end()
    const probe = probeRecord((await running).stdout)
    if (!probe) return { state: 'not-ready', checks: [], probe: null, reason: 'the runner sent no probe record' }
    const { ready, checks } = checkProbe(probe, target, hostname())
    return { state: ready ? 'ready' : 'not-ready', checks, probe }
  } catch (error) {
    return {
      state: 'not-ready',
      checks: [],
      probe: null,
      reason: `the probe failed: ${errorMessage(error).split('\n')[0]}`
    }
  }
}
