import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { ExecOptions, ExecResult, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

import { sendWorkflow } from './catalog-ui.ts'
import {
  aliases,
  applyConfigPatch,
  budgets,
  defaultConfig,
  effort,
  judgeRole,
  panelRoles,
  parseModelConfig,
  type Role,
  type RoleConfig,
  roles,
  validateConfig
} from './lib/models.ts'
import { isRecord, parseJson } from './lib/validation.ts'
import { modelName, WORKER_MODEL_ENTRY } from './model-probe.ts'
import { agentDir, atomicWrite, fail, hasErrorCode, type Notify, piBin, text } from './support.ts'

export { modelName } from './model-probe.ts'

const modelConfigPath = () => join(agentDir(), 'pstack-models.json')
/** A panel seat list is bounded by the delegate tool's model array limit. */
const MAX_PANEL_SEATS = 8
export async function readConfig(available: readonly string[], configPath = modelConfigPath()): Promise<RoleConfig> {
  let source: string
  try {
    source = await readFile(configPath, 'utf8')
  } catch (e) {
    if (hasErrorCode(e, 'ENOENT')) return defaultConfig(available)
    throw e
  }
  return parseModelConfig(parseJson(source, 'pstack model configuration'))
}

export const workerIsolation = [
  '--no-approve',
  '--no-extensions',
  '--no-skills',
  '--no-prompt-templates',
  '--no-themes',
  '--no-mcp'
]
const modelsInScope = (ctx: ExtensionContext) =>
  ctx.scopedModels.length ? ctx.scopedModels.map((m) => m.model) : ctx.modelRegistry.getAvailable()
const modelProbePath = fileURLToPath(new URL('./model-probe.ts', import.meta.url))
const MODEL_PROBE_MAX_BYTES = 1_048_576
const MODEL_PROBE_TIMEOUT_MS = 30_000
const probeSucceeded = (run: ExecResult) => run.code === 0 && !run.killed && !run.truncated

function readModelProbe(stdout: string) {
  let models: string[] | undefined
  try {
    for (const line of stdout.split('\n')) {
      if (!line) continue
      const event: unknown = JSON.parse(line)
      if (!isRecord(event)) continue
      const { type, entry } = event
      if (type !== 'entry_appended' || !isRecord(entry)) continue
      const { type: entryType, customType, data } = entry
      if (entryType !== 'custom' || customType !== WORKER_MODEL_ENTRY) continue
      if (models || !Array.isArray(data) || !data.every((id: unknown) => typeof id === 'string')) return undefined
      models = data
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return undefined
  }
  return models
}

async function registeredModels(pi: ExtensionAPI, extension: string, options: ExecOptions) {
  const run = await pi.exec(
    piBin,
    [...workerIsolation, '-e', extension, '-e', modelProbePath, '--mode', 'json', '--no-session', '--no-context-files'],
    options
  )
  return probeSucceeded(run) ? readModelProbe(run.stdout) : undefined
}

export async function workerExtensions(pi: ExtensionAPI, ctx: ExtensionContext, signal?: AbortSignal) {
  const registered = new Set(ctx.modelRegistry.getRegisteredProviderIds())
  const wanted = new Set(
    modelsInScope(ctx)
      .filter((m) => registered.has(m.provider))
      .map(modelName)
  )
  const loaded = [
    ...new Set(
      pi
        .getCommands()
        .filter((command) => command.source === 'extension')
        .map((command) => command.sourceInfo.path)
    )
  ]
  if (!wanted.size || !loaded.length) return new Map<string, string>()
  const options = {
    cwd: ctx.cwd,
    timeout: MODEL_PROBE_TIMEOUT_MS,
    maxBuffer: MODEL_PROBE_MAX_BYTES,
    ...(signal && { signal })
  }
  const [baseline, ...listings] = await Promise.all([
    pi.exec(piBin, [...workerIsolation, '--list-models'], options),
    ...loaded.map((extension) => registeredModels(pi, extension, options))
  ])
  if (signal?.aborted) fail('Cancelled')
  if (!probeSucceeded(baseline)) fail(`Could not list worker models: ${piBin} --list-models failed`)
  const reports = loaded.flatMap((extension, i) =>
    [...new Set(listings[i] ?? [])].filter((listed) => wanted.has(listed)).map((listed) => [listed, extension] as const)
  )
  return new Map([...Map.groupBy(reports, ([listed]) => listed).values()].filter((group) => group.length === 1).flat())
}

export function availableWorkerModels(ctx: ExtensionContext, extensions: ReadonlyMap<string, string>) {
  const registered = new Set(ctx.modelRegistry.getRegisteredProviderIds())
  const ids = modelsInScope(ctx)
    .filter((m) => !registered.has(m.provider) || extensions.has(modelName(m)))
    .map(modelName)
  return [...new Set(ids)].toSorted()
}

async function chooseRole(ctx: ExtensionContext, role: Role, available: string[]) {
  const panel = panelRoles.has(role)
  const options = [...(role === judgeRole ? [] : aliases), ...available, ...(panel ? ['Done'] : [])]
  const chosen: string[] = []
  while (chosen.length < (panel ? MAX_PANEL_SEATS : 1)) {
    const value = await ctx.ui.select(`${role}: ${chosen.join(', ') || '(none)'}`, options)
    if (!value) return undefined
    if (value === 'Done') break
    chosen.push(value)
  }
  return chosen
}

async function chooseConfig(ctx: ExtensionContext, config: RoleConfig, available: string[]) {
  const budget = await ctx.ui.select(
    'Reasoning budget',
    budgets.map((b) => `${b} (${effort('feature, refactoring', b)})`)
  )
  if (!budget) return undefined
  const selections = { ...config.roles }
  for (const role of roles) {
    const action = await ctx.ui.select(`${role}: ${selections[role].join(', ') || '(empty)'}`, [
      'Keep current',
      'Choose model(s)'
    ])
    if (!action) return undefined
    if (action === 'Keep current') continue
    const chosen = await chooseRole(ctx, role, available)
    if (!chosen) return undefined
    selections[role] = chosen
  }
  return { ...config, budget: budget.split(' ')[0], roles: selections }
}

const verificationOffers = [
  {
    skill: 'create-verification-skill',
    exists: /^verify-/,
    question:
      'Want a project-local verification skill, so agents can drive the app the way a user does and prove changes work?'
  },
  {
    skill: 'create-formal-verification-skill',
    exists: /formal|tla|proof|model-check/i,
    question:
      'Want a formal verification skill, so agents can prove a key property of your code holds in every case in scope, not only the cases tests reach?'
  }
]
async function offerVerification(pi: ExtensionAPI, ctx: ExtensionContext) {
  const listed = await Promise.all(
    ['.pi', '.agents'].map((dir) => readdir(join(ctx.cwd, dir, 'skills')).catch(() => []))
  )
  const skills = listed.flat()
  for (const offer of verificationOffers) {
    if (skills.some((name) => offer.exists.test(name))) continue
    if (await ctx.ui.confirm(offer.question, `I can generate one with /${offer.skill}.`))
      await sendWorkflow(pi, offer.skill, '')
  }
}

export function registerModelSetup(pi: ExtensionAPI, notify: Notify) {
  pi.registerCommand('setup-pstack', {
    description: 'Configure pstack role models and reasoning budget',
    handler: async (args, ctx) => {
      const available = availableWorkerModels(ctx, await workerExtensions(pi, ctx))
      const parent = ctx.model && modelName(ctx.model)
      const warning =
        parent && !available.includes(parent)
          ? `auto and inherit-parent resolve to ${parent}, which is unavailable to workers in this session. Select an available model explicitly.`
          : undefined
      const configPath = modelConfigPath()
      const current = await readConfig(available, configPath)
      const input = args.trim()
      if (input === 'show' || (!input && !ctx.hasUI)) {
        notify(ctx, text({ config: current, available, path: configPath, warning }))
        return
      }
      if (!ctx.hasUI) fail('Use /setup-pstack interactively to confirm model configuration.')
      if (warning) notify(ctx, warning)
      const chosen = input
        ? applyConfigPatch(current, parseJson(input, 'setup arguments'))
        : await chooseConfig(ctx, current, available)
      if (!chosen) return
      const config = validateConfig(chosen, available)
      if (!(await ctx.ui.confirm('Save pstack role configuration?', text(config)))) return
      await atomicWrite(configPath, `${JSON.stringify(config, null, 2)}\n`)
      notify(ctx, `Saved ${configPath}. Parent model unchanged.`)
      await offerVerification(pi, ctx)
    }
  })
}
