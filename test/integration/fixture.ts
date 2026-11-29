import Type from 'typebox'
import { checkedPayload } from './checked-payload.ts'

const context = Type.Script(`
  type TaskStatus = 'pending' | 'active' | 'done' | 'blocked' | 'skipped'
  type Task = { id: number; text: string; status: TaskStatus; evidence: string }
  type Plan = { route: string; goal: string; tasks: Task[]; finishedEvidence?: string }
  type Wake = { seconds: number; max: number; predicate: string; count: number; running: boolean; stopEvidence?: string }
  type State = { version: 1; mode: boolean; goal: string; plan: Plan | null; wake: Wake | null }
  type Summary = { mode: boolean; goal: string; plan: Plan | null; wake: Wake | null; complete: boolean }
  type Roles = {
    'feature, refactoring': string[]
    'bug-fix': string[]
    'perf-issue': string[]
    hillclimb: string[]
    'judgment and prose': string[]
    'arena runners': string[]
    'arena cross-judge pool': string[]
    'swarm workers': string[]
    'interrogate reviewers': string[]
  }
  type RoleConfig = { defaults: 3; budget: 'large' | 'medium' | 'small'; roles: Roles }
  type Setup = { config: RoleConfig; available: string[]; path: string; warning?: string }
  type Report = {
    id: string; model: string; path: string; base: string | null; report: string; transcript: string | null
    sessionDir: string; summary: string
  }
  type Outcome = { status: 'fulfilled'; value: Report } | { status: 'rejected'; reason: string }
  type Judged = { status: string; model?: string; error?: string; readAudit?: { path: string; read: boolean }[]; dropouts?: string[] }
  type Delegated = { outputs: Outcome[]; judgment?: Judged; dir: string }
  type Shipped = {
    merged: { number: number; head: string; url: string }[]; unmerged: number[]; stopped?: number
    unconfirmed?: number; reason?: string; error?: string; lookupFailure?: { number: number; error: string }
  }
`)

export function fixture<const Shape extends string>(shape: Shape, value: unknown) {
  return checkedPayload(Type.Script(context, shape), value)
}
