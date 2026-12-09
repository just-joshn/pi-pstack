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
}

export type EventHandler = (event: unknown, ctx: ExtensionContext) => Promise<unknown> | unknown
export type MockModel = { readonly provider: string; readonly id: string; readonly reasoning: boolean }

export interface ExtensionHarness {
  readonly tools: Map<string, ToolDefinition>
  readonly commands: Map<string, Omit<RegisteredCommand, 'name' | 'sourceInfo'>>
  readonly entries: BranchEntry[]
  readonly sentMessages: string[]
  readonly notifications: string[]
  readonly statuses: Map<string, string | undefined>
  readonly widgets: Map<string, string[] | undefined>
  readonly selectQueue: (string | undefined)[]
  readonly inputQueue: (string | undefined)[]
  makeCtx: (hasUi?: boolean, models?: readonly MockModel[]) => ExtensionToolContext
  makeCmdCtx: (hasUi?: boolean) => ExtensionCommandContext
  emit: (eventName: string, event: unknown, ctx: ExtensionContext) => Promise<unknown[]>
}

const DEFAULT_MODELS: readonly MockModel[] = [
  { provider: 'anthropic', id: 'claude-opus-4-6', reasoning: true },
  { provider: 'google', id: 'gemini-3-pro', reasoning: false }
]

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

function buildApi(
  tools: Map<string, ToolDefinition>,
  commands: Map<string, Omit<RegisteredCommand, 'name' | 'sourceInfo'>>,
  handlers: Map<string, EventHandler[]>,
  entries: BranchEntry[],
  sentMessages: string[]
): ExtensionAPI {
  return asStub<ExtensionAPI>({
    on(event: string, handler: EventHandler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => undefined
    },
    registerTool(tool: ToolDefinition) {
      tools.set(tool.name, tool)
    },
    registerCommand(name: string, options: Omit<RegisteredCommand, 'name' | 'sourceInfo'>) {
      commands.set(name, options)
    },
    appendEntry(customType: string, data?: unknown) {
      entries.push({ type: 'custom', customType, data })
    },
    sendUserMessage(content: string) {
      sentMessages.push(content)
    }
  })
}

export function createExtensionHarness(cwd: string): ExtensionHarness {
  const tools = new Map<string, ToolDefinition>()
  const commands = new Map<string, Omit<RegisteredCommand, 'name' | 'sourceInfo'>>()
  const handlers = new Map<string, EventHandler[]>()
  const entries: BranchEntry[] = []
  const sentMessages: string[] = []
  const notifications: string[] = []
  const statuses = new Map<string, string | undefined>()
  const widgets = new Map<string, string[] | undefined>()
  const selectQueue: (string | undefined)[] = []
  const inputQueue: (string | undefined)[] = []

  pstackPiAdaptor(buildApi(tools, commands, handlers, entries, sentMessages))

  const makeCtx = (hasUi = true, models: readonly MockModel[] = DEFAULT_MODELS): ExtensionToolContext =>
    asStub<ExtensionToolContext>({
      cwd,
      ...Object.fromEntries([['hasUI', hasUi]]),
      sessionManager: { getBranch: () => [...entries] },
      modelRegistry: { getAvailable: () => [...models] },
      ui: {
        notify: (msg: string) => notifications.push(msg),
        setStatus: (key: string, val: string | undefined) => statuses.set(key, val),
        setWidget: (key: string, val: string[] | undefined) => widgets.set(key, val),
        select: async () => selectQueue.shift(),
        input: async () => inputQueue.shift()
      }
    })

  const makeCmdCtx = (hasUi = true): ExtensionCommandContext => asStub<ExtensionCommandContext>({ ...makeCtx(hasUi) })

  const emit = async (eventName: string, event: unknown, ctx: ExtensionContext): Promise<unknown[]> => {
    const results: unknown[] = []
    for (const fn of handlers.get(eventName) ?? []) {
      results.push(await fn(event, ctx))
    }
    return results
  }

  return {
    tools,
    commands,
    entries,
    sentMessages,
    notifications,
    statuses,
    widgets,
    selectQueue,
    inputQueue,
    makeCtx,
    makeCmdCtx,
    emit
  }
}
