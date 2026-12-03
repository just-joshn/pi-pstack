import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  type ExecOptions,
  type ExecResult,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir
} from '@earendil-works/pi-coding-agent'

import { MAX_DELEGATE_ITEMS } from './lib/delegate-parameters.ts'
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
  resolveDefaults,
  roles,
  validateConfig
} from './lib/models.ts'
import { atomicWrite } from './lib/fs.ts'
import { piCommand } from './lib/pi-command.ts'
import { pool } from './lib/pool.ts'
import { type LoadedConfig, migrateConfig } from './lib/models-migration.ts'
import { errorMessage, hasErrorCode, isRecord, parseJson } from './lib/validation.ts'
import { modelName, WORKER_MODEL_ENTRY } from './internal/model-probe.ts'
import { fail, type Notify, piBin, text } from './internal/support.ts'

export { modelName } from './internal/model-probe.ts'

const canonicalConfigPath = () => join(getAgentDir(), 'pstack', 'models.json')
const legacyConfigPath = () => join(getAgentDir(), 'pstack-models.json')

type StoredConfig =
  | { source: 'canonical' | 'legacy'; path: string; value: unknown }
  | { source: 'defaults'; path?: undefined }

async function readStored(): Promise<StoredConfig> {
  for (const [source, path] of [
    ['canonical', canonicalConfigPath()],
    ['legacy', legacyConfigPath()]
  ] as const) {
    let content: string
    try {
      content = await readFile(path, 'utf8')
    } catch (e) {
      if (hasErrorCode(e, 'ENOENT')) continue
      throw e
    }
    return { source, path, value: parseJson(content, `pstack model configuration ${path}`) }
  }
  return { source: 'defaults' }
}

const rejected = (path: string, cause: unknown) =>
  new Error(`${path}: ${errorMessage(cause)}. Fix it, or run /setup-pstack to migrate it.`, { cause })

export async function readConfig(available: readonly string[]): Promise<RoleConfig> {
  const stored = await readStored()
  if (stored.source === 'defaults') return defaultConfig(available)
  try {
    return parseModelConfig(stored.value)
  } catch (cause) {
    throw rejected(stored.path, cause)
  }
}

export const workerBaseIsolation = [
  '--no-approve',
  '--no-extensions',
  '--no-skills',
  '--no-prompt-templates',
  '--no-themes'
] as const
export const workerIsolation = [...workerBaseIsolation, '--no-mcp']
export const modelsInScope = (ctx: ExtensionContext) =>
  ctx.scopedModels.length ? ctx.scopedModels.map((m) => m.model) : ctx.modelRegistry.getAvailable()
const modelProbePath = fileURLToPath(new URL('./internal/model-probe.ts', import.meta.url))
const MODEL_PROBE_MAX_BYTES = 1_048_576
const MODEL_PROBE_TIMEOUT_MS = 30_000
const MODEL_PROBE_CONCURRENCY = 4
const probeSucceeded = (run: ExecResult) => run.code === 0 && !run.killed && !run.truncated

type ProbeResult = { ok: true; models: string[] } | { ok: false; reason: string }

function probeFailure(run: ExecResult): string {
  if (run.killed) return 'probe was killed or timed out'
  if (run.truncated) return 'probe output was truncated'
  if (run.code !== 0) return `probe exited with code ${run.code}`
  return 'probe output did not contain a valid model report'
}

function readModelProbe(stdout: string) {
  let models: string[] | undefined
  for (const line of stdout.split('\n')) {
    if (!line) continue
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      continue
    }
    if (!isRecord(event)) continue
    const { type, entry } = event
    if (type !== 'entry_appended' || !isRecord(entry)) continue
    const { type: entryType, customType, data } = entry
    if (entryType !== 'custom' || customType !== WORKER_MODEL_ENTRY) continue
    if (models || !Array.isArray(data) || !data.every((id: unknown) => typeof id === 'string')) return undefined
    models = data
  }
  return models
}

async function registeredModels(pi: ExtensionAPI, extension: string, options: ExecOptions): Promise<ProbeResult> {
  const [file, args] = piCommand(piBin(), [
    ...workerIsolation,
    '-e',
    extension,
    '-e',
    modelProbePath,
    '--mode',
    'json',
    '--no-session',
    '--no-context-files'
  ])
  const run = await pi.exec(file, args, options)
  if (!probeSucceeded(run)) return { ok: false, reason: probeFailure(run) }
  const models = readModelProbe(run.stdout)
  return models ? { ok: true, models } : { ok: false, reason: probeFailure(run) }
}

