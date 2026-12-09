import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'

export interface TodoItem {
  readonly id: string
  readonly content: string
  readonly status: TodoStatus
}

interface TodoEntryData {
  readonly todos: readonly TodoItem[]
}

const TODO_ENTRY_TYPE = 'pstack-pi-adaptor:todos'
const STATUS_KEY = 'pstack-pi-adaptor:todos'
const MAX_TODOS = 100

const TodoStatusSchema = Type.Union([
  Type.Literal('pending'),
  Type.Literal('in_progress'),
  Type.Literal('completed'),
  Type.Literal('cancelled')
])

const TodoItemSchema = Type.Object({
  id: Type.String({ description: 'Unique identifier for this todo item' }),
  content: Type.String({ description: 'Short description of the step' }),
  status: TodoStatusSchema
})

const TodoParams = Type.Object({
  action: Type.Union([Type.Literal('set'), Type.Literal('update'), Type.Literal('list'), Type.Literal('clear')], {
    description: 'Operation: set replaces the full list, update updates one item, list reads items, clear empties it.'
  }),
  todos: Type.Optional(Type.Array(TodoItemSchema, { description: 'Full list of todos for action="set"' })),
  id: Type.Optional(Type.String({ description: 'Todo id for action="update"' })),
  status: Type.Optional(TodoStatusSchema),
  content: Type.Optional(Type.String({ description: 'Updated text for action="update"' }))
})

type TodoInput = Static<typeof TodoParams>

function formatStatusIcon(status: TodoStatus): string {
  switch (status) {
    case 'completed':
      return '[x]'
    case 'in_progress':
      return '[~]'
    case 'cancelled':
      return '[-]'
    case 'pending':
      return '[ ]'
  }
}

export function formatTodoList(todos: readonly TodoItem[]): string {
  if (todos.length === 0) return 'No todos.'
  return todos.map((item) => `${formatStatusIcon(item.status)} ${item.id}: ${item.content}`).join('\n')
}

function isTodoStatus(value: unknown): value is TodoStatus {
  return value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'cancelled'
}

function isTodoItem(value: unknown): value is TodoItem {
  if (typeof value !== 'object' || value === null) return false
  return (
    'id' in value &&
    typeof value.id === 'string' &&
    'content' in value &&
    typeof value.content === 'string' &&
    'status' in value &&
    isTodoStatus(value.status)
  )
}

function readBranchTodos(ctx: ExtensionContext): TodoItem[] {
  let latest: TodoItem[] = []
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== 'custom' || entry.customType !== TODO_ENTRY_TYPE) continue
    if (
      typeof entry.data === 'object' &&
      entry.data !== null &&
      'todos' in entry.data &&
      Array.isArray(entry.data.todos)
    ) {
      latest = entry.data.todos.filter(isTodoItem)
    }
  }
  return latest
}

function syncTodoUi(ctx: ExtensionContext, todos: readonly TodoItem[]): void {
  if (!ctx.hasUI) return
  if (todos.length === 0) {
    ctx.ui.setStatus(STATUS_KEY, undefined)
    ctx.ui.setWidget(STATUS_KEY, undefined)
    return
  }
  const completed = todos.filter((t) => t.status === 'completed').length
  ctx.ui.setStatus(STATUS_KEY, `todos ${completed}/${todos.length}`)
  ctx.ui.setWidget(
    STATUS_KEY,
    todos.map((t) => `${formatStatusIcon(t.status)} ${t.content}`)
  )
}

function applyTodoUpdate(todos: readonly TodoItem[], params: TodoInput): TodoItem[] {
  if (params.action === 'clear') return []
  if (params.action === 'set') {
    const next = params.todos ?? []
    if (next.length > MAX_TODOS) {
      throw new Error(`Todo list exceeds maximum of ${MAX_TODOS} items.`)
    }
    return next.map((item) => ({ id: item.id, content: item.content, status: item.status }))
  }
  const targetId = params.id
  if (!targetId) throw new Error('id is required for action="update".')
  const index = todos.findIndex((item) => item.id === targetId)
  const existing = index >= 0 ? todos[index] : undefined
  if (!existing) throw new Error(`Todo not found: ${targetId}`)
  const updated: TodoItem = {
    id: existing.id,
    content: params.content ?? existing.content,
    status: params.status ?? existing.status
  }
  return [...todos.slice(0, index), updated, ...todos.slice(index + 1)]
}

export function registerTodoFeature(pi: ExtensionAPI): void {
  let todos: TodoItem[] = []

  const restore = (ctx: ExtensionContext) => {
    todos = readBranchTodos(ctx)
    syncTodoUi(ctx, todos)
  }

  pi.on('session_start', async (_event, ctx) => restore(ctx))
  pi.on('session_tree', async (_event, ctx) => restore(ctx))

  pi.registerTool({
    name: 'pstack_todo',
    label: 'pstack Todo',
    description: 'Manage the branch-scoped pstack todolist (set, update, list, clear).',
    executionMode: 'sequential',
    parameters: TodoParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (params.action === 'list') {
        return { content: [{ type: 'text', text: formatTodoList(todos) }], details: { todos } }
      }
      todos = applyTodoUpdate(todos, params)
      pi.appendEntry<TodoEntryData>(TODO_ENTRY_TYPE, { todos })
      syncTodoUi(ctx, todos)
      const text = params.action === 'clear' ? 'Cleared todos.' : formatTodoList(todos)
      return { content: [{ type: 'text', text }], details: { todos } }
    }
  })

  pi.registerCommand('pstack-todos', {
    description: 'Show the current branch pstack todo list',
    handler: async (_args, ctx) => {
      if (ctx.hasUI) ctx.ui.notify(formatTodoList(todos), 'info')
    }
  })
}
