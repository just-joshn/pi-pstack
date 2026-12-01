import { join } from 'node:path'

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'

import { mergeRoutes } from './forge.ts'
import { hasPlaybook, readPlaybook } from './lib/playbooks.ts'
import {
  addTasks,
  isTaskStatus,
  planComplete,
  ROOT_WAKE_SECONDS,
  rootWake,
  startPlan,
  stopped,
  summary,
  taskStatuses,
  updateTask,
  wakeConfig
} from './lib/state.ts'
import { planCall, planResult } from './plan-view.ts'
import type { Session } from './session.ts'
import { artifacts, atomicWrite, fail, type Notify, result, stringEnum, text, unreachable } from './support.ts'

const planParameters = Type.Object({
  action: stringEnum(['start', 'custom', 'add', 'show', 'update', 'finish', 'resume']),
  route: Type.Optional(Type.String()),
  goal: Type.Optional(Type.String()),
  steps: Type.Optional(Type.Array(Type.String())),
  task: Type.Optional(Type.Integer()),
  status: Type.Optional(stringEnum(taskStatuses)),
  evidence: Type.Optional(Type.String())
})
async function approveRun(ctx: ExtensionContext, route: string, goal: string) {
  const canMerge = mergeRoutes.includes(route)
  if (!canMerge && route !== 'autopilot-stack') return false
  const scope = canMerge ? 'Merges still need exact-head approval.' : 'This route cannot merge.'
  if (!ctx.hasUI || !(await ctx.ui.confirm(`Start ${route}?`, `${goal}\n${scope}`)))
    fail(`Starting ${route} requires operator approval`)
  return true
}

function registerModeCommands(pi: ExtensionAPI, session: Session, notify: Notify) {
  pi.registerCommand('poteto-mode', {
    description: 'Run a task, start a fresh playbook with new task, or persist the mode with --on/--off',
    handler: async (args, ctx) => {
      const value = args.trim()
      if (value === '--on') return session.commit(ctx, { mode: true })
      if (value === '--off') return session.commit(ctx, { mode: false })
      const fresh = /^new\s+task(?:\s+([\s\S]+))?$/.exec(value)
      if (fresh) {
        const goal = fresh[1]?.trim()
        if (!goal) return notify(ctx, 'Use /poteto-mode new task <task>.')
        session.commit(ctx, { plan: null, wake: null })
        return session.sendTask(ctx, goal)
      }
      if (!value || value.startsWith('--')) return notify(ctx, 'Use /poteto-mode <task>, --on, or --off.')
      await session.sendTask(ctx, value)
    }
  })
}

async function pauseRun(ctx: ExtensionContext, session: Session, notify: Notify, pauseWorkers: () => Promise<boolean>) {
  const { plan, wake } = session.state()
  session.commit(ctx, {
    ...(plan?.phase === 'active' && { plan: { ...plan, phase: 'paused' } }),
    wake: stopped(wake, 'Operator paused the workflow')
  })
  if (!ctx.isIdle()) ctx.abort()
  const workersSettled = await pauseWorkers()
  const path = join(artifacts(ctx), 'resume.json')
  await atomicWrite(
    path,
    JSON.stringify(
      {
        ...summary(session.state()),
        cwd: ctx.cwd,
        session: ctx.sessionManager.getSessionFile(),
        workersSettled
      },
      null,
      2
    )
  )
  const warning = workersSettled ? '' : ' Some workers have not confirmed cancellation.'
  notify(ctx, `Paused. Resume note: ${path}.${warning}`)
}

function registerWakeCommands(
  pi: ExtensionAPI,
  session: Session,
  notify: Notify,
  pauseWorkers: () => Promise<boolean>
) {
  pi.registerCommand('loop', {
    description: 'Start a bounded interactive wake loop: <seconds> <max> <predicate>, or stop',
    handler: async (args: string, ctx: ExtensionContext) => {
      const input = args.trim()
      const { plan, wake } = session.state()
      if (input === 'stop') {
        if (plan?.route === 'autopilot-full' || plan?.route === 'autopilot-stack')
          return pauseRun(ctx, session, notify, pauseWorkers)
        return session.stopWake(ctx, 'Operator stopped the loop')
      }
      if (!input) return notify(ctx, text(wake))
      if (plan?.phase === 'paused') fail('The run is paused. Resume it before starting another loop.')
      if (!session.canWake(ctx) || !ctx.hasUI)
        fail('Wake loops require an open interactive Pi session or its authorized RPC root.')
      const [seconds, max, ...words] = input.split(/\s+/)
      const next = wakeConfig(Number(seconds), Number(max), words.join(' '))
      if (await ctx.ui.confirm('Start bounded autonomous wake loop?', text(next))) {
        pi.appendEntry('pstack.authorization', {
          action: 'start-loop',
          seconds: next.seconds,
          max: next.max,
          predicate: next.predicate
        })
        session.startWake(ctx, next)
      }
    }
  })
  pi.registerCommand('pstack-pause', {
    description: 'Pause wakes and preserve a session resume note',
    handler: async (_args, ctx) => pauseRun(ctx, session, notify, pauseWorkers)
  })
}

