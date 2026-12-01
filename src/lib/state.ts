import { randomUUID } from 'node:crypto'

import revisions from '../../upstream/revisions.json' with { type: 'json' }
import { playbookSteps } from './playbooks.ts'
import { isRecord } from './validation.ts'

export const taskStatuses = ['pending', 'active', 'done', 'blocked', 'skipped'] as const
export type TaskStatus = (typeof taskStatuses)[number]
export interface Task {
  id: number
  text: string
  status: TaskStatus
  evidence: string
}
interface RunDetails {
  runId: string
  route: string
  goal: string
  sourceRevision?: string
}
type Run = RunDetails &
  ({ phase: 'active' | 'paused'; finishedEvidence?: never } | { phase: 'finished'; finishedEvidence: string })
export type Plan = Run & { tasks: Task[] }
export interface Wake {
  seconds: number
  max: number | null
  predicate: string
  count: number
  running: boolean
  nextAt?: number
  stopEvidence?: string
}
export interface State {
  version: 1
  mode: boolean
  plan: Plan | null
  wake: Wake | null
}

export const activePlan = ({ plan }: State) => (plan?.phase === 'active' ? plan : null)

export const initialState = (): State => ({
  version: 1,
  mode: false,
  plan: null,
  wake: null
})
export const isTaskStatus = (status: unknown): status is TaskStatus => taskStatuses.some((known) => known === status)
const optionalText = (value: unknown) => value === undefined || typeof value === 'string'
const isTask = (task: unknown, i: number): task is Task =>
  isRecord(task) &&
  task['id'] === i + 1 &&
  typeof task['text'] === 'string' &&
  isTaskStatus(task['status']) &&
  typeof task['evidence'] === 'string'
const hasTasks = (tasks: unknown): tasks is Task[] => Array.isArray(tasks) && tasks.length > 0 && tasks.every(isTask)
const hasRunId = (data: Record<string, unknown>): data is Record<string, unknown> & { runId: string } =>
  typeof data['runId'] === 'string' && data['runId'].length > 0
const isRunFields = (run: unknown): run is Omit<RunDetails, 'runId'> & Record<string, unknown> =>
  isRecord(run) &&
  typeof run['route'] === 'string' &&
  typeof run['goal'] === 'string' &&
  optionalText(run['sourceRevision'])
const isRun = (run: unknown): run is Run & Record<string, unknown> =>
  isRunFields(run) &&
  hasRunId(run) &&
  ((run['phase'] === 'finished' && typeof run['finishedEvidence'] === 'string') ||
    ((run['phase'] === 'active' || run['phase'] === 'paused') && run['finishedEvidence'] === undefined))
export const isPlan = (plan: unknown): plan is Plan => isRun(plan) && hasTasks(plan['tasks'])
const MIN_WAKE_SECONDS = 5
const MAX_WAKE_SECONDS = 86_400
const MAX_WAKE_ITERATIONS = 100
export const ROOT_WAKE_SECONDS = 3600

export const isRootWake = (wake: Pick<Wake, 'seconds' | 'max'>, route?: string) =>
  wake.max === null && wake.seconds === ROOT_WAKE_SECONDS && (route === undefined || route === 'autopilot-full')

const inRange = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
const isWake = (wake: unknown): wake is Wake =>
  isRecord(wake) &&
  inRange(wake['seconds'], MIN_WAKE_SECONDS, MAX_WAKE_SECONDS) &&
  ((wake['max'] === null && wake['seconds'] === ROOT_WAKE_SECONDS) || inRange(wake['max'], 1, MAX_WAKE_ITERATIONS)) &&
  inRange(wake['count'], 0, wake['max'] ?? Number.MAX_SAFE_INTEGER) &&
  typeof wake['predicate'] === 'string' &&
  typeof wake['running'] === 'boolean' &&
  (wake['nextAt'] === undefined || inRange(wake['nextAt'], 0, Number.MAX_SAFE_INTEGER)) &&
  optionalText(wake['stopEvidence'])
const modeEntry = 'pstack.mode'
const runEntry = 'pstack.run'
const todosEntry = 'pstack.todos'
const loopEntry = 'pstack.loop'
const legacyStateEntry = 'pstack-state'
type Checkpoint = {
  type: 'custom'
  customType: typeof modeEntry | typeof runEntry | typeof todosEntry | typeof loopEntry
  data: unknown
}

export function checkpoints({ mode, plan, wake }: Partial<State>): Checkpoint[] {
  const entries: Checkpoint[] = []
  if (mode !== undefined) entries.push({ type: 'custom', customType: modeEntry, data: { enabled: mode } })
  if (plan === null) entries.push({ type: 'custom', customType: runEntry, data: null })
  else if (plan) {
    const { tasks, ...run } = plan
    entries.push({ type: 'custom', customType: todosEntry, data: { runId: run.runId, tasks } })
    entries.push({ type: 'custom', customType: runEntry, data: run })
  }
  if (wake !== undefined) entries.push({ type: 'custom', customType: loopEntry, data: wake })
  return entries
}

