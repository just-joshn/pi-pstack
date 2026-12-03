import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AssistantMessage } from '@earendil-works/pi-ai'
import {
  type AgentSessionEvent,
  type AgentSessionEventListener,
  type CreateAgentSessionOptions,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionError,
  type ExtensionFactory
} from '@earendil-works/pi-coding-agent'
import { afterAll, expect, test, vi } from 'vitest'

import { REPORT_LIMIT } from '../../src/internal/worker-events.ts'
import { acquireClaim, publishReceipt } from '../../src/internal/worker-lease.mjs'
import { inspectWriter } from '../../src/internal/worker-recovery.ts'
import { runSdkWorker, type SdkSession } from '../../src/internal/worker-sdk.ts'
import { findWorker, writeStatus } from '../../src/internal/worker-store.ts'
import { busyPaths } from '../../src/internal/worktrees.ts'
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
  onShutdown?: (reportError: (error: ExtensionError) => void) => Promise<void> | void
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
    lifecycle: string[]
  } = {
    options: undefined,
    bound: false,
    disposed: false,
    aborted: false,
    subscribedBeforePrompt: false,
    lifecycle: []
  }
  const createSession = async (options?: CreateAgentSessionOptions): Promise<{ session: SdkSession }> => {
    captured.options = options
    let listeners: AgentSessionEventListener[] = []
    const errorListeners = new Set<(error: ExtensionError) => void>()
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
        captured.lifecycle.push('dispose')
      },
      extensionRunner: {
        emit: async (event) => {
          captured.lifecycle.push(`${event.type}:${event.reason}`)
          await controls.onShutdown?.((error) => {
            for (const listener of errorListeners) listener(error)
          })
        },
        onError: (listener) => {
          errorListeners.add(listener)
          return () => errorListeners.delete(listener)
        }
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
  expect(captured.lifecycle).toStrictEqual(['session_shutdown:quit', 'dispose'])
  expect(captured.options?.settingsManager?.isProjectTrusted()).toBe(false)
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

test('runSdkWorker short-circuits a pre-aborted signal without creating a session', async () => {
  const createSession = vi.fn()
  const outcome = await runSdkWorker({
    cwd: process.cwd(),
    sessionDir: process.cwd(),
    agentDir: process.cwd(),
    model: model('anthropic', 'claude'),
    thinkingLevel: 'low',
    prompt: 'never runs',
    readOnly: true,
    signal: AbortSignal.abort(),
    createSession
  })
  expect(outcome).toMatchObject({ status: 'stopped', reason: 'cancelled' })
  expect(createSession).not.toHaveBeenCalled()
})

const writerId = 'worker-1-sdk'
const sdkRun = (extra: Partial<Parameters<typeof runSdkWorker>[0]>, sessionDir: string) =>
  runSdkWorker({
    cwd: scratch,
    sessionDir,
    agentDir: scratch,
    model: model('anthropic', 'claude'),
    thinkingLevel: 'low',
    prompt: 'work',
    readOnly: true,
    ...extra
  })
const writerState = (dir: string) =>
  inspectWriter({ dir, id: writerId, sessionDir: join(dir, writerId), saved: 'running' })

async function blockedStartup() {
  const fake = fakeCreateSession({
    onPrompt: (emit) => {
      emit({ type: 'message_end', message: assistantMessage('should never run') })
      emit({ type: 'agent_settled', aborted: false })
    }
  })
  const entered = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  const createSession = async (options?: CreateAgentSessionOptions) => {
    entered.resolve()
    await answer.promise
    return fake.createSession(options)
  }
  return { ...fake, createSession, entered: entered.promise, answer: answer.resolve }
}

test.each([
  ['a cancelled startup', 'cancelled', {}],
  ['a startup past its deadline', 'timeout', { timeoutMs: SLOW_PROMPT_MS }]
] as const)(
  '%s never binds or prompts, and its writer claim outlives it until the late session is disposed',
  async (name, reason, options) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const dir = join(scratch, `sdk-late-${reason}`)
    await mkdir(join(dir, writerId), { recursive: true })
    const blocked = await blockedStartup()
    const controller = new AbortController()
    let outcome: Awaited<ReturnType<typeof runSdkWorker>> | undefined
    try {
      const running = sdkRun(
        { writer: { dir, id: writerId }, createSession: blocked.createSession, signal: controller.signal, ...options },
        join(dir, writerId)
      )
      void running.then((value) => {
        outcome = value
      })
      await blocked.entered
      if (reason === 'cancelled') controller.abort()
      else vi.advanceTimersByTime(SLOW_PROMPT_MS)
      await vi.waitFor(() => expect(outcome, name).toMatchObject({ status: 'stopped', reason }))
      expect(await writerState(dir)).toMatchObject({ settled: false, reason: 'guard-live' })
    } finally {
      blocked.answer()
      vi.useRealTimers()
    }
    await vi.waitFor(() => expect(blocked.captured.disposed).toBe(true))
    expect(blocked.captured.lifecycle).toStrictEqual(['session_shutdown:quit', 'dispose'])
    expect(blocked.captured.bound).toBe(false)
    expect(blocked.captured.subscribedBeforePrompt).toBe(false)
    await vi.waitFor(async () => expect(await writerState(dir)).toMatchObject({ settled: true, proof: 'receipt' }))
  }
)

