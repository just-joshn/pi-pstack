import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  ExecOptions,
  ExecResult,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionToolContext,
  RegisteredCommand
} from '@earendil-works/pi-coding-agent'
import { afterAll, vi } from 'vitest'
import type { PoolResult } from '../../src/lib/pool.ts'
import type { runWorkerProcess } from '../../src/worker-process.ts'
import { fixture } from './fixture.ts'
import { model, testContext, testPi, testRegistry } from './pi-fixture.ts'
import { spawned } from './support.ts'

export { model } from './pi-fixture.ts'

const workerExec = new AsyncLocalStorage<ExtensionAPI['exec']>()
vi.mock('../../src/worker-process.ts', () => ({
  runWorkerProcess: (async (run) => {
    const exec = workerExec.getStore()
    assert(exec, 'Expected a fake host for the worker')
    const output = await exec(run.bin, run.args, {
      cwd: run.cwd,
      ...(run.timeoutMs !== undefined && { timeout: run.timeoutMs }),
      ...(run.signal && { signal: run.signal })
    })
    const fields = { report: output.stdout, diagnostics: output.stderr }
    if (output.code !== 0 || output.truncated || output.killed)
      return { status: 'failed', reason: String(output.code), ...fields }
    return { status: 'success', ...fields }
  }) satisfies typeof runWorkerProcess
}))

// Vitest loads this module once per test file, so each file gets a sandbox and removes its own.
export const sandbox = await mkdtemp(join(tmpdir(), 'pi-pstack-test-'))
process.env.PI_CODING_AGENT_DIR = sandbox
const { default: extension } = await import('../../src/index.ts')
export const configFile = join(sandbox, 'pstack-models.json')

type Context = ExtensionCommandContext & ExtensionToolContext
type Command = Omit<RegisteredCommand, 'name' | 'sourceInfo'>
type Handler = (...args: never[]) => unknown
type Entry = Extract<ReturnType<Context['sessionManager']['getBranch']>[number], { type: 'custom' }>
interface Tool {
  name: string
  execute(
    id: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: ExtensionToolContext
  ): Promise<{ content: { type: string; text?: string }[]; isError?: boolean }>
}
export type ToolResponse = Awaited<ReturnType<Tool['execute']>>
export type Run = Pick<ExecResult, 'code' | 'stdout' | 'stderr'> & Partial<ExecResult>
export interface HostOptions {
  confirm?: boolean | ((title: string, message: string) => boolean | Promise<boolean>)
  mode?: Context['mode']
  cwd?: string
  realGit?: boolean
  execute?: (bin: string, args: string[], options?: ExecOptions) => Run | Promise<Run>
  extensionProviders?: string[]
  loadedExtensions?: string[]
}

const source = (path: string) => ({ path, source: 'local', scope: 'user', origin: 'top-level' }) as const

async function git(args: string[], cwd: string | undefined): Promise<ExecResult> {
  const { status, stdout, stderr } = await spawned('git', args, { cwd })
  return { code: status, stdout, stderr, killed: false, truncated: false }
}

function recorder() {
  const entries: Entry[] = []
  const messages: string[] = []
  const notifications: string[] = []
  const executions: [bin: string, args: string[], options: ExecOptions | undefined][] = []
  return {
    commands: new Map<string, Command>(),
    tools: new Map<string, Tool>(),
    events: new Map<string, Handler>(),
    entries,
    messages,
    notifications,
    executions
  }
}
type Recorder = ReturnType<typeof recorder>

function fakePi(record: Recorder, { realGit = false, execute, loadedExtensions = [] }: HostOptions): ExtensionAPI {
  const { commands, tools, events, entries, messages, executions } = record
  const sent = (content: unknown) => messages.push(typeof content === 'string' ? content : JSON.stringify(content))
  return testPi({
    registerCommand: (name, options) => {
      assert(!commands.has(name))
      commands.set(name, options)
    },
    registerTool: (tool) => {
      assert(!tools.has(tool.name))
      tools.set(tool.name, tool)
    },
    on: (name: string, handler: Handler) => {
      events.set(name, handler)
      return () => events.delete(name)
    },
    getCommands: () => [
      { name: 'skill:how', source: 'skill', sourceInfo: source(join(sandbox, 'SKILL.md')) },
      ...loadedExtensions.map((path) => ({
        name: 'command',
        source: 'extension' as const,
        sourceInfo: source(path)
      }))
    ],
    appendEntry: (customType, data) => {
      const id = randomUUID()
      const timestamp = new Date().toISOString()
      entries.push({ type: 'custom', id, parentId: null, timestamp, customType, data })
    },
    sendMessage: (message) => {
      sent(message.content)
    },
    sendUserMessage: (content) => {
      sent(content)
    },
    exec: async (bin, args, options) => {
      executions.push([bin, args, options])
      if (realGit && bin === 'git') return git(args, options?.cwd)
      if (!execute) throw Error('unexpected external execution')
      return { killed: false, truncated: false, ...(await execute(bin, args, options)) }
    }
  })
}

