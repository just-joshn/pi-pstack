import { getSupportedThinkingLevels, type ModelThinkingLevel } from '@earendil-works/pi-ai'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'

import { type DelegateParams, type Thinking, thinkingLevels } from '../lib/delegate-parameters.ts'
import {
  aliases,
  crossJudge,
  effort,
  isRole,
  modelFor,
  type Role,
  type RoleConfig,
  selectPanel
} from '../lib/models.ts'
import { modelName, modelsInScope } from '../models.ts'
import { fail } from './support.ts'
import type { SdkModel } from './worker-sdk.ts'

export interface WorkerRole {
  alwaysReadOnly: boolean
  modelRole: Role
  contract?: string
  shell?: boolean
}

export const workerRoles = new Map<string, WorkerRole>([
  ['poteto-agent', { alwaysReadOnly: false, modelRole: 'feature, refactoring', contract: 'poteto-agent.md' }],
  ['comment-sicko', { alwaysReadOnly: false, modelRole: 'judgment and prose', contract: 'comment-sicko.md' }],
  ['ci-watcher', { alwaysReadOnly: true, shell: true, modelRole: 'swarm workers', contract: 'ci-watcher.md' }],
  [
    'thermo-nuclear-code-quality-review',
    {
      alwaysReadOnly: true,
      modelRole: 'judgment and prose',
      contract: 'thermo-nuclear-code-quality-review.md'
    }
  ],
  ['general-purpose', { alwaysReadOnly: false, modelRole: 'judgment and prose' }]
])

const panelModelRoles: Partial<Record<DelegateParams['mode'], Role>> = {
  arena: 'arena runners',
  interrogate: 'interrogate reviewers',
  swarm: 'swarm workers'
}

function assertReachable(available: ReadonlySet<string>, models: string[]) {
  const unreachable = [...new Set(models)].filter((model) => !available.has(model))
  if (unreachable.length)
    fail(
      `Workers load no extension except the one that provides their model. Unavailable in the current worker scope: ${unreachable.join(', ')}. Choose an available model in /setup-pstack.`
    )
}

function workerModels(
  p: DelegateParams,
  batch: { panel: boolean; choices: string[]; count: number },
  config: RoleConfig,
  modelRole: Role
) {
  if (batch.panel) return batch.choices
  if (p.models) {
    if (p.mode !== 'swarm' || p.models.length !== batch.count)
      fail('Outside a panel, models takes one entry per swarm task')
    if (p.model) fail('Pass model or models, not both')
    return p.models
  }
  const { model } = p
  if (model) return Array.from({ length: batch.count }, () => model)
  return selectPanel(config, modelRole, batch.count)
}

export function resolveWorkers(
  p: DelegateParams,
  config: RoleConfig,
  parent: { model: string; thinking: ModelThinkingLevel },
  available: ReadonlySet<string>
) {
  const role = p.role ?? (p.mode === 'single' ? 'poteto-agent' : 'general-purpose')
  const worker = workerRoles.get(role)
  if (!worker) fail('Unknown worker role')
  const modelRole = p.modelRole ?? panelModelRoles[p.mode] ?? worker.modelRole
  if (!isRole(modelRole)) fail('Unknown model role')
  const provesFindingsInOwnWorktree = p.mode === 'interrogate'
  const readOnly = worker.alwaysReadOnly || (p.readOnly ?? !provesFindingsInOwnWorktree)
  if (p.mode !== 'swarm' && p.tasks.length !== 1) fail('Single, arena and interrogate require one shared task')
  if (p.mode === 'arena' && !p.rubric?.trim()) fail('Arena requires a common evaluation rubric')
  const panel = p.mode === 'arena' || p.mode === 'interrogate'
  const choices = panel ? (p.models ?? config.roles[modelRole]) : config.roles[modelRole]
  if (panel && (p.model || p.thinking))
    fail('Panel seats use their configured models and levels; omit model and thinking')
  if (panel && choices.length < 2) fail('A panel needs at least two seats')
  const tasks = panel ? choices.flatMap(() => p.tasks) : p.tasks
  const selections = workerModels(p, { panel, choices, count: tasks.length }, config, modelRole)
  const workers = tasks.flatMap((task, i) =>
    selections.slice(i, i + 1).map((selection) => {
      const model = modelFor(selection, parent.model)
      const inherited = parent.thinking === 'max' ? 'xhigh' : parent.thinking
      const thinking = p.thinking ?? (aliases.includes(selection) ? inherited : effort(modelRole, config.budget, model))
      return { task, model, thinking }
    })
  )
  assertReachable(
    available,
    workers.map(({ model }) => model)
  )
  const judge = p.mode === 'arena' ? crossJudge(config, parent.model, available) : undefined
  const shell = readOnly && worker.shell === true
  return { role, modelRole, readOnly, shell, workers, judge }
}

export function assertBatchOptions(ctx: ExtensionContext, p: DelegateParams) {
  if (!ctx.model) fail('Select a parent model first')
  if (p.background && p.mode !== 'single' && p.mode !== 'swarm') fail('Background workers take mode single or swarm')
  if (p.remote !== undefined && p.mcpServers) fail('Remote delegates cannot receive project MCP grants')
  if (p.runtime === 'sdk' && p.remote !== undefined) fail('Remote workers use the remote runner; omit runtime sdk')
  if (p.runtime === 'sdk' && p.mcpServers) fail('Project MCP grants require subprocess workers; omit runtime sdk')
  return ctx.model
}

/** The SDK runtime loads no provider extension, so it cannot run a model an extension registered. */
export function scopedModelLookup(ctx: ExtensionContext, runtime?: 'rpc' | 'sdk') {
  const registered = new Set(ctx.modelRegistry.getRegisteredProviderIds())
  const usable = modelsInScope(ctx).filter((candidate) => runtime !== 'sdk' || !registered.has(candidate.provider))
  const byId = new Map(usable.map((candidate) => [modelName(candidate), candidate]))
  return (id: string) => byId.get(id)
}

export function supportedThinking(
  lookup: (id: string) => SdkModel | undefined,
  model: string,
  requested: Thinking
): Thinking {
  const resolved = lookup(model)
  if (!resolved) fail(`Worker model ${model} is no longer available`)
  const allowed = getSupportedThinkingLevels(resolved)
  const level = thinkingLevels.findLast(
    (candidate, i) => i <= thinkingLevels.indexOf(requested) && allowed.includes(candidate)
  )
  return level ?? fail(`Worker model ${model} has no supported thinking level at or below ${requested}`)
}
