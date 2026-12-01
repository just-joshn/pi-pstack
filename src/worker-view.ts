import { getMarkdownTheme, type AgentToolUpdateCallback, type ThemeColor } from '@earendil-works/pi-coding-agent'
import { Container, Markdown, Spacer, Text } from '@earendil-works/pi-tui'

import type { ForegroundSettlement } from './background.ts'
import { sanitizeTerminal } from './lib/text.ts'
import { emptyUsage, type WorkerUsage } from './lib/usage.ts'
import type { WorkerActivity } from './worker-process.ts'

export interface RenderTheme {
  fg(color: ThemeColor, text: string): string
  bold(text: string): string
}

const FALLBACK_LIMIT = 50_000
const SUMMARY_LIMIT = 3_000
const REASON_LIMIT = 300
const CALL_LABEL_LIMIT = 64
const CALL_DETAIL_LIMIT = 120
const COLLAPSED_SUMMARY_LINES = 3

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

const THOUSAND = 1_000
const TEN_THOUSAND = 10_000
const MILLION = 1_000_000
const COST_DECIMALS = 4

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
    }
    if (isTerminal(worker) && expanded && worker.report)
      details.push(theme.fg('muted', 'report ') + theme.fg('dim', worker.report))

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

function reportBody(summary: string, expanded: boolean) {
  const text = summary.trim()
  if (!text) return ''
  return expanded ? text : text.split('\n').slice(0, COLLAPSED_SUMMARY_LINES).join('\n')
}
