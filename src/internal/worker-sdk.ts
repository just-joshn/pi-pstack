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

import { isBennyRun } from '../lib/jobs.ts'
import { addUsage, emptyUsage, type WorkerUsage } from '../lib/usage.ts'
import { errorMessage, isRecord } from '../lib/validation.ts'
import type { WorkerActivity, WorkerRunOutcome } from './worker-process.ts'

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

const READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls']

function sdkExtensions(readOnly: boolean): ExtensionFactory[] {
  if (readOnly || isBennyRun()) return []
  return [createMcpExtension(), createCodemodeExtension(), createToolSearchExtension()]
}

function assistantText(message: unknown) {
  if (!isRecord(message) || message.role !== 'assistant' || !Array.isArray(message.content)) return ''
  return message.content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        isRecord(block) && block.type === 'text' && typeof block.text === 'string'
    )
    .map((block) => block.text)
    .join('\n')
}

function createSdkCollector(onActivity?: (activity: WorkerActivity) => void) {
  let report = ''
  let aborted = false
  let usage: WorkerUsage = emptyUsage()
  const onEvent = (event: AgentSessionEvent) => {
    if (event.type === 'tool_execution_start') {
      onActivity?.({ tool: event.toolName, preview: '' })
      return
    }
    if (event.type === 'message_end') {
      const text = assistantText(event.message)
      if (text) report = text
      if (isRecord(event.message) && isRecord(event.message.usage)) usage = addUsage(usage, event.message)
      return
    }
    if (event.type === 'agent_settled') aborted = event.aborted
  }
  return { onEvent, snapshot: () => ({ report, usage, aborted }) }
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
  const tools = options.readOnly ? (options.shell ? [...READ_ONLY_TOOLS, 'bash'] : READ_ONLY_TOOLS) : undefined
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

export async function runSdkWorker(options: SdkWorkerOptions): Promise<WorkerRunOutcome> {
  const { session } = await openSdkSession(options)
  const collector = createSdkCollector(options.onActivity)
  let stopReason: 'cancelled' | 'timeout' | undefined
  const unsubscribe = session.subscribe(collector.onEvent)
  const abortFor = (reason: 'cancelled' | 'timeout') => {
    stopReason ??= reason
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
      return {
        status: 'failed',
        reason: mismatch,
        report: '',
        diagnostics: mismatch,
        usage: collector.snapshot().usage
      }
    if (options.signal?.aborted)
      return { status: 'stopped', reason: 'cancelled', report: '', diagnostics: '', usage: collector.snapshot().usage }
    await session.prompt(options.prompt)
    const { report, usage, aborted } = collector.snapshot()
    if (stopReason) return { status: 'stopped', reason: stopReason, report, diagnostics: '', usage }
    if (aborted) return { status: 'stopped', reason: 'cancelled', report, diagnostics: '', usage }
    return { status: 'success', report, diagnostics: '', usage }
  } catch (error) {
    const diagnostics = errorMessage(error)
    const { report, usage } = collector.snapshot()
    if (stopReason) return { status: 'stopped', reason: stopReason, report, diagnostics, usage }
    return { status: 'failed', reason: diagnostics, report, diagnostics, usage }
  } finally {
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
    unsubscribe()
    session.dispose()
  }
}
