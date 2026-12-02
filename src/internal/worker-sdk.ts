import { randomUUID } from 'node:crypto'

import type {
  AgentSession,
  AgentSessionEvent,
  CreateAgentSessionOptions,
  ExtensionFactory
} from '@earendil-works/pi-coding-agent'
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  SettingsManager
} from '@earendil-works/pi-coding-agent'

import { emptyUsage } from '../lib/usage.ts'
import { errorMessage, isRecord } from '../lib/validation.ts'
import { WorkerEventCollector, type WorkerActivity, type WorkerRunOutcome } from './worker-events.ts'
import { workerMcpEnabled, workerReadOnlyTools } from './worker-kickoff.ts'
import { acquireClaim, publishReceipt, selfIdentity } from './worker-lease.mjs'

export type SdkModel = NonNullable<CreateAgentSessionOptions['model']>
export type SdkThinking = NonNullable<CreateAgentSessionOptions['thinkingLevel']>
export type SdkSession = Pick<
  AgentSession,
  'model' | 'thinkingLevel' | 'subscribe' | 'bindExtensions' | 'prompt' | 'abort' | 'dispose'
>

export interface SdkWorkerOptions {
  cwd: string
  sessionDir: string
  resumeFile?: string | undefined
  model: SdkModel
  thinkingLevel: SdkThinking
  prompt: string
  readOnly: boolean
  shell?: boolean | undefined
  agentDir?: string | undefined
  /** Claims the worker's single durable writer slot for the run; resumes by another Pi process are refused meanwhile. */
  writer?: { dir: string; id: string } | undefined
  signal?: AbortSignal | undefined
  timeoutMs?: number | undefined
  onActivity?: ((activity: WorkerActivity) => void) | undefined
  createSession?: ((options?: CreateAgentSessionOptions) => Promise<{ session: SdkSession }>) | undefined
}

function sdkExtensions(readOnly: boolean): ExtensionFactory[] {
  if (!workerMcpEnabled(readOnly)) return []
  return [createMcpExtension(), createCodemodeExtension(), createToolSearchExtension()]
}

function verifyEffectiveSelection(
  expectedModel: SdkModel,
  expectedThinking: SdkThinking,
  actualModel: SdkModel | undefined,
  actualThinking: string
) {
  const expectedId = `${expectedModel.provider}/${expectedModel.id}`
  const actualId = actualModel ? `${actualModel.provider}/${actualModel.id}` : 'none'
  if (actualId !== expectedId) return `SDK worker ran on ${actualId} instead of ${expectedId}`
  if (actualThinking !== expectedThinking)
    return `SDK worker ran at thinking ${actualThinking} instead of ${expectedThinking}`
  return undefined
}

async function openSdkSession(options: SdkWorkerOptions, signal: AbortSignal) {
  if (signal.aborted) return undefined
  const resolvedAgentDir = options.agentDir ?? getAgentDir()
  const settingsManager = SettingsManager.inMemory({})
  const extensionFactories = sdkExtensions(options.readOnly)
  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: resolvedAgentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories,
    ...(extensionFactories.length === 0 && { disabledBuiltinExtensions: ['mcp'] })
  })
  await resourceLoader.reload()
  if (signal.aborted) return undefined
  const sessionManager = options.resumeFile
    ? SessionManager.open(options.resumeFile, options.sessionDir)
    : SessionManager.create(options.cwd, options.sessionDir)
  const tools = options.readOnly ? workerReadOnlyTools(options.shell) : undefined
  const create = options.createSession ?? createAgentSession
  return create({
    cwd: options.cwd,
    agentDir: resolvedAgentDir,
    model: options.model,
    thinkingLevel: options.thinkingLevel,
    sessionManager,
    resourceLoader,
    settingsManager,
    ...(tools && { tools })
  })
}

type StopReason = 'cancelled' | 'timeout'
const stopReason = (signal: AbortSignal): StopReason | undefined =>
  signal.aborted ? (signal.reason === 'timeout' ? 'timeout' : 'cancelled') : undefined

function settleSdkOutcome(
  collector: WorkerEventCollector,
  stopped: StopReason | undefined,
  protocolFailure?: string
): WorkerRunOutcome {
  const { report, diagnostics, usage } = collector
  if (stopped) return { status: 'stopped', reason: stopped, report, diagnostics, usage }
  if (protocolFailure) return { status: 'failed', reason: protocolFailure, report, diagnostics, usage }
  if (collector.runState === 'aborted' || collector.finalReason === 'aborted')
    return { status: 'stopped', reason: 'cancelled', report, diagnostics, usage }
  const failure = collector.failureReason()
  if (failure) return { status: 'failed', reason: failure, report, diagnostics, usage }
  return { status: 'success', report, diagnostics, usage }
}

