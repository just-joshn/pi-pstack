import { mkdir, open, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { Api, Model, ModelThinkingLevel } from '@earendil-works/pi-ai'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models'
import { type ExtensionContext, getAgentDir } from '@earendil-works/pi-coding-agent'

export const roles = [
  'feature, refactoring',
  'bug-fix',
  'perf-issue',
  'hillclimb',
  'judgment and prose',
  'arena runners',
  'arena cross-judge pool',
  'swarm workers',
  'interrogate reviewers'
] as const
export type Role = (typeof roles)[number]
export const judgeRole = 'arena cross-judge pool' satisfies Role
export const budgets = ['large', 'medium', 'small'] as const
type Budget = (typeof budgets)[number]
export const efforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] as const
type Effort = (typeof efforts)[number]
type Family = 'opus' | 'fable' | 'gemini'
type DefaultSeat = readonly [family: Family, effort: Effort, identifier: RegExp]

const opus = /(?:^|\/)claude-opus-5[-.]5(?:-|$)/
const fable = /(?:^|\/)claude-fable-5[-.]2(?:-|$)/
const gemini = /(?:^|\/)gemini-4-neon(?:-|$)/
const opusHigh = ['opus', 'high', opus] as const
const opusXhigh = ['opus', 'xhigh', opus] as const
const fableHigh = ['fable', 'high', fable] as const
const geminiXhigh = ['gemini', 'xhigh', gemini] as const
const defaults: Record<Role, readonly DefaultSeat[]> = {
  'feature, refactoring': [opusXhigh],
  'bug-fix': [opusXhigh],
  'perf-issue': [opusXhigh],
  hillclimb: [opusXhigh],
  'judgment and prose': [opusXhigh],
  'arena runners': [fableHigh, opusHigh, geminiXhigh],
  'arena cross-judge pool': [opusHigh, geminiXhigh],
  'swarm workers': [opusHigh],
  'interrogate reviewers': [fableHigh, opusHigh, geminiXhigh]
}

export type ModelChoices = Partial<Record<Role, string[]>>
export interface ModelSettings {
  defaults: number
  budget: Budget
  roles: ModelChoices
  /** Role lines an older setup wrote for roles that no longer exist. Setup reports and drops them. */
  retired?: string[]
}

export interface Selection {
  model: Model<Api>
  effort: ModelThinkingLevel
  notice?: string
}

const modelSelector = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.@/:-]+(?: (?:off|minimal|low|medium|high|xhigh))?$/
export const maxModelSettingsBytes = 32_768
export const modelDefaultsVersion = 3
const maxSelectorLength = 200
const privateFile = 0o600
const maxSeats = 12
const retiredRoles = ['hardest tasks', 'architect runners', 'reflect tooling', 'why investigators']

export function isAlias(value: string): boolean {
  return value === 'auto' || value === 'inherit-parent'
}

