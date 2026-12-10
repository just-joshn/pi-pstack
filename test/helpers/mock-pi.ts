import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  RegisteredCommand,
  ToolDefinition
} from '@earendil-works/pi-coding-agent'
import pstackPiAdaptor from '../../extensions/pstack-pi-adaptor.ts'

export interface BranchEntry {
  readonly type: string
  readonly customType?: string
  readonly data?: unknown
  readonly message?: unknown
}

export type EventHandler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown
export type MockModel = { readonly provider: string; readonly id: string; readonly reasoning: boolean }
export interface SentMessage {
  readonly message: { customType: string; content: unknown; details?: unknown }
  readonly options: unknown
}

export interface CtxOptions {
  readonly hasUi?: boolean
  readonly mode?: ExtensionContext['mode']
  readonly models?: readonly MockModel[]
  readonly sessionFile?: string
  readonly idle?: boolean
  readonly scoped?: readonly MockModel[]
  readonly trusted?: boolean
}

export interface ExtensionHarness {
  readonly tools: Map<string, ToolDefinition>
  readonly commands: Map<string, Omit<RegisteredCommand, 'name' | 'sourceInfo'>>
  readonly entries: BranchEntry[]
  readonly sentMessages: string[]
  readonly customMessages: SentMessage[]
  readonly usages: unknown[]
  readonly notifications: string[]
  readonly statuses: Map<string, string | undefined>
  readonly widgets: Map<string, string[] | undefined>
  readonly selectQueue: (string | undefined)[]
  readonly inputQueue: (string | undefined)[]
  makeCtx: (options?: CtxOptions) => ExtensionToolContext
  makeCmdCtx: (options?: CtxOptions) => ExtensionCommandContext
  emit: (eventName: string, event: unknown, ctx: ExtensionContext) => Promise<unknown[]>
}

export const DEFAULT_MODELS: readonly MockModel[] = [
  { provider: 'anthropic', id: 'claude-opus-5-5', reasoning: true },
  { provider: 'google', id: 'gemini-4-neon', reasoning: true }
]

const HAS_UI_KEY = 'hasUI'

function asStub<T>(obj: Record<string, unknown>): T {
  const result: T = Object.assign(Object.create(null), obj)
  return result
}

export function extractFirstText(result: { content: readonly unknown[] } | undefined): string {
  const first = result?.content[0]
  if (typeof first === 'object' && first !== null && 'text' in first && typeof first.text === 'string') {
    return first.text
  }
  return ''
}

export function extractTaskId(result: { details?: unknown } | undefined): string {
  const details = result?.details
  if (typeof details === 'object' && details !== null && 'taskId' in details && typeof details.taskId === 'string') {
    return details.taskId
  }
  return ''
}

interface Sinks {
  readonly tools: Map<string, ToolDefinition>
  readonly commands: Map<string, Omit<RegisteredCommand, 'name' | 'sourceInfo'>>
  readonly handlers: Map<string, EventHandler[]>
  readonly entries: BranchEntry[]
  readonly sentMessages: string[]
  readonly customMessages: SentMessage[]
  readonly usages: unknown[]
}

function buildApi(s: Sinks): ExtensionAPI {
  return asStub<ExtensionAPI>({
    on(event: string, handler: EventHandler) {
      s.handlers.set(event, [...(s.handlers.get(event) ?? []), handler])
      return () => undefined
    },
    registerTool: (tool: ToolDefinition) => {
      if (s.tools.has(tool.name)) throw new Error(`Tool registered twice: ${tool.name}`)
      s.tools.set(tool.name, tool)
    },
    registerCommand: (name: string, options: Omit<RegisteredCommand, 'name' | 'sourceInfo'>) => {
      if (s.commands.has(name)) throw new Error(`Command registered twice: ${name}`)
      s.commands.set(name, options)
    },
    appendEntry: (customType: string, data?: unknown) => s.entries.push({ type: 'custom', customType, data }),
    appendUsage: (record: unknown) => s.usages.push(record),
    sendUserMessage: (content: string) => s.sentMessages.push(content),
    sendMessage: (message: SentMessage['message'], options: unknown) => s.customMessages.push({ message, options })
  })
}

function createSinks(): Sinks {
  return {
    tools: new Map(),
    commands: new Map(),
    handlers: new Map(),
    entries: [],
    sentMessages: [],
    customMessages: [],
    usages: []
  }
}

function makeEmit(sinks: Sinks): ExtensionHarness['emit'] {
  return async (eventName, event, ctx) => {
    const results: unknown[] = []
    for (const fn of sinks.handlers.get(eventName) ?? []) results.push(await fn(event, ctx))
    return results
  }
}

export function createExtensionHarness(cwd: string): ExtensionHarness {
  const sinks = createSinks()
  const notifications: string[] = []
  const statuses = new Map<string, string | undefined>()
  const widgets = new Map<string, string[] | undefined>()
  const selectQueue: (string | undefined)[] = []
  const inputQueue: (string | undefined)[] = []

  pstackPiAdaptor(buildApi(sinks))

  const makeCtx = (options: CtxOptions = {}): ExtensionToolContext => {
    const models = options.models ?? DEFAULT_MODELS
    return asStub<ExtensionToolContext>({
      cwd,
      [HAS_UI_KEY]: options.hasUi ?? true,
      mode: options.mode ?? 'tui',
      model: models[0],
      thinkingLevel: 'medium',
      isIdle: () => options.idle ?? true,
      isProjectTrusted: () => options.trusted ?? true,
      scopedModels: (options.scoped ?? []).map((model) => ({ model })),
      sessionManager: { getBranch: () => [...sinks.entries], getSessionFile: () => options.sessionFile },
      modelRegistry: { getAvailable: () => [...models] },
      ui: {
        notify: (msg: string) => notifications.push(msg),
        setStatus: (key: string, val: string | undefined) => statuses.set(key, val),
        setWidget: (key: string, val: string[] | undefined) => widgets.set(key, val),
        select: async () => selectQueue.shift(),
        input: async () => inputQueue.shift()
      }
    })
  }

  const makeCmdCtx = (options: CtxOptions = {}): ExtensionCommandContext =>
    asStub<ExtensionCommandContext>({ ...makeCtx(options) })

  return {
    tools: sinks.tools,
    commands: sinks.commands,
    entries: sinks.entries,
    sentMessages: sinks.sentMessages,
    customMessages: sinks.customMessages,
    usages: sinks.usages,
    notifications,
    statuses,
    widgets,
    selectQueue,
    inputQueue,
    makeCtx,
    makeCmdCtx,
    emit: makeEmit(sinks)
  }
}
