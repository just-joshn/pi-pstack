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
}

export interface Selection {
  model: Model<Api>
  effort: ModelThinkingLevel
  notice?: string
}

const modelSelector = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.@/-]+(?::(?:off|minimal|low|medium|high|xhigh))?$/
export const maxModelSettingsBytes = 32_768
export const modelDefaultsVersion = 3
const maxSelectorLength = 200
const privateFile = 0o600
const maxSeats = 12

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
    if (
      !Array.isArray(values) ||
      values.length === 0 ||
      values.length > (isPanel(role) ? maxSeats : 1) ||
      !values.every(isSelector)
    )
      throw new Error(`Invalid model selection for ${role}.`)
    choices[role] = values
  }
  return { defaults: raw.defaults === modelDefaultsVersion ? modelDefaultsVersion : 0, budget, roles: choices }
}

const settingsPath = () => join(getAgentDir(), 'pstack', 'role-settings.json')

function parseModelRule(text: string): ModelSettings {
  const choices: ModelChoices = {}
  for (const line of text.split(/\r?\n/)) {
    const separator = line.indexOf(':')
    if (separator < 0) continue
    const label = line.slice(0, separator).trim()
    const role = roles.find((value) => value === label)
    if (!role) continue
    if (choices[role]) throw new Error(`The legacy pstack model rule repeats ${role}.`)
    choices[role] = line
      .slice(separator + 1)
      .split(',')
      .map((value) => value.trim().replace(/[ \t]+/, ':'))
  }
  return parseSettings({
    defaults: Number(/^# defaults:[ \t]*(\d+)/m.exec(text)?.[1]),
    budget: /^# budget:[ \t]*(\S+)/m.exec(text)?.[1] ?? 'large',
    roles: choices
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

export async function readModels(): Promise<ModelSettings> {
  const agent = getAgentDir()
  const current = await readModelFile(settingsPath())
  if (current !== undefined) return parseSettings(JSON.parse(current))
  const rule = await readModelFile(join(agent, 'rules', 'pstack-models.md'))
  if (rule !== undefined) return parseModelRule(rule)
  const legacy =
    (await readModelFile(join(agent, 'pstack', 'models.json'))) ??
    (await readModelFile(join(agent, 'pstack-models.json')))
  return legacy === undefined
    ? { defaults: modelDefaultsVersion, budget: 'large', roles: {} }
    : parseSettings(JSON.parse(legacy))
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
  return role === 'arena runners' || role === 'arena cross-judge pool' || role === 'interrogate reviewers'
}

function budgetEffort(budget: Budget, effort: Effort): Effort {
  return efforts[Math.max(efforts.indexOf('low'), efforts.indexOf(effort) - budgets.indexOf(budget))] ?? 'low'
}

function bestEffort(model: Model<Api>, effort: Effort): Effort {
  const supported = getSupportedThinkingLevels(model)
  return efforts.slice(0, efforts.indexOf(effort) + 1).findLast((level) => supported.includes(level)) ?? 'off'
}

function splitSelector(value: string): [string, Effort?] {
  const [id = value, requested] = value.split(':')
  const level = efforts.find((effort) => effort === requested)
  return level === undefined ? [id] : [id, level]
}

function roleDefault(role: Role, seat: number): DefaultSeat {
  return defaults[role][seat] ?? defaults[role][0] ?? opusXhigh
}

export function suggestedChoices(settings: ModelSettings, catalog: Model<Api>[], budget: Budget): ModelChoices {
  return Object.fromEntries(
    roles.map((role) => {
      const models = settings.roles[role]?.map((value) => value) ?? defaults[role].map(() => undefined)
      const choices = models.map((value, seat) => {
        if (value && isAlias(value)) return value
        const [, effort, identifier] = roleDefault(role, seat)
        const model = value
          ? catalog.find((item) => modelId(item) === splitSelector(value)[0])
          : catalog.find((item) => identifier.test(item.id))
        if (!model) return value ?? 'inherit-parent'
        const target = value && gemini.test(model.id) && isPanel(role) ? 'xhigh' : effort
        return `${modelId(model)}:${bestEffort(model, budgetEffort(budget, target))}`
      })
      return [role, choices]
    })
  )
}

export function validateChoices(choices: ModelChoices, catalog: Model<Api>[]): string | undefined {
  for (const role of roles) {
    for (const value of choices[role] ?? []) {
      if (isAlias(value)) continue
      const [id, effort] = splitSelector(value)
      const model = catalog.find((item) => modelId(item) === id)
      if (!model || (effort !== undefined && !getSupportedThinkingLevels(model).includes(effort))) {
        return `${role}: ${value} is unavailable at that effort.`
      }
    }
  }
  return undefined
}

function vendor(model: Model<Api>): string {
  const id = model.id.toLowerCase()
  if (/(?:^|\/)claude-/.test(id)) return 'anthropic'
  if (/(?:^|\/)gemini-/.test(id)) return 'google'
  if (/(?:^|\/)(?:gpt-|o[134]-)/.test(id)) return 'openai'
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
  if (role === 'arena cross-judge pool') return selectJudge(settings, catalog, parent)
  if (seat >= (available?.length ?? defaults[role].length)) throw new Error(`${role} has no seat ${seat + 1}.`)
  const configured = available?.[seat]
  const inherited = { model: parent, effort: parentEffort === 'max' ? 'xhigh' : parentEffort } as const
  if (configured && isAlias(configured)) return inherited
  const [, standard, exact] = roleDefault(role, seat)
  const [configuredId, effort] = configured ? splitSelector(configured) : []
  const preferred = configuredId ? catalog.find((item) => modelId(item) === configuredId) : undefined
  const model = preferred ?? catalog.find((item) => exact.test(item.id))
  if (!model) return { ...inherited, notice: `${configured ?? `${role} default`} unavailable. Used parent model.` }
  if (!isPanel(role) && /(?:^|\/)claude-fable-/.test(model.id)) {
    throw new Error('Fable outside a panel needs explicit operator selection. Use a non-Fable role or a panel.')
  }
  const target = (preferred && effort) || budgetEffort(settings.budget, standard)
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

function selectJudge(settings: ModelSettings, catalog: Model<Api>[], parent: Model<Api>): Selection {
  const role = 'arena cross-judge pool'
  const choices = settings.roles[role] ?? suggestedChoices(settings, catalog, settings.budget)[role] ?? []
  for (const value of choices) {
    if (isAlias(value)) continue
    const [id, effort] = splitSelector(value)
    const model = catalog.find((item) => modelId(item) === id)
    if (!model || vendor(model) === vendor(parent)) continue
    return { model, effort: bestEffort(model, effort ?? budgetEffort(settings.budget, 'high')) }
  }
  throw new Error('No available cross-judge from another vendor. Disclose that the judge lane could not run.')
}