type ProbeTask = { kind: 'baseline' } | { kind: 'extension'; extension: string }
type ProbeOutput = { kind: 'baseline'; run: ExecResult } | { kind: 'extension'; extension: string; result: ProbeResult }

function collectProbeReports(
  loaded: readonly string[],
  wanted: ReadonlySet<string>,
  extensionResults: readonly Awaited<ReturnType<typeof pool<ProbeTask, ProbeOutput>>>[number][]
) {
  const failures: string[] = []
  const reports = extensionResults.flatMap((entry, i) => {
    const extension = loaded[i]
    if (!extension) return []
    if (entry.status === 'rejected') {
      failures.push(`${extension}: ${entry.reason}`)
      return []
    }
    if (entry.value.kind !== 'extension') return []
    if (!entry.value.result.ok) {
      failures.push(`${extension}: ${entry.value.result.reason}`)
      return []
    }
    return [...new Set(entry.value.result.models)]
      .filter((listed) => wanted.has(listed))
      .map((listed) => [listed, extension] as const)
  })
  const extensions = new Map(
    [...Map.groupBy(reports, ([listed]) => listed).values()].filter((group) => group.length === 1).flat()
  )
  return { extensions, failures }
}

async function probeWorkerExtensions(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  signal?: AbortSignal
): Promise<{ extensions: Map<string, string>; failures: string[] }> {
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
  if (!wanted.size || !loaded.length) return { extensions: new Map<string, string>(), failures: [] }
  const options = {
    cwd: ctx.cwd,
    timeout: MODEL_PROBE_TIMEOUT_MS,
    maxBuffer: MODEL_PROBE_MAX_BYTES,
    ...(signal && { signal })
  }
  const bin = piBin()
  const [file, args] = piCommand(bin, [...workerIsolation, '--list-models'])
  const tasks: ProbeTask[] = [
    { kind: 'baseline' },
    ...loaded.map((extension) => ({ kind: 'extension' as const, extension }))
  ]
  const settled = await pool<ProbeTask, ProbeOutput>(tasks, MODEL_PROBE_CONCURRENCY, async (task) => {
    if (signal?.aborted) fail('Cancelled')
    if (task.kind === 'baseline') return { kind: 'baseline', run: await pi.exec(file, args, options) }
    return { kind: 'extension', extension: task.extension, result: await registeredModels(pi, task.extension, options) }
  })
  if (signal?.aborted) fail('Cancelled')
  const [baselineResult, ...extensionResults] = settled
  if (
    baselineResult?.status !== 'fulfilled' ||
    baselineResult.value.kind !== 'baseline' ||
    !probeSucceeded(baselineResult.value.run)
  )
    fail(`Could not list worker models: ${bin} --list-models failed`)
  const { extensions, failures } = collectProbeReports(loaded, wanted, extensionResults)
  if (failures.length && ctx.hasUI) ctx.ui.notify(`Extension model probe failed:\n${failures.join('\n')}`, 'warning')
  return { extensions, failures }
}

export async function workerExtensions(pi: ExtensionAPI, ctx: ExtensionContext, signal?: AbortSignal) {
  return (await probeWorkerExtensions(pi, ctx, signal)).extensions
}

export function availableWorkerModels(ctx: ExtensionContext, extensions: ReadonlyMap<string, string>) {
  const registered = new Set(ctx.modelRegistry.getRegisteredProviderIds())
  const ids = modelsInScope(ctx)
    .filter((m) => !registered.has(m.provider) || extensions.has(modelName(m)))
    .map(modelName)
  return [...new Set(ids)].toSorted()
}

async function chooseRole(ctx: ExtensionContext, role: Role, available: string[], needsModel: boolean) {
  const panel = panelRoles.has(role)
  const options = [...(role === judgeRole ? [] : aliases), ...available, ...(panel ? ['Done'] : [])]
  const chosen: string[] = []
  const label = `${role}${needsModel ? ' (needs a model)' : ''}`
  while (chosen.length < (panel ? MAX_DELEGATE_ITEMS : 1)) {
    const value = await ctx.ui.select(`${label}: ${chosen.join(', ') || '(none)'}`, options)
    if (!value) return undefined
    if (value === 'Done') {
      if (chosen.length || role === judgeRole) break
      continue
    }
    chosen.push(value)
  }
  return chosen
}

