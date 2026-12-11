import { existsSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

const modeEntry = 'pstack.mode.v1'
const planEntry = 'pstack.plan.v1'
const modeFile = new URL('../skills/poteto-mode/SKILL.md', import.meta.url)
const skillRoot = fileURLToPath(new URL('../skills/', import.meta.url))
const maxTodoLength = 180
const maxTodos = 30
export function enumSchema<T extends readonly string[]>(values: T) {
  return Type.Unsafe<T[number]>({ type: 'string', enum: [...values] })
}
const status = ['pending', 'in_progress', 'completed', 'cancelled'] as const
const todoSchema = Type.Object(
  {
    content: Type.String({ minLength: 1, maxLength: maxTodoLength }),
    status: enumSchema(status)
  },
  { additionalProperties: false }
)
type Todo = { content: string; status: (typeof status)[number] }

export function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }], details: {} }
}

export function safeDisplay(text: string): string {
  return Array.from(text)
    .filter((char) => char === '\n' || char === '\t' || (char >= ' ' && !(char >= '\u007f' && char <= '\u009f')))
    .join('')
}

export function report(pi: ExtensionAPI, ctx: ExtensionContext, text: string): void {
  if (ctx.hasUI) {
    ctx.ui.notify(text)
    return
  }
  pi.sendMessage({ customType: 'pstack.notice', content: text, display: true })
  // Print mode writes only the final assistant text to stdout and drops custom messages. Pi documents stderr as
  // the channel for diagnostics in noninteractive modes.
  if (ctx.mode === 'print') process.stderr.write(`${text}\n`)
}

export function branchEntry(ctx: ExtensionContext, name: string): unknown {
  const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === 'custom' && item.customType === name)
  return entry?.type === 'custom' ? entry.data : undefined
}

function isTodo(value: unknown): value is Todo {
  if (!value || typeof value !== 'object' || !('content' in value) || !('status' in value)) return false
  const { content, status: state } = value
  return typeof content === 'string' && content.length <= maxTodoLength && status.some((value) => value === state)
}

function showTodos(ctx: ExtensionContext, items: Todo[]): void {
  if (!ctx.hasUI) return
  ctx.ui.setWidget(
    'pstack.plan',
    items.length
      ? items.map((item) => {
          const label = item.status.replace('_', ' ')
          return `[${label}] ${safeDisplay(item.content).replaceAll('\n', ' ')}`
        })
      : undefined
  )
}

// Pi writes a session file only once the session holds a message and offers extensions no way to force it.
function unsavedNote(ctx: ExtensionContext): string {
  const file = ctx.sessionManager.getSessionFile()
  if (!file) return ' This session is not saved, so the setting applies only to this run.'
  if (existsSync(file)) return ''
  return ' Pi saves this session at its first message. If this run ends before one, the setting is not kept.'
}

export function registerWorkflow(pi: ExtensionAPI): void {
  let mode = false
  let instructions: string | undefined
  const restore = (_event: unknown, ctx: ExtensionContext) => {
    mode = branchEntry(ctx, modeEntry) === true
    if (ctx.hasUI) ctx.ui.setStatus('pstack.mode', mode ? 'Poteto mode' : undefined)
    const plan = branchEntry(ctx, planEntry)
    showTodos(ctx, Array.isArray(plan) ? plan.slice(0, maxTodos).filter(isTodo) : [])
  }
  pi.on('session_start', restore)
  pi.on('session_tree', restore)

  pi.registerCommand('pstack-mode', {
    description: 'Set persistent Poteto mode on this session branch. Usage: /pstack-mode on|off|status',
    handler: async (args, ctx) => {
      const state = args.trim()
      if (state === 'on' || state === 'off') {
        if (!ctx.isIdle()) throw new Error('Change Poteto mode after the current turn settles.')
        pi.appendEntry(modeEntry, state === 'on')
        restore(undefined, ctx)
        report(pi, ctx, `Poteto mode is ${mode ? 'on' : 'off'}.${unsavedNote(ctx)}`)
        return
      }
      if (state && state !== 'status') throw new Error('Usage: /pstack-mode on|off|status')
      report(pi, ctx, `Poteto mode is ${mode ? 'on' : 'off'}.`)
    }
  })
  pi.on('input', async (event) => {
    if (event.source === 'extension') return
    const name = /^\/([a-z0-9-]+)(?=\s|$)/.exec(event.text)?.[1]
    if (!name) return
    const alias = pi.getCommands().find((command) => command.name === `skill:${name}` && command.source === 'skill')
    if (!alias) return
    const owned = await realpath(join(skillRoot, name, 'SKILL.md')).catch(() => undefined)
    if (owned && owned === (await realpath(alias.sourceInfo.path))) {
      return { action: 'transform', text: `/skill:${name}${event.text.slice(name.length + 1)}` }
    }
    return undefined
  })
  pi.on('before_agent_start', async (event) => {
    if (!mode) return
    instructions ??= (await readFile(modeFile, 'utf8')).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
    event.systemPromptOptions.sections.pstack = `${instructions}\n\nMode file: ${fileURLToPath(modeFile)}`
  })
}

export function registerWorkflowTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'pstack_plan',
    label: 'Pstack plan',
    description: 'Replace the current workflow checklist. Use at the start and update at meaningful checkpoints.',
    executionMode: 'sequential',
    parameters: Type.Object({ items: Type.Array(todoSchema, { maxItems: maxTodos }) }, { additionalProperties: false }),
    async execute(_id, { items }, signal, _update, ctx) {
      signal?.throwIfAborted()
      if (!items.every(isTodo) || items.filter(({ status }) => status === 'in_progress').length > 1) {
        throw new Error('A plan may have at most one item in progress.')
      }
      pi.appendEntry(planEntry, items)
      showTodos(ctx, items)
      return {
        ...textResult(items.map((item) => `${item.status}: ${item.content}`).join('\n') || 'Plan cleared.'),
        details: { items }
      }
    }
  })
  pi.registerTool({
    name: 'pstack_ask',
    label: 'Pstack operator choice',
    description: 'Ask the operator to make an explicit choice. No answer or a cancelled dialog grants no approval.',
    executionMode: 'sequential',
    parameters: Type.Object(
      {
        question: Type.String({ minLength: 1, maxLength: 500 }),
        choices: Type.Array(Type.String({ minLength: 1, maxLength: 150 }), { minItems: 2, maxItems: 8 })
      },
      { additionalProperties: false }
    ),
    async execute(_id, { question, choices }, signal, _update, ctx) {
      if (!ctx.hasUI)
        throw new Error('No dialog is available. Ask the operator in the conversation and wait for an answer.')
      const labels = choices.map((choice) => safeDisplay(choice).replaceAll('\n', ' '))
      if (new Set(labels).size !== labels.length || labels.some((choice) => !choice.trim()))
        throw new Error('Choices must be distinct and nonempty.')
      const answer = await ctx.ui.select(safeDisplay(question), labels, {
        timeout: 120_000,
        ...(signal ? { signal } : {})
      })
      signal?.throwIfAborted()
      if (answer === undefined || !labels.includes(answer))
        throw new Error('The operator did not select an offered choice.')
      return textResult(answer)
    }
  })
}
