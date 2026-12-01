import {
  type AgentToolUpdateCallback,
  type ExtensionAPI,
  getMarkdownTheme,
  type Theme,
  type ThemeColor
} from '@earendil-works/pi-coding-agent'
import { Container, Markdown, Spacer, Text } from '@earendil-works/pi-tui'

import type { WorkerActivity } from './internal/worker-process.ts'
import { closedTasks, isPlan, type Plan, type State, type TaskStatus } from './lib/state.ts'
import { sanitizeTerminal } from './lib/text.ts'
import { emptyUsage, type WorkerUsage } from './lib/usage.ts'
import { isRecord } from './lib/validation.ts'

export type ForegroundSettlement =
  | { state: 'done' }
  | { state: 'failed'; error: string }
  | { state: 'stopped'; error?: string }
  | { state: 'write-failed'; error: string }

export interface RenderTheme {
  fg(color: ThemeColor, text: string): string
  bold(text: string): string
}

export interface WorkerWidgetEntry {
  id: string
  state: string
}

export interface PlanWidgetContext {
  workers?: readonly WorkerWidgetEntry[]
  loop?: boolean
  verification?: string
}

type PlanTheme = Pick<Theme, 'fg'>

const marks: Record<TaskStatus, [mark: string, color: ThemeColor]> = {
  pending: ['[ ]', 'muted'],
  active: ['[>]', 'accent'],
  done: ['[x]', 'success'],
  blocked: ['[!]', 'error'],
  skipped: ['[-]', 'dim']
}

const WIDGET_TASKS = 8
const WIDGET_TASK_LENGTH = 80
const CHECKLIST_TASK_LENGTH = 128
const FALLBACK_LIMIT = 50_000
const SUMMARY_LIMIT = 3_000
const REASON_LIMIT = 300
const CALL_LABEL_LIMIT = 64
const CALL_DETAIL_LIMIT = 120
const COLLAPSED_SUMMARY_LINES = 3
const THOUSAND = 1_000
const TEN_THOUSAND = 10_000
const MILLION = 1_000_000
const COST_DECIMALS = 4
const DECISION_CARD_LIMIT = 220
const SHORT_SHA_LENGTH = 8
const WORKER_ID_PAD = 18

export const DECISION_ENTRY = 'pstack.decision'
const VERDICT_ENTRY = 'pstack.verdict'
const AUTHORIZATION_ENTRY = 'pstack.authorization'

const taskLabel = (value: string, limit: number) => sanitizeTerminal(value, limit).replace(/\s+/g, ' ')

export function statusLine({ mode, plan, wake }: State, workerCount = 0) {
  if (!mode && !plan && !wake?.running) return undefined
  if (!plan) return `pstack · ${mode ? 'on' : 'off'}${wake?.running ? ' · loop' : ''}`
  const parts = ['pstack', plan.route, `${closedTasks(plan)}/${plan.tasks.length} steps`]
  if (plan.phase === 'paused') parts.push('paused')
  if (workerCount > 0) parts.push(`${workerCount} worker${workerCount === 1 ? '' : 's'}`)
  if (wake?.running) parts.push('loop')
  return parts.join(' · ')
}

