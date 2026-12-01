import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AssistantMessage } from '@earendil-works/pi-ai'
import type {
  AgentSessionEvent,
  AgentSessionEventListener,
  CreateAgentSessionOptions
} from '@earendil-works/pi-coding-agent'
import { afterAll, expect, test } from 'vitest'

import { REPORT_LIMIT } from '../../src/internal/worker-events.ts'
import { runSdkWorker, type SdkSession } from '../../src/internal/worker-sdk.ts'
import { host, model, noRepository } from './host.ts'

const scratch = await mkdtemp(join(tmpdir(), 'pstack-sdk-worker-'))
afterAll(() => rm(scratch, { recursive: true, force: true }))

const INPUT_TOKENS = 120
const OUTPUT_TOKENS = 45
const USAGE_COST = 0.01
const EXPECTED_MCP_EXTENSIONS = 3
const SHORT_TIMEOUT_MS = 25
const SLOW_PROMPT_MS = 100

interface FakeSessionControls {
  model?: CreateAgentSessionOptions['model']
  thinkingLevel?: CreateAgentSessionOptions['thinkingLevel']
  onPrompt?: (emit: (event: AgentSessionEvent) => void) => Promise<void> | void
}

function assistantMessage(text: string, input = 0, output = 0): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude',
    stopReason: 'stop',
    timestamp: Date.now(),
    usage: {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: input ? USAGE_COST : 0 }
    }
  }
}

function fakeCreateSession(controls: FakeSessionControls = {}) {
  const captured: {
    options: CreateAgentSessionOptions | undefined
    bound: boolean
    disposed: boolean
    aborted: boolean
    subscribedBeforePrompt: boolean
  } = {
    options: undefined,
    bound: false,
    disposed: false,
    aborted: false,
    subscribedBeforePrompt: false
  }
  const createSession = async (options?: CreateAgentSessionOptions): Promise<{ session: SdkSession }> => {
    captured.options = options
    let listeners: AgentSessionEventListener[] = []
    const emit = (event: AgentSessionEvent) => {
      for (const listener of listeners) listener(event)
    }
    const session: SdkSession = {
      model: 'model' in controls ? controls.model : options?.model,
      thinkingLevel: controls.thinkingLevel ?? options?.thinkingLevel ?? 'medium',
      subscribe: (listener) => {
        listeners.push(listener)
        return () => {
          listeners = listeners.filter((current) => current !== listener)
        }
      },
      bindExtensions: async () => {
        captured.bound = true
      },
      prompt: async () => {
        captured.subscribedBeforePrompt = listeners.length > 0
        await controls.onPrompt?.(emit)
      },
      abort: async () => {
        captured.aborted = true
      },
      dispose: () => {
        captured.disposed = true
      }
    }
    return { session }
  }
  return { createSession, captured }
}

test('SDK write worker binds MCP, codemode, and tool_search extensions, streams events, and disposes cleanly', async () => {
  const sessionDir = join(scratch, 'sdk-write')
  await mkdir(sessionDir, { recursive: true })
  const activities: { tool: string | null; preview: string }[] = []
  const { createSession, captured } = fakeCreateSession({
    onPrompt: (emit) => {
      emit({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: {} })
      emit({ type: 'message_end', message: assistantMessage('SDK worker complete', INPUT_TOKENS, OUTPUT_TOKENS) })
      emit({ type: 'agent_settled', aborted: false })
    }
  })

  const outcome = await runSdkWorker({
    cwd: scratch,
    sessionDir,
    agentDir: scratch,
    model: model('anthropic', 'claude'),
    thinkingLevel: 'high',
    prompt: 'verify sdk path',
    readOnly: false,
    onActivity: (activity) => activities.push(activity),
    createSession
  })

  expect(outcome.status).toBe('success')
  expect(outcome.report).toBe('SDK worker complete')
  expect(outcome.usage.input).toBe(INPUT_TOKENS)
  expect(outcome.usage.output).toBe(OUTPUT_TOKENS)
  expect(activities).toStrictEqual([{ tool: 'read', preview: '' }])
  expect(captured.bound).toBe(true)
  expect(captured.subscribedBeforePrompt).toBe(true)
  expect(captured.disposed).toBe(true)
  const loaded = captured.options?.resourceLoader?.getExtensions().extensions ?? []
  expect(loaded.length).toBeGreaterThanOrEqual(EXPECTED_MCP_EXTENSIONS)
})