function legacyState(data: unknown, id: unknown): State {
  if (!isRecord(data) || data['version'] !== 1 || typeof data['mode'] !== 'boolean') return initialState()
  const { mode, plan, wake } = data
  if (wake !== null && !isWake(wake)) return initialState()
  if (plan === null) return { version: 1, mode, plan, wake }
  if (typeof id !== 'string' || !isRunFields(plan) || !hasTasks(plan['tasks'])) return initialState()
  const { finishedEvidence, ...legacy } = plan
  if (!optionalText(finishedEvidence)) return initialState()
  const restored = { ...legacy, runId: id, tasks: plan['tasks'] }
  return {
    version: 1,
    mode,
    wake,
    plan:
      typeof finishedEvidence === 'string'
        ? { ...restored, phase: 'finished', finishedEvidence }
        : { ...restored, phase: 'active' }
  }
}

export const stopped = (wake: Wake | null, stopEvidence?: string): Wake | null =>
  wake && { ...wake, running: false, ...(stopEvidence === undefined ? {} : { stopEvidence }) }

export function restore(entries: readonly unknown[]): State {
  let state = initialState()
  let todos: { runId: string; tasks: Task[] } | undefined
  for (const entry of entries) {
    if (!isRecord(entry) || entry['type'] !== 'custom') continue
    const { data } = entry
    switch (entry['customType']) {
      case legacyStateEntry:
        state = legacyState(data, entry['id'])
        todos = undefined
        break
      case modeEntry:
        state.mode = isRecord(data) && data['enabled'] === true
        break
      case todosEntry:
        todos =
          isRecord(data) && hasRunId(data) && hasTasks(data['tasks'])
            ? { runId: data.runId, tasks: data['tasks'] }
            : undefined
        state.plan = null
        break
      case runEntry:
        state.plan = isRun(data) && data.runId === todos?.runId ? { ...data, tasks: todos.tasks } : null
        todos = undefined
        break
      case loopEntry:
        state.wake = isWake(data) ? data : null
        break
    }
  }
  return state
}

export function startPlan(route: string, goal: string, customSteps?: string[]): Plan {
  if (!goal.trim()) throw Error('A goal is required')
  const steps = route === 'figure-it-out' ? customSteps : playbookSteps(route)
  if (!steps?.length || steps.some((s) => !s.trim())) throw Error('Choose a known playbook or supply custom steps')
  return {
    runId: randomUUID(),
    phase: 'active',
    route,
    goal,
    sourceRevision: revisions.pstack.revision,
    tasks: steps.map((text, i) => ({ id: i + 1, text, status: 'pending', evidence: '' }))
  }
}
export function updateTask(plan: Plan | null, id: number, status: TaskStatus, evidence = ''): Plan {
  if (!plan) throw Error('No active plan')
  const current = plan.tasks.find((t) => t.id === id)
  if (!current) throw Error('Unknown task')
  if (['done', 'blocked', 'skipped'].includes(status) && !evidence.trim())
    throw Error('Evidence or a reason is required')
  const tasks = plan.tasks.map((t) => (t.id === id ? { ...t, status, evidence } : t))
  if (plan.phase !== 'finished' || current.status === status) return { ...plan, tasks }
  const { finishedEvidence, ...run } = plan
  return { ...run, phase: 'active', tasks }
}
export function addTasks(plan: Plan | null, steps: readonly string[] = [], after = plan?.tasks.length ?? 0): Plan {
  if (plan?.phase !== 'active') throw Error('No active plan')
  if (!steps.length || steps.some((s) => !s.trim())) throw Error('Supply the tasks to add')
  if (!Number.isInteger(after) || after < 0 || after > plan.tasks.length) throw Error('Unknown task')
  const added = steps.map((text) => ({ text, status: 'pending' as const, evidence: '' }))
  const ordered = [...plan.tasks.slice(0, after), ...added, ...plan.tasks.slice(after)]
  const tasks = ordered.map((t, i) => ({
    id: i + 1,
    text: t.text,
    status: t.status,
    evidence: t.evidence
  }))
  return { ...plan, tasks }
}
const isClosed = (t: Task) => t.status === 'done' || t.status === 'skipped'
export const closedTasks = (plan: Plan) => plan.tasks.filter(isClosed).length
export function planComplete(plan: Plan | null) {
  return !!plan && plan.tasks.every(isClosed)
}
export const summary = (state: State) => ({
  mode: state.mode,
  plan: state.plan,
  wake: state.wake,
  complete: planComplete(state.plan)
})
export const exhaustedWake = ({ count, max }: Wake) => max !== null && count >= max
export const rootWake = (
  predicate = 'No delegated work remains. Reread Autopilot-full from trunk and probe every owner and nested worker using actual side effects and durable evidence.'
): Wake => ({
  seconds: ROOT_WAKE_SECONDS,
  max: null,
  predicate,
  count: 0,
  running: true
})

export function wakeConfig(seconds: number, max: number, predicate: string): Wake {
  if (
    !inRange(seconds, MIN_WAKE_SECONDS, MAX_WAKE_SECONDS) ||
    !inRange(max, 1, MAX_WAKE_ITERATIONS) ||
    !predicate.trim()
  )
    throw Error('Wake requires 5–86400 seconds, 1–100 iterations, and a predicate')
  return { seconds, max, predicate, count: 0, running: true }
}