export function planWidget(plan: Plan | null, context: PlanWidgetContext = {}) {
  if (!plan) return undefined
  const workers = context.workers ?? []
  const workerSuffix = workers.length ? ` · ${workers.length} worker${workers.length === 1 ? '' : 's'}` : ''
  const lines = [`pstack · ${plan.route} · ${closedTasks(plan)}/${plan.tasks.length} steps${workerSuffix}`, '']
  for (const task of plan.tasks.slice(0, WIDGET_TASKS)) {
    const label = taskLabel(task.text, WIDGET_TASK_LENGTH)
    lines.push(`${marks[task.status][0]} ${task.id}. ${label}`)
  }
  if (plan.tasks.length > WIDGET_TASKS) lines.push(`${plan.tasks.length - WIDGET_TASKS} more steps in pstack_plan show`)
  if (workers.length) {
    lines.push('', 'Workers')
    for (const worker of workers) lines.push(`  ${worker.id.padEnd(WORKER_ID_PAD)} ${worker.state}`)
  }
  lines.push('', `Loop: ${context.loop ? 'active' : 'inactive'}`, `Verification: ${context.verification ?? 'pending'}`)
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

type TerminalProgress = { usage: WorkerUsage; report: string; summary: string } & (
  | { status: 'success' }
  | { status: 'stopped' }
  | { status: 'failed'; reason: string }
)
export type WorkerProgress = { status: 'queued' } | { status: 'running'; activity: WorkerActivity } | TerminalProgress
export type WorkerDetail = { id: string; model: string } & WorkerProgress

export interface WorkerDetails {
  workers: WorkerDetail[]
  judgment?: string
}

const isTerminal = (worker: WorkerDetail): worker is WorkerDetail & TerminalProgress =>
  worker.status === 'success' || worker.status === 'failed' || worker.status === 'stopped'

function row(id: string, model: string, progress: WorkerProgress): WorkerDetail {
  if (progress.status === 'queued' || progress.status === 'running') return { id, model, ...progress }
  const common = {
    id,
    model,
    usage: progress.usage,
    report: progress.report,
    summary:
      sanitizeTerminal(progress.summary, SUMMARY_LIMIT) +
      (progress.summary.length > SUMMARY_LIMIT
        ? `\n[Report shortened. Read ${progress.report} for the retained report.]`
        : '')
  }
  if (progress.status === 'failed')
    return { ...common, status: 'failed', reason: sanitizeTerminal(progress.reason, REASON_LIMIT) }
  return { ...common, status: progress.status }
}

export class WorkerLog {
  readonly #rows = new Map<string, WorkerDetail & { pending?: TerminalProgress }>()
  readonly #emit: AgentToolUpdateCallback<WorkerDetails> | undefined

  constructor(emit: AgentToolUpdateCallback<WorkerDetails> | undefined) {
    this.#emit = emit
  }

  plan(workers: readonly { id: string; model: string }[]) {
    for (const { id, model } of workers) this.#rows.set(id, { id, model, status: 'queued' })
    this.#publish()
  }

  update(id: string, model: string, progress: WorkerProgress) {
    this.#rows.set(id, row(id, model, progress))
    this.#publish()
  }

  stage(id: string, model: string, pending: TerminalProgress) {
    this.#rows.set(id, { id, model, status: 'running', activity: { tool: 'finalizing', preview: '' }, pending })
    this.#publish()
  }

  readonly finish = (id: string, settlement: ForegroundSettlement) => {
    const worker = this.#rows.get(id)
    if (!worker) return
    const { model, pending } = worker
    const fields = pending ?? { usage: emptyUsage(), report: '', summary: '' }
    if (settlement.state === 'done') this.update(id, model, { ...fields, status: 'success' })
    else if (settlement.state === 'stopped' || (settlement.state === 'failed' && pending?.status === 'stopped'))
      this.update(id, model, { ...fields, status: 'stopped' })
    else
      this.update(id, model, {
        ...fields,
        status: 'failed',
        reason: settlement.state === 'failed' && pending?.status === 'failed' ? pending.reason : settlement.error
      })
  }

  details(): WorkerDetails {
    return { workers: Array.from(this.#rows.values(), ({ pending: _pending, ...worker }) => worker) }
  }

  #publish() {
    if (!this.#emit) return
    const workers = this.details().workers.map((worker) => (isTerminal(worker) ? { ...worker, summary: '' } : worker))
    try {
      this.#emit({ content: [{ type: 'text', text: progressText(workers) }], details: { workers } })
    } catch {
      return
    }
  }
}

function progressText(workers: readonly WorkerDetail[]) {
  return workers
    .map((worker) => {
      if (worker.status !== 'running') return `Worker ${worker.id}: ${worker.status}`
      const { tool, preview } = worker.activity
      return `Worker ${worker.id}: ${tool ?? 'working'}${preview ? ` ${preview}` : ''}`
    })
    .join('\n')
}

const formatTokens = (count: number) =>
  count < THOUSAND
    ? String(count)
    : count < TEN_THOUSAND
      ? `${(count / THOUSAND).toFixed(1)}k`
      : count < MILLION
        ? `${Math.round(count / THOUSAND)}k`
        : `${(count / MILLION).toFixed(1)}M`

export function formatUsage(usage: WorkerUsage, model?: string) {
  const parts: string[] = []
  if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? 's' : ''}`)
  if (usage.input) parts.push(`↑${formatTokens(usage.input)}`)
  if (usage.output) parts.push(`↓${formatTokens(usage.output)}`)
  if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`)
  if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`)
  if (usage.cost !== null) parts.push(`${usage.missingCost ? 'partial ' : ''}$${usage.cost.toFixed(COST_DECIMALS)}`)
  if (usage.contextTokens !== null) parts.push(`ctx:${formatTokens(usage.contextTokens)}`)
  if (model) parts.push(model)
  return parts.join(' ')
}

const icon = (worker: WorkerDetail, theme: RenderTheme) => {
  if (worker.status === 'queued' || worker.status === 'running') return theme.fg('warning', '⏳')
  if (worker.status === 'failed') return theme.fg('error', '✗')
  if (worker.status === 'stopped') return theme.fg('muted', '■')
  return theme.fg('success', '✓')
}

function summaryLine(workers: readonly WorkerDetail[], theme: RenderTheme) {
  const running = workers.filter((w) => w.status === 'running').length
  const queued = workers.filter((w) => w.status === 'queued').length
  const failed = workers.filter((w) => w.status === 'failed' || w.status === 'stopped').length
  const done = workers.length - running - queued
  const status =
    running || queued
      ? `${done}/${workers.length} done, ${running} running, ${queued} queued`
      : `${workers.length - failed}/${workers.length} succeeded`
  const lead =
    running || queued ? theme.fg('warning', '⏳') : failed ? theme.fg('error', '✗') : theme.fg('success', '✓')
  return `${lead} ${theme.fg('toolTitle', theme.bold('pstack workers'))} ${theme.fg('accent', status)}`
}

export function renderWorkerCall(
  args: {
    mode: string
    tasks?: readonly string[]
    role?: string
    remote?: string
    resume?: string
    background?: boolean
  },
  theme: RenderTheme
) {
  const mode = sanitizeTerminal(args.mode, CALL_LABEL_LIMIT).replace(/\s+/g, ' ')
  const parts = [
    args.resume ? 'resume' : undefined,
    args.role ? sanitizeTerminal(args.role, CALL_LABEL_LIMIT).replace(/\s+/g, ' ') : undefined,
    args.remote ? `remote:${sanitizeTerminal(args.remote, CALL_LABEL_LIMIT).replace(/\s+/g, ' ')}` : undefined,
    args.background ? 'background' : undefined,
    args.tasks?.length ? `${args.tasks.length} task${args.tasks.length === 1 ? '' : 's'}` : undefined
  ].filter((part): part is string => part !== undefined)
  const title = theme.fg('toolTitle', `pstack_delegate ${mode}`)
  const detail = sanitizeTerminal(parts.join(' · '), CALL_DETAIL_LIMIT)
  return new Text(detail ? `${title} ${theme.fg('dim', detail)}` : title, 0, 0)
}

function reportBody(summary: string, expanded: boolean) {
  const value = summary.trim()
  if (!value) return ''
  return expanded ? value : value.split('\n').slice(0, COLLAPSED_SUMMARY_LINES).join('\n')
}

export function renderWorkerResult(
  workers: readonly WorkerDetail[],
  fallback: string,
  expanded: boolean,
  theme: RenderTheme,
  hint = '',
  judgment?: string
) {
  if (!workers.length) return new Text(sanitizeTerminal(fallback, FALLBACK_LIMIT), 0, 0)
  const container = new Container()
  container.addChild(new Text(summaryLine(workers, theme), 0, 0))
  for (const worker of workers) {
    const details: string[] = []
    if (worker.status === 'running') {
      const { tool, preview } = worker.activity
      details.push(theme.fg('muted', tool ?? 'working') + (preview ? theme.fg('dim', ` ${preview}`) : ''))
    }
    if (worker.status === 'failed') details.push(theme.fg('error', `Error: ${worker.reason}`))
    if (isTerminal(worker)) {
      const usage = formatUsage(worker.usage, worker.model)
      if (usage) details.push(theme.fg('dim', usage))
      if (expanded && worker.report) details.push(theme.fg('muted', 'report ') + theme.fg('dim', worker.report))
    }
    container.addChild(new Spacer(1))
    container.addChild(
      new Text(`${icon(worker, theme)} ${theme.fg('accent', worker.id)} ${theme.fg('muted', worker.status)}`, 0, 0)
    )
    for (const line of details) container.addChild(new Text(line, 0, 0))
    if (!isTerminal(worker)) continue
    const report = reportBody(worker.summary, expanded)
    if (report) {
      container.addChild(new Spacer(1))
      container.addChild(expanded ? new Markdown(report, 0, 0, getMarkdownTheme()) : new Text(report, 0, 0))
    }
  }
  if (judgment)
    container.addChild(new Text(theme.fg('accent', `Judgment: ${sanitizeTerminal(judgment, REASON_LIMIT)}`), 0, 0))
  if (!expanded && hint) {
    container.addChild(new Spacer(1))
    container.addChild(new Text(theme.fg('muted', hint), 0, 0))
  }
  return container
}

function auditCard(line: string, theme: PlanTheme) {
  return new Text(theme.fg('dim', sanitizeTerminal(line, DECISION_CARD_LIMIT).replace(/\s+/g, ' ')), 0, 0)
}

function authorizationDetail(data: Record<string, unknown>) {
  const { action } = data
  if ((action === 'start-run' || action === 'resume-run') && typeof data.route === 'string')
    return [data.route, typeof data.goal === 'string' ? data.goal : ''].filter(Boolean).join(' | ')
  if (action === 'ship' && typeof data.base === 'string' && Array.isArray(data.targets)) {
    const prs = data.targets
      .filter((t): t is Record<string, unknown> => isRecord(t) && typeof t.number === 'number')
      .map((t) => `#${t.number}`)
    return prs.length ? `${data.base} | ${prs.join(', ')}` : data.base
  }
  if (action === 'mcp-worker' && Array.isArray(data.servers)) {
    const names = data.servers
      .filter((s): s is Record<string, unknown> => isRecord(s) && typeof s.name === 'string')
      .map((s) => s.name)
    return names.join(', ')
  }
  if (action === 'remove-worktree' && typeof data.path === 'string')
    return [data.path, typeof data.head === 'string' ? data.head.slice(0, SHORT_SHA_LENGTH) : '']
      .filter(Boolean)
      .join(' | ')
  if (action === 'start-loop' && typeof data.seconds === 'number') {
    const cadence = typeof data.max === 'number' ? `${data.seconds}s x${data.max}` : `${data.seconds}s`
    return [cadence, typeof data.predicate === 'string' ? data.predicate : ''].filter(Boolean).join(' | ')
  }
  return ''
}