test('SDK read-only worker restricts tools, disables MCP, and supports SessionManager.open resume', async () => {
  const sessionDir = join(scratch, 'sdk-readonly')
  await mkdir(sessionDir, { recursive: true })
  const resumeFile = join(sessionDir, 'existing.jsonl')
  await writeFile(
    resumeFile,
    `${JSON.stringify({ type: 'session', version: 3, id: 's1', timestamp: '2026-01-01T00:00:00.000Z', cwd: scratch })}\n`
  )
  const { createSession, captured } = fakeCreateSession({
    onPrompt: (emit) => {
      emit({ type: 'message_end', message: assistantMessage('resumed ok') })
      emit({ type: 'agent_settled', aborted: false })
    }
  })

  const outcome = await runSdkWorker({
    cwd: scratch,
    sessionDir,
    resumeFile,
    agentDir: scratch,
    model: model('anthropic', 'claude'),
    thinkingLevel: 'low',
    prompt: 'follow up',
    readOnly: true,
    shell: false,
    createSession
  })

  expect(outcome.status).toBe('success')
  expect(outcome.report).toBe('resumed ok')
  expect(captured.options?.tools).toStrictEqual(['read', 'grep', 'find', 'ls'])
  expect(captured.options?.sessionManager?.getSessionFile()).toBe(resumeFile)
  const loaded = captured.options?.resourceLoader?.getExtensions().extensions ?? []
  expect(loaded).toHaveLength(0)
})

test('SDK read-only worker gets bash only when shell is true', async () => {
  const toolsFor = async (shell?: boolean) => {
    const sessionDir = join(scratch, `sdk-shell-${shell}`)
    await mkdir(sessionDir, { recursive: true })
    const { createSession, captured } = fakeCreateSession({
      onPrompt: (emit) => {
        emit({ type: 'message_end', message: assistantMessage('inspected') })
        emit({ type: 'agent_settled', aborted: false })
      }
    })
    const outcome = await runSdkWorker({
      cwd: scratch,
      sessionDir,
      agentDir: scratch,
      model: model('anthropic', 'claude'),
      thinkingLevel: 'low',
      prompt: 'inspect',
      readOnly: true,
      ...(shell !== undefined && { shell }),
      createSession
    })
    expect(outcome.status).toBe('success')
    return captured.options?.tools
  }

  expect(await toolsFor()).toStrictEqual(['read', 'grep', 'find', 'ls'])
  expect(await toolsFor(true)).toStrictEqual(['read', 'grep', 'find', 'ls', 'bash'])
})

test('SDK worker rejects effective model or thinking-level mismatch before prompting', async () => {
  const sessionDir = join(scratch, 'sdk-mismatch')
  await mkdir(sessionDir, { recursive: true })
  const wrongModel = fakeCreateSession({ model: model('openai', 'gpt') })
  const modelOutcome = await runSdkWorker({
    cwd: scratch,
    sessionDir,
    agentDir: scratch,
    model: model('anthropic', 'claude'),
    thinkingLevel: 'high',
    prompt: 'check',
    readOnly: true,
    createSession: wrongModel.createSession
  })
  expect(modelOutcome).toMatchObject({
    status: 'failed',
    reason: expect.stringContaining('openai/gpt instead of anthropic/claude')
  })
  expect(wrongModel.captured.disposed).toBe(true)

  const wrongThinking = fakeCreateSession({ thinkingLevel: 'low' })
  const thinkingOutcome = await runSdkWorker({
    cwd: scratch,
    sessionDir,
    agentDir: scratch,
    model: model('anthropic', 'claude'),
    thinkingLevel: 'xhigh',
    prompt: 'check',
    readOnly: true,
    createSession: wrongThinking.createSession
  })
  expect(thinkingOutcome).toMatchObject({
    status: 'failed',
    reason: expect.stringContaining('thinking low instead of xhigh')
  })
})

test('SDK worker handles pre-abort and timeout cleanly', async () => {
  const sessionDir = join(scratch, 'sdk-stop')
  await mkdir(sessionDir, { recursive: true })
  const preAborted = new AbortController()
  preAborted.abort()
  const pre = fakeCreateSession()
  const preOutcome = await runSdkWorker({
    cwd: scratch,
    sessionDir,
    agentDir: scratch,
    model: model('anthropic', 'claude'),
    thinkingLevel: 'low',
    prompt: 'cancel',
    readOnly: true,
    signal: preAborted.signal,
    createSession: pre.createSession
  })
  expect(preOutcome).toMatchObject({ status: 'stopped', reason: 'cancelled' })

  const timed = fakeCreateSession({
    onPrompt: () => new Promise((resolve) => setTimeout(resolve, SLOW_PROMPT_MS))
  })
  const timeoutOutcome = await runSdkWorker({
    cwd: scratch,
    sessionDir,
    agentDir: scratch,
    model: model('anthropic', 'claude'),
    thinkingLevel: 'low',
    prompt: 'slow',
    readOnly: true,
    timeoutMs: SHORT_TIMEOUT_MS,
    createSession: timed.createSession
  })
  expect(timeoutOutcome).toMatchObject({ status: 'stopped', reason: 'timeout' })
  expect(timed.captured.aborted).toBe(true)
})

