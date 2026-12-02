import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import type { ExtensionCommandContext, ExtensionToolContext } from '@earendil-works/pi-coding-agent'

import { isRecord } from '../../src/lib/validation.ts'
import { testContext, testPi } from './pi-fixture.ts'

export type Content = { type: string; text?: string }[]
export interface Tool {
  name: string
  execute(
    id: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ((update: { content: Content; details?: unknown }) => void) | undefined,
    ctx: ExtensionToolContext
  ): Promise<{ content: Content; details?: unknown; isError?: boolean }>
}
export type Context = ExtensionCommandContext & ExtensionToolContext
export type Handler = (...args: never[]) => unknown
export type Sent = { message: Record<string, unknown>; options: unknown }

export function fakeHost(root: string, { ui, wakeFails }: { ui: boolean; wakeFails: boolean }) {
  const tools = new Map<string, Tool>()
  const events = new Map<string, Handler>()
  const entries: { customType: string; data: unknown }[] = []
  const sent: Sent[] = []
  const statuses: [key: string, text: string | undefined][] = []
  const wake = Promise.withResolvers<Sent>()
  const pi = testPi({
    registerTool: (tool) => {
      tools.set(tool.name, tool)
    },
    on: (name: string, handler: Handler) => {
      events.set(name, handler)
      return () => events.delete(name)
    },
    appendEntry: (customType, data) => {
      entries.push({ customType, data })
    },
    sendMessage: (message, options) => {
      const entry = { message: { ...message }, options }
      sent.push(entry)
      wake.resolve(entry)
      if (wakeFails) throw new Error('stale extension context')
    }
  })
  const base = testContext()
  const ctx: Context = {
    ...base,
    cwd: root,
    mode: ui ? 'tui' : 'print',
    ['hasUI']: ui,
    sessionManager: { ...base.sessionManager, getSessionId: () => 'session-1' },
    ui: { ...base.ui, setStatus: (key: string, text: string | undefined) => void statuses.push([key, text]) }
  }
  const shutdown = async () => {
    const handler = events.get('session_shutdown')
    if (handler) await Reflect.apply(handler, undefined, [])
  }
  return { pi, ctx, tools, entries, sent, statuses, wake: wake.promise, shutdown }
}

export function toolCaller(tool: Tool, ctx: Context) {
  return (params: object, signal?: AbortSignal) => {
    const updates: string[] = []
    const waiters: { pattern: RegExp; resolve: () => void }[] = []
    const onUpdate = (update: { content: Content }) => {
      const text = update.content[0]?.text ?? ''
      updates.push(text)
      for (const waiter of waiters) if (waiter.pattern.test(text)) waiter.resolve()
    }
    const until = (pattern: RegExp) =>
      updates.some((text) => pattern.test(text))
        ? Promise.resolve()
        : new Promise<void>((resolve) => waiters.push({ pattern, resolve }))
    return { done: tool.execute('call', params, signal, onUpdate, ctx), updates, until }
  }
}

export async function readJson(path: string) {
  const value: unknown = JSON.parse(await readFile(path, 'utf8'))
  assert(isRecord(value))
  return value
}
