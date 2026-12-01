import assert from 'node:assert/strict'
import { access, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import type { ExtensionToolContext } from '@earendil-works/pi-coding-agent'

// The harness comes first: it pins the Pi binary before src/support.ts reads it.
import { scriptedModel, type workspace } from './harness.ts'
import { backgroundWorkers } from '../../../src/internal/background.ts'
import { registerDelegation } from '../../../src/internal/delegate.ts'
import { busyPaths } from '../../../src/internal/worktrees.ts'
import { fixture } from '../../integration/fixture.ts'
import { model, testContext, testPi, testRegistry } from '../../integration/pi-fixture.ts'

interface Tool {
  execute(
    id: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: ExtensionToolContext
  ): Promise<{ content: { type: string; text?: string }[]; isError?: boolean }>
}
export interface Operator {
  /** Answer to every approval dialog; its text is kept in `prompts`. */
  confirm?: boolean | ((message: string) => boolean | Promise<boolean>)
  interactive?: boolean
  trusted?: boolean
  /** False makes the scripted model look built in, so a call gets past model checks that need its extension. */
  providedByExtension?: boolean
}

/** The real pstack_delegate tool in a parent whose only model is the offline scripted one. */
export function delegation(ws: Awaited<ReturnType<typeof workspace>>, operator: Operator = {}) {
  const { confirm = false, interactive = true, trusted = true, providedByExtension = true } = operator
  const tools = new Map<string, Tool>()
  const entries: { customType: string; data: unknown }[] = []
  const prompts: string[] = []
  const source = { path: scriptedModel, source: 'local', scope: 'user', origin: 'top-level' } as const
  const pi = testPi({
    registerTool: (tool) => {
      tools.set(tool.name, tool)
    },
    appendEntry: (customType, data) => {
      entries.push({ customType, data })
    },
    getThinkingLevel: () => 'off',
    getCommands: () => [{ name: 'scripted', source: 'extension', sourceInfo: source }]
  })
  registerDelegation(pi, busyPaths(), backgroundWorkers())
  const tool = tools.get('pstack_delegate')
  assert(tool)
  const parentModel = model('scripted', 'echo')
  const registry = testRegistry()
  registry.getAvailable = () => [parentModel]
  registry.getRegisteredProviderIds = () => (providedByExtension ? ['scripted'] : [])
  const ctx = testContext({
    cwd: ws.project,
    mode: 'tui',
    ['hasUI']: interactive,
    model: parentModel,
    scopedModels: [],
    modelRegistry: registry,
    isProjectTrusted: () => trusted,
    ui: {
      ...testContext().ui,
      confirm: async (_title: string, message: string) => {
        prompts.push(message)
        return typeof confirm === 'function' ? confirm(message) : confirm
      }
    }
  })
  return {
    prompts,
    entries,
    call: (params: object) => tool.execute('call', params, undefined, undefined, ctx)
  }
}

/** The single worker's outcome: its report summary, session directory and checkout. */
export function onlyWorker(response: Awaited<ReturnType<ReturnType<typeof delegation>['call']>>) {
  const [block] = response.content
  assert(block?.text !== undefined)
  const [first] = fixture('Delegated', JSON.parse(block.text)).outputs
  assert(first?.status === 'fulfilled', JSON.stringify(first))
  return first.value
}

export const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false
  )
/** Names of the worker directories a delegate call created under the parent's artifacts. */
export async function workerDirectories(ws: Awaited<ReturnType<typeof workspace>>) {
  const root = join(ws.agent, 'pstack', 'sessions')
  const sessions = await readdir(root).catch(() => [])
  const batches = await Promise.all(sessions.map((id) => readdir(join(root, id, 'workers')).catch(() => [])))
  return batches.flat()
}