function isSelector(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maxSelectorLength && (isAlias(value) || modelSelector.test(value))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseSettings(raw: unknown): ModelSettings {
  if (!isRecord(raw) || !isRecord(raw.roles)) throw new Error('Expected a pstack models object with roles.')
  const budget = budgets.find((value) => value === raw.budget)
  if (!budget) throw new Error('Pstack budget must be large, medium, or small.')
  const choices: ModelChoices = {}
  for (const role of roles) {
    const values = raw.roles[role]
    if (values === undefined) continue
    // An empty judge pool is legal: no detected model can judge, and judge delegation says so.
    if (
      !Array.isArray(values) ||
      (values.length === 0 && role !== judgeRole) ||
      values.length > (isPanel(role) ? maxSeats : 1) ||
      !values.every(isSelector)
    )
      throw new Error(`Invalid model selection for ${role}.`)
    choices[role] = values
  }
  const version = typeof raw.defaults === 'number' && Number.isInteger(raw.defaults) ? raw.defaults : 0
  const retired = Object.keys(raw.roles).filter((role) => retiredRoles.includes(role))
  return {
    defaults: Math.min(Math.max(version, 0), modelDefaultsVersion),
    budget,
    roles: choices,
    ...(retired.length ? { retired } : {})
  }
}

const settingsPath = () => join(getAgentDir(), 'pstack', 'role-settings.json')

function parseModelRule(text: string): ModelSettings {
  const choices: Record<string, string[]> = {}
  for (const line of text.split(/\r?\n/)) {
    const separator = line.indexOf(':')
    if (separator < 0) continue
    const label = line.slice(0, separator).trim()
    const role = [...roles, ...retiredRoles].find((value) => value === label)
    if (!role) continue
    if (choices[role]) throw new Error(`The legacy pstack model rule repeats ${role}.`)
    choices[role] = line
      .slice(separator + 1)
      .split(',')
      .map((value) => value.trim().replace(/[ \t]+/, ' '))
  }
  return parseLegacy({
    defaults: Number(/^# defaults:[ \t]*(\d+)/m.exec(text)?.[1]),
    budget: /^# budget:[ \t]*(\S+)/m.exec(text)?.[1] ?? 'large',
    roles: choices
  })
}

// Earlier releases wrote one string per role and an `unlimited` budget, which runs no role above xhigh.
function parseLegacy(raw: unknown): ModelSettings {
  if (!isRecord(raw) || !isRecord(raw.roles)) return parseSettings(raw)
  return parseSettings({
    ...raw,
    budget: raw.budget === 'unlimited' ? 'large' : raw.budget,
    roles: Object.fromEntries(
      Object.entries(raw.roles).map(([role, value]) => [role, typeof value === 'string' ? [value] : value])
    )
  })
}

async function readModelFile(path: string): Promise<string | undefined> {
  const file = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!file) return undefined
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > maxModelSettingsBytes) throw new Error('Invalid pstack models file.')
    const buffer = Buffer.alloc(maxModelSettingsBytes + 1)
    const { bytesRead } = await file.read(buffer)
    if (bytesRead > maxModelSettingsBytes) throw new Error('Pstack models file exceeds 32 KB.')
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    await file.close()
  }
}

export function defaultSettings(): ModelSettings {
  return { defaults: modelDefaultsVersion, budget: 'large', roles: {} }
}

export async function readModels(): Promise<ModelSettings> {
  const agent = getAgentDir()
  const sources: [path: string, parse: (text: string) => ModelSettings][] = [
    [settingsPath(), (text) => parseSettings(JSON.parse(text))],
    [join(agent, 'rules', 'pstack-models.md'), parseModelRule],
    [join(agent, 'pstack', 'models.json'), (text) => parseLegacy(JSON.parse(text))],
    [join(agent, 'pstack-models.json'), (text) => parseLegacy(JSON.parse(text))]
  ]
  for (const [path, parse] of sources) {
    try {
      const text = await readModelFile(path)
      if (text !== undefined) return parse(text)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`Could not read pstack models from ${path}: ${reason} Run /setup-pstack to replace it.`, {
        cause: error
      })
    }
  }
  return defaultSettings()
}

export async function saveModels(settings: ModelSettings): Promise<void> {
  const path = settingsPath()
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = join(dirname(path), `models-${randomUUID()}.tmp`)
  const file = await open(temporary, 'wx', privateFile)
  try {
    try {
      await file.writeFile(`${JSON.stringify(settings, null, 2)}\n`)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary)
    throw error
  }
}

export function modelId(model: Model<Api>): string {
  return `${model.provider}/${model.id}`
}

export function availableModels(ctx: ExtensionContext): Model<Api>[] {
  return ctx.scopedModels.length ? ctx.scopedModels.map(({ model }) => model) : ctx.modelRegistry.getAvailable()
}

export function isPanel(role: Role): boolean {
  return role === 'arena runners' || role === judgeRole || role === 'interrogate reviewers'
}

function budgetEffort(budget: Budget, effort: Effort): Effort {
  return efforts[Math.max(efforts.indexOf('low'), efforts.indexOf(effort) - budgets.indexOf(budget))] ?? 'low'
}

function bestEffort(model: Model<Api>, effort: Effort): Effort {
  const supported = getSupportedThinkingLevels(model)
  return efforts.slice(0, efforts.indexOf(effort) + 1).findLast((level) => supported.includes(level)) ?? 'off'
}

function resolveSelector(value: string, catalog: Model<Api>[]): { model: Model<Api>; effort?: Effort } | undefined {
  const exact = catalog.find((item) => modelId(item) === value)
  if (exact) return { model: exact }
  const separator = Math.max(value.lastIndexOf(':'), value.lastIndexOf(' '))
  const effort = efforts.find((level) => level === value.slice(separator + 1))
  if (separator < 0 || !effort) return undefined
  const id = value.slice(0, separator)
  const model = catalog.find((item) => modelId(item) === id)
  return model && { model, effort }
}

