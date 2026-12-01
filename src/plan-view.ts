import type { Theme } from '@earendil-works/pi-coding-agent'
import { Text } from '@earendil-works/pi-tui'

import { closedTasks, isPlan, type Plan, type TaskStatus } from './lib/state.ts'
import { sanitizeTerminal } from './lib/text.ts'

type PlanTheme = Pick<Theme, 'fg'>

const marks: Record<TaskStatus, [mark: string, color: Parameters<PlanTheme['fg']>[0]]> = {
  pending: ['[ ]', 'muted'],
  active: ['[>]', 'accent'],
  done: ['[x]', 'success'],
  blocked: ['[!]', 'error'],
  skipped: ['[-]', 'dim']
}

const WIDGET_TASKS = 8
const WIDGET_TASK_LENGTH = 80
const CHECKLIST_TASK_LENGTH = 128
const taskLabel = (text: string, limit: number) => sanitizeTerminal(text, limit).replace(/\s+/g, ' ')

export function planWidget(plan: Plan | null) {
  if (!plan) return undefined
  const lines = plan.tasks.slice(0, WIDGET_TASKS).map((t) => {
    const label = taskLabel(t.text, WIDGET_TASK_LENGTH)
    return `${marks[t.status][0]} ${t.id}. ${label}`
  })
  if (plan.tasks.length > WIDGET_TASKS) lines.push(`${plan.tasks.length - WIDGET_TASKS} more steps in pstack_plan show`)
  return lines
}

export function planChecklist(plan: unknown, theme: PlanTheme) {
  if (!isPlan(plan)) return new Text(theme.fg('muted', 'No plan'), 0, 0)
  const title = theme.fg('toolTitle', `${plan.route} ${closedTasks(plan)}/${plan.tasks.length}`)
  const lines = plan.tasks.map((t) => {
    const [mark, color] = marks[t.status]
    return theme.fg(color, `${mark} ${t.id}. ${taskLabel(t.text, CHECKLIST_TASK_LENGTH)}`)
  })
  const finished = plan.finishedEvidence === undefined ? [] : [theme.fg('success', 'Finished')]
  return new Text([title, ...lines, ...finished].join('\n'), 0, 0)
}

export function planCall(
  args: { action: string; route?: string; goal?: string; task?: number; status?: string },
  theme: PlanTheme
) {
  const change =
    args.action === 'update'
      ? `${args.task ?? '?'} → ${args.status ?? '?'}`
      : [args.route, args.goal].filter(Boolean).join(': ')
  const title = theme.fg('toolTitle', `pstack_plan ${args.action}`)
  return new Text(change ? `${title} ${theme.fg('dim', change)}` : title, 0, 0)
}

export function planResult(
  output: { content: { type: string; text?: string }[]; details: unknown },
  isError: boolean,
  theme: PlanTheme
) {
  if (!isError) return planChecklist(output.details, theme)
  const message = output.content.map((block) => block.text ?? '').join('\n')
  return new Text(theme.fg('error', message), 0, 0)
}