test('cancelling during extension binding stops promptly but retains the claim until binding and disposal finish', async () => {
  const dir = join(scratch, 'sdk-blocked-binding')
  await mkdir(join(dir, writerId), { recursive: true })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const controller = new AbortController()
  const fake = fakeCreateSession()
  const prompt = vi.fn()
  const running = sdkRun(
    {
      writer: { dir, id: writerId },
      signal: controller.signal,
      createSession: async (options) => {
        const { session } = await fake.createSession(options)
        return {
          session: {
            ...session,
            bindExtensions: async () => {
              entered.resolve()
              await release.promise
            },
            prompt
          }
        }
      }
    },
    join(dir, writerId)
  )
  let outcome: Awaited<typeof running> | undefined
  void running.then((value) => {
    outcome = value
  })
  await entered.promise
  try {
    controller.abort()
    await vi.waitFor(() => expect(outcome).toMatchObject({ status: 'stopped', reason: 'cancelled' }))
    expect(await writerState(dir)).toMatchObject({ settled: false, reason: 'guard-live' })
  } finally {
    release.resolve()
  }
  await vi.waitFor(async () => expect(await writerState(dir)).toMatchObject({ settled: true, proof: 'receipt' }))
  expect(prompt).not.toHaveBeenCalled()
  expect(fake.captured.lifecycle).toStrictEqual(['session_shutdown:quit', 'dispose'])
})

test('failed SDK shutdown and disposal keep the writer claim and record every reason', async () => {
  const dir = join(scratch, 'sdk-disposal-failure')
  await mkdir(join(dir, writerId), { recursive: true })
  const fake = fakeCreateSession({
    onShutdown: (reportError) =>
      reportError({ extensionPath: '<inline:mcp>', event: 'session_shutdown', error: 'server would not stop' })
  })
  await expect(
    sdkRun(
      {
        writer: { dir, id: writerId },
        createSession: async (options) => {
          const { session } = await fake.createSession(options)
          return {
            session: {
              ...session,
              dispose() {
                throw Error('fixture could not dispose')
              }
            }
          }
        }
      },
      join(dir, writerId)
    )
  ).rejects.toThrow(AggregateError)
  expect(fake.captured.lifecycle).toStrictEqual(['session_shutdown:quit'])
  expect(await writerState(dir)).toMatchObject({
    settled: false,
    reason: 'unverified',
    detail: expect.stringMatching(/server would not stop; fixture could not dispose/)
  })
})

test('a startup that fails after a stop was requested is ignored and still releases the claim', async () => {
  const dir = join(scratch, 'sdk-late-failure')
  await mkdir(join(dir, writerId), { recursive: true })
  const entered = Promise.withResolvers<void>()
  const fail = Promise.withResolvers<void>()
  const controller = new AbortController()
  const running = sdkRun(
    {
      writer: { dir, id: writerId },
      signal: controller.signal,
      createSession: async () => {
        entered.resolve()
        await fail.promise
        throw new Error('factory exploded')
      }
    },
    join(dir, writerId)
  )
  await entered.promise
  controller.abort()
  expect(await running).toMatchObject({ status: 'stopped', reason: 'cancelled' })
  fail.resolve()
  await vi.waitFor(async () => expect(await writerState(dir)).toMatchObject({ settled: true, proof: 'receipt' }))
})

test('an SDK worker claims its writer slot, refuses a second owner, and releases it with a receipt', async () => {
  const dir = join(scratch, 'sdk-writer')
  await mkdir(join(dir, writerId), { recursive: true })
  const writer = { dir, id: writerId }
  const owner = { pid: process.pid, start: null }
  await acquireClaim(dir, { id: writerId, run: 'other-pi', kind: 'sdk', owner })
  const refused = fakeCreateSession()
  await expect(sdkRun({ writer, createSession: refused.createSession }, join(dir, writerId))).rejects.toMatchObject({
    code: 'EEXIST'
  })
  expect(refused.captured.options).toBeUndefined()

  await publishReceipt(dir, {
    v: 1,
    id: writerId,
    run: 'other-pi',
    outcome: 'exited',
    exit: null,
    by: 'sdk',
    at: new Date().toISOString()
  })
  const duringRun = Promise.withResolvers<Awaited<ReturnType<typeof writerState>>>()
  const running = fakeCreateSession({
    onPrompt: async (emit) => {
      duringRun.resolve(await writerState(dir))
      emit({ type: 'message_end', message: assistantMessage('done') })
      emit({ type: 'agent_settled', aborted: false })
    }
  })
  expect(await sdkRun({ writer, createSession: running.createSession }, join(dir, writerId))).toMatchObject({
    status: 'success'
  })
  expect(await duringRun.promise).toMatchObject({ settled: false, reason: 'guard-live' })
  expect(await writerState(dir)).toMatchObject({ settled: true, proof: 'receipt', outcome: 'exited' })
})

