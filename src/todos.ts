import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { type Static, Type } from 'typebox'

import { mergeRoutes } from './internal/forge.ts'
import { appendAuthorization, fail, result, unreachable } from './internal/support.ts'
import { hasPlaybook, playbookRoutes, readPlaybook } from './lib/playbooks.ts'
import {
  addTasks,
  isTaskStatus,
  planComplete,
  startPlan,
  stopped,
  summary,
  taskStatuses,
  updateTask
} from './lib/state.ts'
import { stringEnum } from './lib/validation.ts'
import type { ModeSession } from './mode.ts'
import { planCall, planResult } from './ui.ts'

const planParameters = Type.Object({
  action: stringEnum(['start', 'custom', 'add', 'show', 'update', 'finish', 'resume']),
  route: Type.Optional(stringEnum(playbookRoutes)),
  goal: Type.Optional(Type.String()),
  steps: Type.Optional(Type.Array(Type.String())),
  task: Type.Optional(Type.Integer()),
  status: Type.Optional(stringEnum(taskStatuses)),
  evidence: Type.Optional(
    Type.String({ description: 'Required to mark a task done, blocked or skipped, and to finish the run.' })
  )
})

async function approveRun(ctx: ExtensionContext, route: string, goal: string) {
  const canMerge = mergeRoutes.includes(route)
  if (!canMerge && route !== 'autopilot-stack') return false
  const scope = canMerge ? 'Merges still need exact-head approval.' : 'This route cannot merge.'
  if (!ctx.hasUI || !(await ctx.ui.confirm(`Start ${route}?`, `${goal}\n${scope}`)))
    fail(`Starting ${route} requires operator approval`)
  return true
}

async function runPlanAction(
  pi: ExtensionAPI,
  session: ModeSession,
  ctx: ExtensionContext,
  p: Static<typeof planParameters>,
  pauseWorkers: () => Promise<boolean>
) {
  const { plan, wake, hold } = session.state()
  if (p.action === 'show') return summary(session.state())
  if (hold) fail('The run checkpoint is incomplete. Start a new run with /poteto-mode new task.')
  if (p.action === 'resume') {
    if (plan?.phase !== 'paused') fail('No paused run to resume')
    if (!ctx.hasUI || !(await ctx.ui.confirm(`Resume ${plan.route}?`, plan.goal))) fail('Resume not authorized')
    if (session.state().plan !== plan) fail('The paused run changed before confirmation')
    appendAuthorization(pi, {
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
      if (route === 'pause-safely' && plan?.phase === 'active') {
        await session.pause(ctx, pauseWorkers, false)
        return { state: summary(session.state()), ...(await readPlaybook(route)) }
      }
      const next = startPlan(route, goal)
      const approved = await approveRun(ctx, route, goal)
      const playbook = await readPlaybook(route)
      if (session.state().plan !== plan) fail('The active plan changed before confirmation')
      if (approved) appendAuthorization(pi, { action: 'start-run', route, runId: next.runId, goal })
      session.commit(ctx, { plan: next })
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
      if (!plan) fail('No active plan')
      if (!planComplete(plan)) fail('Finish needs every task done or skipped')
      if (!p.evidence?.trim()) fail('Finish needs evidence that the goal is met')
      session.commit(ctx, { plan: { ...plan, phase: 'finished', finishedEvidence: p.evidence }, wake: stopped(wake) })
      break
    default:
      unreachable(p.action)
  }
  return { state: summary(session.state()) }
}

export function registerTodos(pi: ExtensionAPI, session: ModeSession, pauseWorkers: () => Promise<boolean>) {
  pi.registerCommand('pstack-pause', {
    description: 'Pause wakes and preserve a session resume note',
    handler: async (_args, ctx) => session.pause(ctx, pauseWorkers)
  })
  pi.registerTool({
    name: 'pstack_plan',
    label: 'Pstack plan',
    description:
      'Maintain a branch-local plan. Start with a route and goal or custom steps for figure-it-out. Add tasks after task `task` or at the end. Mark tasks with real evidence. Finish only when all are done or justified skips. Starting pause-safely during an active run pauses that run and keeps its tasks. Resume a paused run with operator confirmation.',
    executionMode: 'sequential',
    promptGuidelines: [
      'When a pstack_plan task is done, mark it with pstack_plan action update and its evidence before you start the next task.'
    ],
    parameters: planParameters,
    async execute(_id, p, _signal, _update, ctx) {
      const outcome = await runPlanAction(pi, session, ctx, p, pauseWorkers)
      return { ...result(outcome), details: session.state().plan }
    },
    renderCall: planCall,
    renderResult: (output, _options, theme, context) => planResult(output, context.isError, theme)
  })
}
