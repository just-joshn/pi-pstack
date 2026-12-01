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

import { errorMessage, isRecord } from '../lib/validation.ts'
import { WorkerEventCollector, type WorkerActivity, type WorkerRunOutcome } from './worker-events.ts'
import { workerMcpEnabled, workerReadOnlyTools } from './worker-kickoff.ts'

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

async function openSdkSession(options: SdkWorkerOptions) {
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

function settleSdkOutcome(
  collector: WorkerEventCollector,
  stopReason: 'cancelled' | 'timeout' | undefined,
  protocolFailure: string | undefined
): WorkerRunOutcome {
  const { report, diagnostics, usage } = collector
  if (stopReason) return { status: 'stopped', reason: stopReason, report, diagnostics, usage }
  if (protocolFailure) return { status: 'failed', reason: protocolFailure, report, diagnostics, usage }
  if (collector.runState === 'aborted' || collector.finalReason === 'aborted')
    return { status: 'stopped', reason: 'cancelled', report, diagnostics, usage }
  const failure = collector.failureReason()
  if (failure) return { status: 'failed', reason: failure, report, diagnostics, usage }
  return { status: 'success', report, diagnostics, usage }
}

export async function runSdkWorker(options: SdkWorkerOptions): Promise<WorkerRunOutcome> {
  const { session } = await openSdkSession(options)
  const collector = new WorkerEventCollector({ onActivity: options.onActivity })
  let stopReason: 'cancelled' | 'timeout' | undefined
  let protocolFailure: string | undefined
  const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
    if (!isRecord(event)) return
    const refusal = collector.ingest(event)
    if (refusal !== undefined && !protocolFailure) {
      protocolFailure = refusal
      void session.abort()
    }
  })
  const abortFor = (reason: 'cancelled' | 'timeout') => {
    stopReason ??= reason
    collector.stopActivity()
    void session.abort()
  }
  const onAbort = () => abortFor('cancelled')
  const timer = options.timeoutMs ? setTimeout(() => abortFor('timeout'), options.timeoutMs) : undefined
  options.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    await session.bindExtensions({ mode: 'print' })
    const mismatch = verifyEffectiveSelection(
      options.model,
      options.thinkingLevel,
      session.model,
      session.thinkingLevel
    )
    if (mismatch)
      return { status: 'failed', reason: mismatch, report: '', diagnostics: mismatch, usage: collector.usage }
    if (options.signal?.aborted)
      return { status: 'stopped', reason: 'cancelled', report: '', diagnostics: '', usage: collector.usage }
    await session.prompt(options.prompt)
    return settleSdkOutcome(collector, stopReason, protocolFailure)
  } catch (error) {
    const diagnostics = errorMessage(error)
    const { report, usage } = collector
    if (stopReason) return { status: 'stopped', reason: stopReason, report, diagnostics, usage }
    return { status: 'failed', reason: diagnostics, report, diagnostics, usage }
  } finally {
    if (timer) clearTimeout(timer)
    collector.stopActivity()
    options.signal?.removeEventListener('abort', onAbort)
    unsubscribe()
    session.dispose()
  }
}