function sdkFailure(collector: WorkerEventCollector, signal: AbortSignal, error: unknown): WorkerRunOutcome {
  const diagnostics = errorMessage(error)
  const { report, usage } = collector
  const reason = stopReason(signal)
  return reason
    ? { status: 'stopped', reason, report, diagnostics, usage }
    : { status: 'failed', reason: diagnostics, report, diagnostics, usage }
}

async function driveSession(
  session: SdkSession,
  options: SdkWorkerOptions,
  collector: WorkerEventCollector,
  signal: AbortSignal,
  abort: () => void
): Promise<WorkerRunOutcome> {
  let protocolFailure: string | undefined
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (!isRecord(event)) return
    const refusal = collector.ingest(event)
    if (refusal !== undefined && !protocolFailure) {
      protocolFailure = refusal
      abort()
    }
  })
  try {
    await session.bindExtensions({ mode: 'print' })
    if (signal.aborted) return settleSdkOutcome(collector, stopReason(signal))
    const mismatch = verifyEffectiveSelection(
      options.model,
      options.thinkingLevel,
      session.model,
      session.thinkingLevel
    )
    if (mismatch) return sdkFailure(collector, signal, mismatch)
    if (!protocolFailure) await session.prompt(options.prompt)
    return settleSdkOutcome(collector, stopReason(signal), protocolFailure)
  } catch (error) {
    return sdkFailure(collector, signal, error)
  } finally {
    unsubscribe()
  }
}

async function useSdkSession(options: SdkWorkerOptions, collector: WorkerEventCollector, signal: AbortSignal) {
  let opened: Awaited<ReturnType<typeof openSdkSession>>
  try {
    opened = await openSdkSession(options, signal)
  } catch (error) {
    return sdkFailure(collector, signal, error)
  }
  if (!opened) return settleSdkOutcome(collector, stopReason(signal))
  const { session } = opened
  let idle: Promise<void> | undefined
  const abort = () => {
    idle ??= Promise.resolve().then(() => session.abort())
    void idle.catch(() => undefined)
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) return settleSdkOutcome(collector, stopReason(signal))
    return await driveSession(session, options, collector, signal, abort)
  } finally {
    signal.removeEventListener('abort', abort)
    try {
      await idle
    } finally {
      session.dispose()
    }
  }
}

async function executeSdkWorker(options: SdkWorkerOptions) {
  const collector = new WorkerEventCollector({
    expectedModel: `${options.model.provider}/${options.model.id}`,
    expectedThinking: options.thinkingLevel,
    onActivity: options.onActivity
  })
  const stop = new AbortController()
  const requested = Promise.withResolvers<StopReason>()
  const abortFor = (reason: StopReason) => {
    if (stop.signal.aborted) return
    collector.stopActivity()
    stop.abort(reason)
    requested.resolve(reason)
  }
  const onAbort = () => abortFor('cancelled')
  const timer = options.timeoutMs ? setTimeout(() => abortFor('timeout'), options.timeoutMs) : undefined
  options.signal?.addEventListener('abort', onAbort, { once: true })
  if (options.signal?.aborted) onAbort()
  try {
    const completed = useSdkSession(options, collector, stop.signal).then((outcome) => ({ outcome }))
    const result = await Promise.race([completed, requested.promise])
    // Pi's SDK cannot cancel session creation or extension binding. Keep the writer claim until it disposes.
    return typeof result === 'string'
      ? { outcome: settleSdkOutcome(collector, result), late: completed.then(() => undefined) }
      : { ...result, late: undefined }
  } finally {
    if (timer) clearTimeout(timer)
    collector.stopActivity()
    options.signal?.removeEventListener('abort', onAbort)
  }
}

type Settle = (status: WorkerRunOutcome['status']) => Promise<void>

async function claimWriter({ dir, id }: { dir: string; id: string }): Promise<Settle> {
  const run = randomUUID()
  await acquireClaim(dir, { id, run, kind: 'sdk', owner: await selfIdentity() })
  return (status) =>
    publishReceipt(dir, {
      v: 1,
      id,
      run,
      outcome: status === 'stopped' ? 'cancelled' : 'exited',
      exit: null,
      by: 'sdk',
      at: new Date().toISOString()
    })
}

export async function runSdkWorker(options: SdkWorkerOptions): Promise<WorkerRunOutcome> {
  if (options.signal?.aborted)
    return { status: 'stopped', reason: 'cancelled', report: '', diagnostics: '', usage: emptyUsage() }
  const settle = options.writer && (await claimWriter(options.writer))
  const { outcome, late } = await executeSdkWorker(options)
  if (late !== undefined) void late.then(() => settle?.(outcome.status)).catch(() => undefined)
  else await settle?.(outcome.status)
  return outcome
}