export function registerAuditCards(pi: ExtensionAPI) {
  pi.registerEntryRenderer(DECISION_ENTRY, (entry, _options, theme) => {
    const data: unknown = entry.data
    if (!isRecord(data)) return undefined
    const { phase, decision, result } = data
    if (typeof phase !== 'string' || typeof decision !== 'string' || typeof result !== 'string') return undefined
    return auditCard(`${phase} | ${decision} | ${result}`, theme)
  })
  pi.registerEntryRenderer(VERDICT_ENTRY, (entry, _options, theme) => {
    const data: unknown = entry.data
    if (!isRecord(data)) return undefined
    if (data.source === 'watch-pr' && typeof data.forge === 'string' && typeof data.verdict === 'string') {
      const target = typeof data.pr === 'number' ? `${data.forge} #${data.pr}` : data.forge
      return auditCard(`watch-pr | ${target} | ${data.verdict}`, theme)
    }
    const { number, head, verdict } = data
    if (typeof number !== 'number' || typeof head !== 'string' || typeof verdict !== 'string') return undefined
    return auditCard(`verdict | #${number} ${head.slice(0, SHORT_SHA_LENGTH)} | ${verdict}`, theme)
  })
  pi.registerEntryRenderer(AUTHORIZATION_ENTRY, (entry, _options, theme) => {
    const data: unknown = entry.data
    if (!isRecord(data) || typeof data.action !== 'string' || !data.action.trim()) return undefined
    const detail = authorizationDetail(data)
    return auditCard(detail ? `authorization | ${data.action} | ${detail}` : `authorization | ${data.action}`, theme)
  })
}