async function chooseConfig(ctx: ExtensionContext, loaded: LoadedConfig, available: string[]) {
  const { config, unresolved } = loaded
  const budgetOptions = new Map(budgets.map((b) => [`${b} — ${effort('feature, refactoring', b)} reasoning`, b]))
  const selectedBudget = await ctx.ui.select('Reasoning budget', [...budgetOptions.keys()])
  const budget = selectedBudget ? budgetOptions.get(selectedBudget) : undefined
  if (!budget) return undefined
  const selections = { ...config.roles }
  for (const role of roles) {
    const needsModel = unresolved.includes(role)
    if (!needsModel) {
      const action = await ctx.ui.select(`${role}: ${selections[role].join(', ') || '(empty)'}`, [
        'Keep current',
        'Choose model(s)'
      ])
      if (!action) return undefined
      if (action === 'Keep current') continue
    }
    const chosen = await chooseRole(ctx, role, available, needsModel)
    if (!chosen) return undefined
    selections[role] = chosen
  }
  return { ...config, budget, roles: selections }
}

function describeRoles(config: RoleConfig, notes: readonly string[]) {
  const lines = roles.map((role) => {
    const seats = config.roles[role].map((m) => (aliases.includes(m) ? m : `${m} (${effort(role, config.budget, m)})`))
    return `${role}: ${seats.join(', ') || '(none)'}`
  })
  return [`budget: ${config.budget}`, ...lines, ...notes.map((note) => `Migrated ${note}`)].join('\n')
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
    ['.pi', '.agents'].map((dir) =>
      readdir(join(ctx.cwd, dir, 'skills')).catch((error: unknown) => {
        if (hasErrorCode(error, 'ENOENT')) return []
        throw error
      })
    )
  )
  const skills = listed.flat()
  for (const offer of verificationOffers) {
    if (skills.some((name) => offer.exists.test(name))) continue
    const command = `/skill:${offer.skill}`
    if (await ctx.ui.confirm(offer.question, `Generate it with ${command}?`))
      pi.sendUserMessage(command, { deliverAs: 'followUp', expandPromptTemplates: true })
  }
}

async function loadForSetup(available: readonly string[]) {
  const stored = await readStored()
  if (stored.source === 'defaults') return { stored, loaded: { ...resolveDefaults(available), notes: [] } }
  try {
    const loaded = migrateConfig(stored.value, available, stored.source)
    if (stored.source === 'legacy') loaded.notes.unshift(`${stored.path} to ${canonicalConfigPath()}`)
    return { stored, loaded }
  } catch (cause) {
    throw rejected(stored.path, cause)
  }
}

export function registerModelSetup(pi: ExtensionAPI, notify: Notify) {
  pi.registerCommand('setup-pstack', {
    description: 'Configure pstack role models and reasoning budget',
    handler: async (args, ctx) => {
      const { extensions, failures: probeWarnings } = await probeWorkerExtensions(pi, ctx)
      const available = availableWorkerModels(ctx, extensions)
      const parent = ctx.model && modelName(ctx.model)
      const warning =
        parent && !available.includes(parent)
          ? `auto and inherit-parent resolve to ${parent}, which is unavailable to workers in this session. Select an available model explicitly.`
          : undefined
      const configPath = canonicalConfigPath()
      const { stored, loaded } = await loadForSetup(available)
      const input = args.trim()
      if (input === 'show' || (!input && !ctx.hasUI)) {
        const { config, unresolved, notes } = loaded
        notify(
          ctx,
          text({
            config,
            available,
            path: configPath,
            source: stored.source,
            unresolved,
            notes,
            warning,
            ...(probeWarnings.length && { probeWarnings })
          })
        )
        return
      }
      if (!ctx.hasUI) fail('Use /setup-pstack interactively to confirm model configuration.')
      if (warning) notify(ctx, warning)
      if (loaded.notes.length) notify(ctx, `Migrating the saved configuration:\n${loaded.notes.join('\n')}`)
      const chosen = input
        ? applyConfigPatch(loaded.config, parseJson(input, 'setup arguments'))
        : await chooseConfig(ctx, loaded, available)
      if (!chosen) return
      const config = validateConfig(chosen, available)
      if (!(await ctx.ui.confirm('Save pstack role configuration?', describeRoles(config, loaded.notes)))) return
      await atomicWrite(configPath, `${JSON.stringify(config, null, 2)}\n`)
      notify(ctx, `Saved ${configPath}. Parent model unchanged.`)
      await offerVerification(pi, ctx)
    }
  })
}
