import { performance } from 'node:perf_hooks'

import { stripTerminalSequences } from '@earendil-works/pi-tui'

import { addUsage, emptyUsage, type WorkerUsage } from '../lib/usage.ts'
import { isRecord } from '../lib/validation.ts'

export interface WorkerActivity {
  tool: string | null
  preview: string
}

export type WorkerTermination =
  | { status: 'stopped'; reason: 'cancelled' | 'timeout' }
  | { status: 'failed'; reason: string }

export type WorkerRunOutcome = ({ status: 'success' } | WorkerTermination) & {
  report: string
  diagnostics: string
  usage: WorkerUsage
}

export const REPORT_LIMIT = 65_536
export const DIAGNOSTIC_LIMIT = 16_384
const PREVIEW_LIMIT = 240
const TOOL_LABEL_LIMIT = 80
const UPDATE_INTERVAL_MS = 150
export const REPORT_NOTICE = '\n[Report truncated. Read the saved Pi session for the full message.]'

export function safePreview(value: string) {
  return stripTerminalSequences(value.slice(-2 * PREVIEW_LIMIT))
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .slice(-PREVIEW_LIMIT)
}

export interface CollectorOptions {
  expectedModel?: string | undefined
  expectedThinking?: string | undefined
  onActivity?: ((activity: WorkerActivity) => void) | undefined
  onRecord?: ((record: Record<string, unknown>) => string | undefined) | undefined
  reportNotice?: string | undefined
}

export class WorkerEventCollector {
  readonly options: CollectorOptions
  report = ''
  diagnostics = ''
  usage: WorkerUsage = emptyUsage()
  finalReason: string | undefined = undefined
  runState: 'running' | 'settled' | 'aborted' = 'running'
  tool: string | null = null
  preview = ''
  lastUpdate = -Infinity
  updateTimer: ReturnType<typeof setTimeout> | undefined = undefined
  stopped = false

  constructor(options: CollectorOptions = {}) {
    this.options = options
  }

  stopActivity() {
    this.stopped = true
    clearTimeout(this.updateTimer)
    this.updateTimer = undefined
  }

  private publish() {
    this.updateTimer = undefined
    this.lastUpdate = performance.now()
    this.options.onActivity?.({ tool: this.tool, preview: this.preview })
  }

  private scheduleUpdate() {
    if (!this.options.onActivity || this.updateTimer || this.stopped) return
    const wait = UPDATE_INTERVAL_MS - (performance.now() - this.lastUpdate)
    if (wait <= 0) this.publish()
    else this.updateTimer = setTimeout(() => this.publish(), wait)
  }

  private recordActivity(type: string, event: Record<string, unknown>, message: unknown) {
    if (!this.options.onActivity) return
    if (type === 'message_start' && isRecord(message) && message.role === 'assistant') this.preview = ''
    if (type === 'tool_execution_start' && typeof event.toolName === 'string') {
      this.tool = safePreview(event.toolName).slice(0, TOOL_LABEL_LIMIT)
      this.scheduleUpdate()
    }
    const delta = event.assistantMessageEvent
    if (
      type === 'message_update' &&
      isRecord(delta) &&
      delta.type === 'text_delta' &&
      typeof delta.delta === 'string'
    ) {
      this.preview = safePreview(this.preview + delta.delta.slice(-2 * PREVIEW_LIMIT))
      this.scheduleUpdate()
    }
  }

  private recordFinalMessage(message: Record<string, unknown>): string | undefined {
    const expected = this.options.expectedModel
    if (expected && `${String(message.provider)}/${String(message.model)}` !== expected) {
      return 'Pi reported a different model than the worker selection'
    }
    this.usage = addUsage(this.usage, message)
    this.finalReason = typeof message.stopReason === 'string' ? message.stopReason : undefined
    const content = Array.isArray(message.content) ? message.content : []
    const text = content
      .filter(isRecord)
      .filter((part) => part.type === 'text' && typeof part.text === 'string')
      .map((part) => String(part.text))
      .join('\n')
    const notice = this.options.reportNotice ?? REPORT_NOTICE
    this.report = text.length > REPORT_LIMIT ? text.slice(0, REPORT_LIMIT - notice.length) + notice : text
    if (typeof message.errorMessage === 'string')
      this.diagnostics = `${this.diagnostics}\n${message.errorMessage}\n`.slice(-DIAGNOSTIC_LIMIT)
    return undefined
  }

  ingest(event: Record<string, unknown>): string | undefined {
    const refusal = this.options.onRecord?.(event)
    if (refusal !== undefined) return refusal
    const type = typeof event.type === 'string' ? event.type : ''
    const message = event.message
    const expectedThinking = this.options.expectedThinking
    if (expectedThinking) {
      const reportedThinking =
        type === 'thinking_level_changed' && typeof event.level === 'string'
          ? event.level
          : type === 'entry_appended' &&
              isRecord(event.entry) &&
              event.entry.type === 'thinking_level_change' &&
              typeof event.entry.thinkingLevel === 'string'
            ? event.entry.thinkingLevel
            : undefined
      if (reportedThinking !== undefined && reportedThinking !== expectedThinking) {
        return 'Pi reported a different thinking level than the worker selection'
      }
    }
    if (type === 'agent_start') {
      this.runState = 'running'
      this.finalReason = undefined
    }
    if (type === 'agent_settled') {
      if (typeof event.aborted !== 'boolean') return 'invalid agent_settled record'
      this.runState = event.aborted ? 'aborted' : 'settled'
    }
    this.recordActivity(type, event, message)
    if (type === 'message_end' && isRecord(message) && message.role === 'assistant') {
      return this.recordFinalMessage(message)
    }
    return undefined
  }

  failureReason(): string | undefined {
    if (this.runState === 'aborted' || this.finalReason === 'aborted') return 'worker aborted'
    if (this.runState !== 'settled' || !this.finalReason) return 'worker did not settle with a final assistant message'
    if (this.finalReason === 'length') return 'worker reached its output token limit'
    if (this.finalReason !== 'stop') return 'worker ended with an error'
    return undefined
  }
}