test('an SDK startup that throws releases the writer claim and reports the error', async () => {
  const dir = join(scratch, 'sdk-startup-throws')
  await mkdir(join(dir, writerId), { recursive: true })
  await expect(
    sdkRun(
      {
        writer: { dir, id: writerId },
        createSession: () => {
          throw new Error('factory refused')
        }
      },
      join(dir, writerId)
    )
  ).resolves.toMatchObject({ status: 'failed', reason: 'factory refused' })
  expect(await writerState(dir)).toMatchObject({ settled: true, proof: 'receipt' })
})

test('a real SDK session runs untrusted and shuts its extensions down before the writer is released', async () => {
  const dir = join(scratch, 'sdk-real-session')
  const sessionDir = join(dir, writerId)
  await mkdir(sessionDir, { recursive: true })
  const seen: unknown[] = []
  const inert: ExtensionFactory = (pi) => {
    pi.on('session_start', (_event, ctx) => {
      seen.push({ start: { trusted: ctx.isProjectTrusted() } })
    })
    pi.on('session_shutdown', async (event) => {
      seen.push({ shutdown: event.reason, writer: await writerState(dir) })
    })
  }
  const outcome = await sdkRun(
    {
      writer: { dir, id: writerId },
      createSession: async (options) => {
        const settingsManager = options?.settingsManager
        const resourceLoader = new DefaultResourceLoader({
          cwd: scratch,
          agentDir: scratch,
          ...(settingsManager && { settingsManager }),
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          extensionFactories: [inert]
        })
        await resourceLoader.reload()
        const { session } = await createAgentSession({ ...options, resourceLoader })
        // The fixture model has no provider; replace the model turn and keep the real extension lifecycle.
        session.prompt = async () => undefined
        return { session }
      }
    },
    sessionDir
  )
  expect(outcome).toMatchObject({ status: 'failed', reason: 'worker did not settle with a final assistant message' })
  expect(seen).toStrictEqual([
    { start: { trusted: false } },
    { shutdown: 'quit', writer: expect.objectContaining({ settled: false, reason: 'guard-live' }) }
  ])
  expect(await writerState(dir)).toMatchObject({ settled: true, proof: 'receipt' })
})

test('a cancelled run whose late shutdown fails keeps its claim and names the failing extension', async () => {
  const root = join(scratch, 'sdk-late-shutdown-failure')
  const dir = join(root, 'batch')
  const sessionDir = join(dir, writerId)
  await mkdir(sessionDir, { recursive: true })
  await writeFile(join(sessionDir, 'worker.json'), JSON.stringify({ runtime: 'sdk' }))
  const blocked = await blockedStartup()
  const failing = fakeCreateSession({
    onShutdown: (reportError) =>
      reportError({ extensionPath: '<inline:mcp>', event: 'session_shutdown', error: 'server would not stop' })
  })
  const controller = new AbortController()
  const running = sdkRun(
    {
      writer: { dir, id: writerId },
      signal: controller.signal,
      createSession: async (options) => {
        await blocked.createSession(options)
        return failing.createSession(options)
      }
    },
    join(dir, writerId)
  )
  await blocked.entered
  controller.abort()
  expect(await running).toMatchObject({ status: 'stopped', reason: 'cancelled' })
  await writeStatus(dir, writerId, { state: 'stopped' })
  blocked.answer()
  await vi.waitFor(async () =>
    expect(await findWorker(root, writerId, { state: () => undefined }, busyPaths())).toMatchObject({
      state: 'stopped',
      writer: {
        settled: false,
        reason: 'unverified',
        detail: expect.stringContaining('Extension <inline:mcp> failed in session_shutdown: server would not stop')
      }
    })
  )
  expect(failing.captured.lifecycle).toStrictEqual(['session_shutdown:quit', 'dispose'])
})

test('a receipt that cannot be written keeps the claim and reports both failures', async () => {
  const dir = join(scratch, 'sdk-receipt-failure')
  const moved = `${dir}-moved`
  await mkdir(join(dir, writerId), { recursive: true })
  const fake = fakeCreateSession({
    onPrompt: async (emit) => {
      await rename(dir, moved)
      emit({ type: 'message_end', message: assistantMessage('done') })
      emit({ type: 'agent_settled', aborted: false })
    }
  })
  try {
    const failure = await sdkRun(
      { writer: { dir, id: writerId }, createSession: fake.createSession },
      join(dir, writerId)
    ).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(AggregateError)
    expect(failure).toMatchObject({
      errors: [expect.objectContaining({ code: 'ENOENT' }), expect.objectContaining({ code: 'ENOENT' })]
    })
  } finally {
    await rename(moved, dir)
  }
  expect(await writerState(dir)).toMatchObject({ settled: false, reason: 'guard-live' })
})
