import { isRecord } from './validation.ts'

export interface WorkerUsage {
  turns: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  cost: number | null
  missingCost: boolean
  contextTokens: number | null
}

export const emptyUsage = (): WorkerUsage => ({
  turns: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: null,
  missingCost: false,
  contextTokens: null
})

const reportedCount = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

export function addUsage(usage: WorkerUsage, message: Record<string, unknown>): WorkerUsage {
  const reported = isRecord(message.usage) ? message.usage : {}
  const cost = isRecord(reported.cost) ? reported.cost.total : undefined
  return {
    turns: usage.turns + 1,
    input: usage.input + reportedCount(reported.input),
    output: usage.output + reportedCount(reported.output),
    cacheRead: usage.cacheRead + reportedCount(reported.cacheRead),
    cacheWrite: usage.cacheWrite + reportedCount(reported.cacheWrite),
    cost: isCount(cost) ? (usage.cost ?? 0) + cost : usage.cost,
    missingCost: usage.missingCost || !isCount(cost),
    contextTokens: isCount(reported.totalTokens) ? reported.totalTokens : usage.contextTokens
  }
}
