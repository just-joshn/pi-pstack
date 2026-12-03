import type { AgentToolUpdateCallback } from '@earendil-works/pi-coding-agent'

import { sanitizeTerminal } from '../lib/text.ts'
import { emptyUsage, type WorkerUsage } from '../lib/usage.ts'
import { errorMessage } from '../lib/validation.ts'
import type { ForegroundSettlement } from './background.ts'
import type { WorkerActivity } from './worker-process.ts'

export type TerminalProgress = { usage: WorkerUsage; report: string; summary: string } & (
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

const SUMMARY_LIMIT = 3_000
const REASON_LIMIT = 300

export const isTerminal = (worker: WorkerDetail): worker is WorkerDetail & TerminalProgress =>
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

function progressText(workers: readonly WorkerDetail[]) {
  return workers
    .map((worker) => {
      if (worker.status !== 'running') return `Worker ${worker.id}: ${worker.status}`
      const { tool, preview } = worker.activity
      return `Worker ${worker.id}: ${tool ?? 'working'}${preview ? ` ${preview}` : ''}`
    })
    .join('\n')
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
    } catch (error) {
      process.stderr.write(`worker progress update failed: ${sanitizeTerminal(errorMessage(error), REASON_LIMIT)}\n`)
    }
  }
}