async function runPlanAction(
  pi: ExtensionAPI,
  session: Session,
  ctx: ExtensionContext,
  p: Static<typeof planParameters>
) {
  const { plan, wake } = session.state()
  if (p.action === 'show') return summary(session.state())
  if (p.action === 'resume') {
    if (plan?.phase !== 'paused') fail('No paused run to resume')
    if (!ctx.hasUI || !(await ctx.ui.confirm(`Resume ${plan.route}?`, plan.goal))) fail('Resume not authorized')
    if (session.state().plan !== plan) fail('The paused run changed before confirmation')
    pi.appendEntry('pstack.authorization', {
      action: 'resume-run',
      route: plan.route,
      runId: plan.runId,
      goal: plan.goal
    })
    session.commit(ctx, { plan: { ...plan, phase: 'active' } })
    return { state: summary(session.state()) }
  }
  if (plan?.phase === 'paused') fail('The run is paused. Resume it or use /poteto-mode new task.')
  switch (p.action) {
    case 'start': {
      const route = p.route
      const goal = p.goal ?? ''
      if (!route || !hasPlaybook(route)) fail('Choose a known playbook or use action custom')
      const next = startPlan(route, goal)
      const approved = await approveRun(ctx, route, goal)
      const playbook = await readPlaybook(route)
      session.commit(ctx, { plan: next })
      if (approved) pi.appendEntry('pstack.authorization', { action: 'start-run', route, runId: next.runId, goal })
      return { state: summary(session.state()), ...playbook }
    }
    case 'custom':
      session.commit(ctx, { plan: startPlan('figure-it-out', p.goal ?? '', p.steps) })
      break
    case 'add':
      session.commit(ctx, { plan: addTasks(plan, p.steps, p.task) })
      break
    case 'update':
      if (p.task === undefined || !isTaskStatus(p.status)) fail('Specify task and status')
      session.commit(ctx, { plan: updateTask(plan, p.task, p.status, p.evidence) })
      break
    case 'finish':
      if (!plan || !planComplete(plan) || !p.evidence?.trim()) fail('Incomplete plan or missing final evidence')
      session.commit(ctx, { plan: { ...plan, phase: 'finished', finishedEvidence: p.evidence }, wake: stopped(wake) })
      break
    default:
      unreachable(p.action)
  }
  return { state: summary(session.state()) }
}

function registerPlanTools(pi: ExtensionAPI, session: Session) {
  pi.registerTool({
    name: 'pstack_plan',
    label: 'Pstack plan',
    description:
      'Maintain a branch-local plan. Start with a route and goal or custom steps for figure-it-out. Add tasks after task `task` or at the end. Mark tasks with real evidence. Finish only when all are done or justified skips. Resume a paused run with operator confirmation.',
    executionMode: 'sequential',
    parameters: planParameters,
    async execute(_id, p, _signal, _update, ctx) {
      const outcome = await runPlanAction(pi, session, ctx, p)
      return { ...result(outcome), details: session.state().plan }
    },
    renderCall: (args, theme) => planCall(args, theme),
    renderResult: (output, _options, theme, context) => planResult(output, context.isError, theme)
  })
  pi.registerTool({
    name: 'pstack_wake',
    label: 'Pstack wake status',
    description:
      'Start, show or stop the wake loop. A started loop wakes this session every `seconds` (5 to 86400), up to `max` times (1 to 100), to check `predicate`; stop it with evidence when the predicate holds or is blocked. Wakes need an open interactive session or an authorized Autopilot-full RPC root.',
    executionMode: 'sequential',
    parameters: Type.Object({
      action: stringEnum(['start', 'show', 'stop']),
      seconds: Type.Optional(Type.Integer()),
      max: Type.Optional(Type.Integer()),
      predicate: Type.Optional(Type.String()),
      evidence: Type.Optional(Type.String())
    }),
    async execute(_id, p, _signal, _update, ctx) {
      if (p.action === 'start') {
        if (session.state().plan?.phase === 'paused') fail('The run is paused. Resume it before starting another loop.')
        if (!session.canWake(ctx)) fail('Wake loops require an open interactive Pi session or its authorized RPC root.')
        const rootTick =
          session.state().plan?.route === 'autopilot-full' && p.seconds === ROOT_WAKE_SECONDS && p.max === undefined
        session.startWake(
          ctx,
          rootTick
            ? rootWake(p.predicate?.trim() || undefined)
            : wakeConfig(p.seconds ?? 0, p.max ?? 0, p.predicate ?? '')
        )
      }
      if (p.action === 'stop') {
        if (!p.evidence?.trim()) fail('Provide stop evidence or blocker')
        session.stopWake(ctx, p.evidence)
      }
      return result(session.state().wake)
    }
  })
}

export function registerPlan(pi: ExtensionAPI, session: Session, notify: Notify, pauseWorkers: () => Promise<boolean>) {
  registerModeCommands(pi, session, notify)
  registerWakeCommands(pi, session, notify, pauseWorkers)
  registerPlanTools(pi, session)
}