test('SDK worker handles settled abort and thrown prompt errors cleanly', async () => {
  const sessionDir = join(scratch, 'sdk-errors')
  await mkdir(sessionDir, { recursive: true })
  const settledAbort = fakeCreateSession({
    onPrompt: (emit) => {
      emit({ type: 'agent_settled', aborted: true })
    }
  })
  const settledOutcome = await runSdkWorker({
    cwd: scratch,
    sessionDir,
    agentDir: scratch,
    model: model('anthropic', 'claude'),
    thinkingLevel: 'low',
    prompt: 'abort',
    readOnly: true,
    createSession: settledAbort.createSession
  })
  expect(settledOutcome).toMatchObject({ status: 'stopped', reason: 'cancelled' })

  const failed = fakeCreateSession({
    onPrompt: () => {
      throw new Error('provider down')
    }
  })
  const failedOutcome = await runSdkWorker({
    cwd: scratch,
    sessionDir,
    agentDir: scratch,
    model: model('anthropic', 'claude'),
    thinkingLevel: 'low',
    prompt: 'boom',
    readOnly: true,
    createSession: failed.createSession
  })
  expect(failedOutcome).toMatchObject({ status: 'failed', reason: 'provider down' })
  expect(failed.captured.disposed).toBe(true)
})

test('SDK worker enforces stopReason and captures errorMessage', async () => {
  const sessionDir = join(scratch, 'sdk-stop-reason')
  await mkdir(sessionDir, { recursive: true })
  const truncated = fakeCreateSession({
    onPrompt: (emit) => {
      emit({ type: 'message_end', message: assistantMessage('earlier ok') })
      emit({ type: 'message_end', message: { ...assistantMessage(''), stopReason: 'length' } })
      emit({ type: 'agent_settled', aborted: false })
    }
  })
  const lengthOutcome = await runSdkWorker({
    cwd: scratch,
    sessionDir,
    agentDir: scratch,
    model: model('anthropic', 'claude'),
    thinkingLevel: 'low',
    prompt: 'hit token limit',
    readOnly: true,
    createSession: truncated.createSession
  })
  expect(lengthOutcome).toMatchObject({
    status: 'failed',
    reason: 'worker reached its output token limit',
    report: ''
  })

  const errored = fakeCreateSession({
    onPrompt: (emit) => {
      emit({
        type: 'message_end',
        message: { ...assistantMessage(''), stopReason: 'error', errorMessage: 'upstream 502' }
      })
      emit({ type: 'agent_settled', aborted: false })
    }
  })
  const errOutcome = await runSdkWorker({
    cwd: scratch,
    sessionDir,
    agentDir: scratch,
    model: model('anthropic', 'claude'),
    thinkingLevel: 'low',
    prompt: 'provider error',
    readOnly: true,
    createSession: errored.createSession
  })
  expect(errOutcome).toMatchObject({ status: 'failed', reason: 'worker ended with an error' })
  expect(errOutcome.diagnostics).toContain('upstream 502')
})

test('SDK worker truncates oversized reports at REPORT_LIMIT', async () => {
  const sessionDir = join(scratch, 'sdk-oversized-report')
  await mkdir(sessionDir, { recursive: true })
  const oversizedBytes = REPORT_LIMIT + REPORT_LIMIT
  const oversized = fakeCreateSession({
    onPrompt: (emit) => {
      emit({ type: 'message_end', message: assistantMessage('x'.repeat(oversizedBytes)) })
      emit({ type: 'agent_settled', aborted: false })
    }
  })
  const bigOutcome = await runSdkWorker({
    cwd: scratch,
    sessionDir,
    agentDir: scratch,
    model: model('anthropic', 'claude'),
    thinkingLevel: 'low',
    prompt: 'huge report',
    readOnly: true,
    createSession: oversized.createSession
  })
  expect(bigOutcome.status).toBe('success')
  expect(bigOutcome.report.length).toBeLessThanOrEqual(REPORT_LIMIT)
  expect(bigOutcome.report).toContain('[Report truncated.')
})

test('pstack_delegate rejects runtime sdk with remote or project mcpServers', async () => {
  const h = host({ execute: async () => noRepository })
  await expect(
    h.call('pstack_delegate', { mode: 'single', tasks: ['check'], runtime: 'sdk', remote: 'cloud' })
  ).rejects.toThrow(/omit runtime sdk/)
  await expect(
    h.call('pstack_delegate', {
      mode: 'single',
      tasks: ['check'],
      runtime: 'sdk',
      readOnly: false,
      mcpServers: ['fixture']
    })
  ).rejects.toThrow(/omit runtime sdk/)
})