function roleDefault(role: Role, seat: number): DefaultSeat {
  return defaults[role][seat] ?? defaults[role][0] ?? opusXhigh
}

const grok = /(?:^|\/)grok-/
const anyGemini = /(?:^|\/)gemini-4-/
// Rules from before `# defaults: 2` still carry grok slugs from the earliest defaults.
const grokDefaultsVersion = 2
const oldSlugRoles: Role[] = ['feature, refactoring', 'bug-fix', 'perf-issue', 'hillclimb', 'swarm workers']

function seatEffort(value: string): string | undefined {
  return efforts.find((level) => value.endsWith(`:${level}`) || value.endsWith(` ${level}`))
}

function family(selector: string): Family | 'grok' | 'other' {
  const level = seatEffort(selector)
  const value = level ? selector.slice(0, -level.length - 1) : selector
  if (opus.test(value)) return 'opus'
  if (fable.test(value)) return 'fable'
  if (anyGemini.test(value)) return 'gemini'
  return grok.test(value) ? 'grok' : 'other'
}

const sameFamilies = (values: string[], expected: string[]) =>
  values.map(family).sort().join() === [...expected].sort().join()

/**
 * Upstream setup-pstack step 2. Values an older setup wrote as defaults return to the current defaults, and every
 * replacement is named. A role it removes takes its default list in `suggestedChoices`.
 */
export function migrateChoices(
  settings: ModelSettings,
  catalog: Model<Api>[]
): { roles: ModelChoices; notes: string[] } {
  const notes: string[] = []
  const current: ModelChoices = { ...settings.roles }
  const find = (pattern: RegExp) => catalog.find((item) => pattern.test(item.id))
  const replace = (role: Role, reason: string, values?: string[]) => {
    if (values) current[role] = values
    else delete current[role]
    notes.push(`${role}: ${reason}`)
  }
  for (const role of roles) {
    const values = current[role]
    if (!values || !isPanel(role)) continue
    const neon = find(gemini)
    const old = (value: string) => anyGemini.test(value) && (!gemini.test(value) || seatEffort(value) === 'high')
    if (neon && values.some(old))
      replace(
        role,
        'replaced an older Gemini default with Gemini 4 Neon at xhigh.',
        values.map((value) => (old(value) ? `${modelId(neon)}:xhigh` : value))
      )
  }
  const pool = current[judgeRole]
  if (settings.defaults < modelDefaultsVersion && pool && sameFamilies(pool, ['fable', 'opus', 'gemini']))
    replace(judgeRole, 'restored the default judge pool, because Fable and Opus are one vendor.')
  if (settings.defaults < grokDefaultsVersion) {
    for (const role of roles) {
      const values = current[role]
      if (!values?.some((value) => grok.test(value))) continue
      if (oldSlugRoles.includes(role)) replace(role, 'restored the role default in place of an old grok slug.')
      else if (isPanel(role) && sameFamilies(values, ['opus', 'grok']))
        replace(role, 'restored the default list in place of an old grok pairing.')
      else {
        const fallback = find(opus)
        if (fallback)
          replace(
            role,
            'replaced an old grok slug with Opus 5.5 at high.',
            values.map((value) => (grok.test(value) ? `${modelId(fallback)}:high` : value))
          )
      }
    }
  }
  if (settings.retired?.length) notes.push(`Dropped retired role lines: ${settings.retired.join(', ')}.`)
  return { roles: current, notes }
}

export function suggestedChoices(settings: ModelSettings, catalog: Model<Api>[], budget: Budget): ModelChoices {
  return Object.fromEntries(
    roles.map((role) => {
      const models = settings.roles[role]?.map((value) => value) ?? defaults[role].map(() => undefined)
      const choices = models.map((value, seat) => {
        if (value && isAlias(value)) return role === judgeRole ? undefined : value
        const [, effort, identifier] = roleDefault(role, seat)
        const model = value ? resolveSelector(value, catalog)?.model : catalog.find((item) => identifier.test(item.id))
        if (!model) return value ?? (role === judgeRole ? undefined : 'inherit-parent')
        const target = value && gemini.test(model.id) && isPanel(role) ? 'xhigh' : effort
        const id = modelId(model)
        const level = bestEffort(model, budgetEffort(budget, target))
        const selector = `${id}:${level}`
        return catalog.some((item) => modelId(item) === selector) ? `${id} ${level}` : selector
      })
      return [role, choices.filter((choice) => choice !== undefined)]
    })
  )
}