function fakeContext(
  record: Recorder,
  sessionId: string,
  { confirm = false, mode = 'tui', cwd = sandbox, extensionProviders = [] }: HostOptions
): Context {
  const context = testContext()
  const registry = testRegistry()
  registry.getAvailable = () => [model('anthropic', 'claude'), model('google', 'gemini'), model('openai', 'gpt')]
  registry.getRegisteredProviderIds = () => extensionProviders
  return {
    ...context,
    cwd,
    mode,
    ['hasUI']: mode === 'tui' || mode === 'rpc',
    model: model('anthropic', 'claude'),
    scopedModels: [],
    modelRegistry: registry,
    sessionManager: {
      ...context.sessionManager,
      getSessionId: () => sessionId,
      getSessionFile: () => undefined,
      getBranch: () => record.entries
    },
    ui: {
      ...context.ui,
      notify: (message: string) => {
        record.notifications.push(message)
      },
      setStatus: () => undefined,
      setWidget: () => undefined,
      confirm: async (title: string, message: string) =>
        typeof confirm === 'function' ? confirm(title, message) : confirm,
      input: async () => undefined,
      select: async () => undefined
    },
    isIdle: () => true,
    hasPendingMessages: () => false
  }
}

export function host(options: HostOptions = {}) {
  const sessionId = randomUUID()
  const record = recorder()
  const ctx = fakeContext(record, sessionId, options)
  const pi = fakePi(record, options)
  extension(pi)
  const { commands, tools, events, entries, notifications } = record
  return {
    ...record,
    ctx,
    artifacts: join(sandbox, 'pstack', 'sessions', sessionId),
    state: () => fixture('State', entries.at(-1)?.data),
    shown: () => fixture('Setup', JSON.parse(notifications.at(-1) ?? 'null')),
    emit(name: string, event: object = {}): unknown {
      const handler = events.get(name)
      assert(handler, `No handler for ${name}`)
      return Reflect.apply(handler, undefined, [event, ctx])
    },
    async call(name: string, args: unknown, signal?: AbortSignal) {
      const tool = tools.get(name)
      assert(tool, `No tool ${name}`)
      return workerExec.run(pi.exec, () => tool.execute('test', args, signal, undefined, ctx))
    },
    async cmd(name: string, args = '') {
      const command = commands.get(name)
      assert(command, `No command ${name}`)
      await command.handler(args, ctx)
    }
  }
}
export type Host = ReturnType<typeof host>

export type Setup = ReturnType<typeof fixture<'Setup'>>
export type Summary = ReturnType<typeof fixture<'Summary'>>
export type Report = ReturnType<typeof fixture<'Report'>>
export type Delegated = ReturnType<typeof fixture<'Delegated'>>
export type Shipped = ReturnType<typeof fixture<'Shipped'>>

export function resultText(response: ToolResponse) {
  const [block] = response.content
  assert(block?.text !== undefined, 'The tool returned no text')
  return block.text
}
export const readResult = (response: ToolResponse): unknown => JSON.parse(resultText(response))
export const delegated = (response: ToolResponse) => fixture('Delegated', readResult(response))
export const planned = (response: ToolResponse) => fixture('{ state: Summary }', readResult(response)).state
export const shipped = (response: ToolResponse) => fixture('Shipped', readResult(response))
export function fulfilled<T>(results: readonly PoolResult<T>[], index = 0): T {
  const result = results[index]
  assert(result?.status === 'fulfilled', JSON.stringify(result))
  return result.value
}

afterAll(() => rm(sandbox, { recursive: true, force: true }))

export const swarm = { mode: 'swarm', tasks: ['review'] }
export const noRepository = { code: 128, stdout: '', stderr: 'not a repo' }