export function validateChoices(choices: ModelChoices, catalog: Model<Api>[]): string | undefined {
  for (const role of roles) {
    for (const value of choices[role] ?? []) {
      if (isAlias(value) && role === judgeRole) {
        return `${role}: ${value} never judges. List models from another vendor, or leave the pool empty.`
      }
      if (isAlias(value)) continue
      const resolved = resolveSelector(value, catalog)
      if (!resolved || (resolved.effort && !getSupportedThinkingLevels(resolved.model).includes(resolved.effort))) {
        return `${role}: ${value} is unavailable at that effort.`
      }
    }
  }
  return undefined
}

function vendor(model: Model<Api>): string {
  const id = model.id.toLowerCase()
  // Bedrock and similar catalogs prefix the model with a region and vendor, as in `us.anthropic.claude-…`.
  if (/(?:^|[/.])claude-/.test(id)) return 'anthropic'
  if (/(?:^|[/.])gemini-/.test(id)) return 'google'
  if (/(?:^|[/.])(?:gpt-|o[134]-)/.test(id)) return 'openai'
  return model.provider
}

export function selectModel(
  settings: ModelSettings,
  catalog: Model<Api>[],
  parent: Model<Api>,
  parentEffort: ModelThinkingLevel,
  role: Role,
  seat: number,
  adjustment: number
): Selection {
  const available = settings.roles[role]
  if (role === judgeRole) return selectJudge(settings, catalog, parent)
  if (seat >= (available?.length ?? defaults[role].length)) throw new Error(`${role} has no seat ${seat + 1}.`)
  const configured = available?.[seat]
  const inherited = { model: parent, effort: parentEffort === 'max' ? 'xhigh' : parentEffort } as const
  if (configured && isAlias(configured)) return inherited
  const [, standard, exact] = roleDefault(role, seat)
  const preferred = configured ? resolveSelector(configured, catalog) : undefined
  const model = preferred?.model ?? catalog.find((item) => exact.test(item.id))
  if (!model) return { ...inherited, notice: `${configured ?? `${role} default`} unavailable. Used parent model.` }
  const target = preferred?.effort ?? budgetEffort(settings.budget, standard)
  const targetIndex = Math.max(
    0,
    Math.min(efforts.length - 1, efforts.indexOf(target) + (isPanel(role) ? 0 : adjustment))
  )
  return {
    model,
    effort: bestEffort(model, efforts[targetIndex] ?? target),
    ...(configured && !preferred ? { notice: `${configured} unavailable. Used role default.` } : {})
  }
}

// The parent can name a model for one job. An unavailable name, or a judge from the parent's own vendor, falls back
// to the role's selection and says so.
export function requestModel(
  requested: string,
  role: Role,
  fallback: Selection,
  catalog: Model<Api>[],
  parent: Model<Api>
): Selection {
  const resolved = resolveSelector(requested, catalog)
  if (!resolved) return { ...fallback, notice: `${requested} unavailable. Used the ${role} model.` }
  if (role === judgeRole && vendor(resolved.model) === vendor(parent))
    return { ...fallback, notice: `${requested} shares the parent's vendor, so it cannot judge. Used the judge pool.` }
  const effort = resolved.effort ?? (fallback.effort === 'max' ? 'xhigh' : fallback.effort)
  return { model: resolved.model, effort: bestEffort(resolved.model, effort) }
}

function selectJudge(settings: ModelSettings, catalog: Model<Api>[], parent: Model<Api>): Selection {
  const role = judgeRole
  const choices = settings.roles[role] ?? suggestedChoices(settings, catalog, settings.budget)[role] ?? []
  for (const value of choices) {
    if (isAlias(value)) continue
    const resolved = resolveSelector(value, catalog)
    if (!resolved || vendor(resolved.model) === vendor(parent)) continue
    return {
      model: resolved.model,
      effort: bestEffort(resolved.model, resolved.effort ?? budgetEffort(settings.budget, 'high'))
    }
  }
  throw new Error('No available cross-judge from another vendor. Disclose that the judge lane could not run.')
}
