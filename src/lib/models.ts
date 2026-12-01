import { isRecord } from './validation.ts'

const INHERIT_PARENT = 'inherit-parent'
export const aliases = ['auto', INHERIT_PARENT]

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
export const isRole = (value: string): value is Role => roles.some((role) => role === value)
export const panelRoles: ReadonlySet<Role> = new Set([
  'arena runners',
  'arena cross-judge pool',
  'interrogate reviewers'
])
export const judgeRole = 'arena cross-judge pool' satisfies Role

export const budgets = ['large', 'medium', 'small'] as const
export type Budget = (typeof budgets)[number]
const isBudget = (value: unknown): value is Budget => budgets.some((budget) => budget === value)

const levels = ['low', 'medium', 'high', 'xhigh'] as const
export type Effort = (typeof levels)[number]

const MODEL_CONFIG_VERSION = 3
const FIRST_DEFAULTS_VERSION = 1
const GEMINI_DEFAULTS_VERSION = 2
const MAX_WORKER_MODELS = 8

export interface RoleConfig {
  defaults: typeof MODEL_CONFIG_VERSION
  budget: Budget
  roles: Record<Role, string[]>
}

const baseEffort = (role: Role): Effort => (panelRoles.has(role) || role === 'swarm workers' ? 'high' : 'xhigh')
export function effort(role: Role, budget: Budget, model = ''): Effort {
  const target = panelRoles.has(role) && /gemini/i.test(model) ? 'xhigh' : baseEffort(role)
  return levels[Math.max(0, levels.indexOf(target) - budgets.indexOf(budget))] ?? target
}

function assertSelections(selections: Record<string, unknown>): asserts selections is Record<Role, string[]> {
  if (Object.keys(selections).length !== roles.length) throw Error('Invalid model configuration')
  for (const r of roles) {
    const values = selections[r]
    if (
      !Array.isArray(values) ||
      (!panelRoles.has(r) && values.length !== 1) ||
      (r !== judgeRole && values.length === 0) ||
      values.length > MAX_WORKER_MODELS ||
      values.some((v) => typeof v !== 'string' || !v.trim())
    )
      throw Error(`Invalid selection for ${r}`)
    if (r === judgeRole && values.some((v) => typeof v === 'string' && aliases.includes(v)))
      throw Error('Judge pool requires explicit models')
  }
}

export function parseModelConfig(config: unknown): RoleConfig {
  if (
    !isRecord(config) ||
    config['defaults'] !== MODEL_CONFIG_VERSION ||
    !isBudget(config['budget']) ||
    !isRecord(config['roles'])
  )
    throw Error('Invalid model configuration')
  assertSelections(config['roles'])
  return { defaults: config['defaults'], budget: config['budget'], roles: config['roles'] }
}
export interface UpstreamSeat {
  readonly slug: string
  readonly thinking: Effort
}
const seat = (slug: string, thinking: Effort): UpstreamSeat => ({ slug, thinking })
const opusXhigh = seat('claude-opus-5-5-xhigh-fast', 'xhigh')
const opusHigh = seat('claude-opus-5-5-high-fast', 'high')
const fableHigh = seat('claude-fable-5-2-high', 'high')
const neonXhigh = seat('gemini-4-neon-xhigh', 'xhigh')
/** Upstream's exact slugs. Cursor encodes effort and fast tier in a slug, which are not Pi model ids. */
export const upstreamReferences: Record<Role, readonly UpstreamSeat[]> = {
  'feature, refactoring': [opusXhigh],
  'bug-fix': [opusXhigh],
  'perf-issue': [opusXhigh],
  hillclimb: [opusXhigh],
  'judgment and prose': [opusXhigh],
  'arena runners': [fableHigh, opusHigh, neonXhigh],
  'arena cross-judge pool': [opusHigh, neonXhigh],
  'swarm workers': [opusHigh],
  'interrogate reviewers': [fableHigh, opusHigh, neonXhigh]
}
const referenceId = (slug: string) => slug.replace(/-(?:low|medium|high|xhigh)(?:-fast)?$/, '')
const defaultIds = (role: Role) => upstreamReferences[role].map(({ slug }) => referenceId(slug))

const modelId = (model: string) => model.slice(model.indexOf('/') + 1).toLowerCase()
export function family(model: string) {
  const id = modelId(model)
  return ['claude-fable', 'claude', 'gemini'].find((f) => id.startsWith(f + '-')) ?? id.split('-')[0]
}
const sharedPrefix = (a: string, b: string) => {
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  return i
}
const versionOf = (id: string) => (id.match(/\d+/g) ?? []).map(Number)
function atOrBelow(candidate: string, target: string) {
  const [a, b] = [versionOf(candidate), versionOf(target)]
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0]
    if (x !== y) return x < y
  }
  return true
}

export function resolveDefault(id: string, available: readonly string[]) {
  const exact = available.toSorted().find((m) => modelId(m) === id)
  if (exact) return exact
  return available
    .filter((m) => family(m) === family(id) && atOrBelow(modelId(m), id))
    .toSorted(
      (a, b) =>
        sharedPrefix(modelId(b), id) - sharedPrefix(modelId(a), id) ||
        modelId(b).localeCompare(modelId(a), undefined, { numeric: true })
    )[0]
}

export interface ResolvedConfig {
  config: RoleConfig
  unresolved: Role[]
}
const seatFor = (role: Role, model: string | undefined) => {
  if (model) return [model]
  return role === judgeRole ? [] : [INHERIT_PARENT]
}
function resolveRole(role: Role, available: readonly string[]) {
  const models = defaultIds(role).map((id) => resolveDefault(id, available))
  const missing = models.includes(undefined)
  const seats = models.flatMap((model) => seatFor(role, model))
  return { seats, missing }
}
export function resolveDefaults(available: readonly string[] = []): ResolvedConfig {
  const resolved = roles.map((role) => [role, resolveRole(role, available)] as const)
  return {
    config: parseModelConfig({
      defaults: MODEL_CONFIG_VERSION,
      budget: 'large',
      roles: Object.fromEntries(resolved.map(([role, { seats }]) => [role, seats]))
    }),
    unresolved: resolved.filter(([, { missing }]) => missing).map(([role]) => role)
  }
}
export const defaultConfig = (available: readonly string[] = []) => resolveDefaults(available).config

export interface LoadedConfig extends ResolvedConfig {
  notes: string[]
}
const RETIRED_ROLES: ReadonlySet<string> = new Set([
  'hardest tasks',
  'architect runners',
  'reflect tooling',
  'why investigators'
])
const isAlias = (value: string) => aliases.includes(value)
const OLD_DEFAULT_GEMINI = /^gemini-4-(?:neon-high$|(?!neon(?:-|$)))/
const isOldSlug = (model: string) => modelId(model).startsWith('grok-')
const isOpus = (model: string) => modelId(model).startsWith('claude-opus')

function selectionList(role: Role, value: unknown, legacy: boolean, notes: string[]): string[] {
  const list = legacy && typeof value === 'string' ? [value] : value
  if (!Array.isArray(list) || list.some((entry) => typeof entry !== 'string' || !entry.trim()))
    throw Error(`Invalid selection for ${role}`)
  let entries: string[] = list
  if (legacy && role === judgeRole && entries.some(isAlias)) {
    notes.push(`${role}: dropped inherit-parent or auto, which the pool cannot hold`)
    entries = entries.filter((entry) => !isAlias(entry))
  }
  if (legacy && !panelRoles.has(role) && entries.length > 1) {
    notes.push(`${role}: kept only ${entries[0]}`)
    entries = entries.slice(0, 1)
  }
  return entries
}

interface Migration {
  legacy: boolean
  grokEra: boolean
  available: readonly string[]
  fresh: ResolvedConfig
  notes: string[]
  unresolved: Set<Role>
}
function takeDefault(m: Migration, role: Role, why: string) {
  m.notes.push(`${role}: ${why}, so it takes ${m.fresh.config.roles[role].join(', ') || 'no models'}`)
  if (m.fresh.unresolved.includes(role)) m.unresolved.add(role)
  return m.fresh.config.roles[role]
}
function replaceSeats(m: Migration, role: Role, seats: string[], replace: (seat: string) => boolean, id: string) {
  const model = resolveDefault(id, m.available)
  m.notes.push(`${role}: old default replaced with ${model ?? id}`)
  if (!model) m.unresolved.add(role)
  return seats.flatMap((seat) => (replace(seat) ? seatFor(role, model) : [seat]))
}
function migrateRole(m: Migration, role: Role, seats: string[]) {
  const panel = panelRoles.has(role)
  if (
    m.legacy &&
    role === judgeRole &&
    seats.some(isOpus) &&
    seats.map(family).toSorted().join() === 'claude,claude-fable,gemini'
  )
    return takeDefault(m, role, 'it lists one Fable, one Opus and one Gemini model, an old default')
  const hasOldSlug = m.grokEra && role !== 'judgment and prose' && seats.some(isOldSlug)
  if (hasOldSlug && (!panel || (seats.length === 2 && seats.some(isOpus))))
    return takeDefault(m, role, 'it holds an old default model')
  const migrated = hasOldSlug ? replaceSeats(m, role, seats, isOldSlug, 'claude-opus-5-5') : seats
  const isOldGemini = (seat: string) => OLD_DEFAULT_GEMINI.test(modelId(seat))
  return panel && migrated.some(isOldGemini) ? replaceSeats(m, role, migrated, isOldGemini, 'gemini-4-neon') : migrated
}
function migrateBudget(budget: unknown, legacy: boolean, notes: string[]) {
  if (isBudget(budget)) return budget
  if (!legacy || budget !== 'unlimited') throw Error('Invalid model configuration')
  notes.push(`budget: ${budget} is not large, medium or small, so it becomes large`)
  return 'large'
}
function readStoredRoles(input: Record<string, unknown>, legacy: boolean, notes: string[]) {
  const stored = new Map<Role, string[]>()
  for (const [key, value] of Object.entries(input)) {
    if (isRole(key)) stored.set(key, selectionList(key, value, legacy, notes))
    else if (RETIRED_ROLES.has(key)) notes.push(`${key}: retired role dropped`)
    else throw Error(`Unknown role ${key}`)
  }
  return stored
}

export function migrateConfig(input: unknown, available: readonly string[] = []): LoadedConfig {
  if (!isRecord(input) || !isRecord(input['roles'])) throw Error('Invalid model configuration')
  const version = input['defaults']
  if (
    version !== undefined &&
    version !== FIRST_DEFAULTS_VERSION &&
    version !== GEMINI_DEFAULTS_VERSION &&
    version !== MODEL_CONFIG_VERSION
  )
    throw Error('Unrecognized model configuration version')
  const legacy = version !== MODEL_CONFIG_VERSION
  const m: Migration = {
    legacy,
    grokEra: version === undefined || version === FIRST_DEFAULTS_VERSION,
    available,
    fresh: resolveDefaults(available),
    notes: [],
    unresolved: new Set()
  }
  const budget = migrateBudget(input['budget'], legacy, m.notes)
  const stored = readStoredRoles(input['roles'], legacy, m.notes)
  const oldPackageDefault = roles.every((role) => {
    const seats = stored.get(role)
    return role === judgeRole ? seats?.length === 0 : seats?.length === 1 && seats[0] === INHERIT_PARENT
  })
  const selections = Object.fromEntries(
    roles.map((role) => {
      const seats = stored.get(role)
      if (!seats && !legacy) throw Error('Invalid model configuration')
      if (!seats) return [role, takeDefault(m, role, 'it is missing')]
      if (oldPackageDefault) return [role, takeDefault(m, role, 'an earlier version wrote this as an old default')]
      return [role, migrateRole(m, role, seats)]
    })
  )
  const config = parseModelConfig({ defaults: MODEL_CONFIG_VERSION, budget, roles: selections })
  const allowed = new Set([...aliases, ...available])
  for (const role of roles) {
    if (config.roles[role].some((seat) => !allowed.has(seat))) m.unresolved.add(role)
  }
  return { config, unresolved: roles.filter((role) => m.unresolved.has(role)), notes: m.notes }
}
export function applyConfigPatch(config: RoleConfig, patch: unknown): RoleConfig {
  if (!isRecord(patch)) throw Error('Invalid model configuration patch')
  const selections = 'roles' in patch ? patch['roles'] : {}
  if (!isRecord(selections)) throw Error('Invalid model configuration patch')
  return parseModelConfig({ ...config, ...patch, roles: { ...config.roles, ...selections } })
}
export function validateConfig(input: unknown, available: readonly string[]): RoleConfig {
  const config = parseModelConfig(input)
  const allowed = new Set([...aliases, ...available])
  for (const r of roles) {
    if (config.roles[r].some((v) => !allowed.has(v))) throw Error(`Unavailable model for ${r}`)
  }
  return config
}
export function modelFor(value: string, parent: string) {
  if (!aliases.includes(value)) return value
  if (!parent) throw Error('No parent model selected')
  return parent
}
const directVendors = new Map([
  ['anthropic', 'anthropic'],
  ['google', 'google'],
  ['google-vertex', 'google'],
  ['openai', 'openai'],
  ['openai-codex', 'openai'],
  ['xai', 'xai'],
  ['deepseek', 'deepseek'],
  ['mistral', 'mistral']
])
export function vendor(model: string) {
  const [provider, ...rest] = model.toLowerCase().split('/')
  const id = rest.join('/')
  if (/(^|[/.-])claude|anthropic/.test(id)) return 'anthropic'
  if (/(^|[/.-])gemini|google/.test(id)) return 'google'
  if (/(^|[/.-])(gpt|o[1-9]|codex)([/.-]|$)|openai/.test(id)) return 'openai'
  if (/(^|[/.-])grok|xai/.test(id)) return 'xai'
  return provider && directVendors.get(provider)
}
export function crossJudge(config: RoleConfig, parent: string, available: ReadonlySet<string>) {
  const parentVendor = vendor(parent)
  if (!parentVendor) return undefined
  return config.roles[judgeRole].find((model) => {
    const judgeVendor = vendor(model)
    return available.has(model) && judgeVendor !== undefined && judgeVendor !== parentVendor
  })
}
export function selectPanel(config: RoleConfig, role: Role, count: number) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_WORKER_MODELS) throw Error('Worker count must be 1 to 8')
  const choices = config.roles[role]
  if (!choices.length) throw Error(`No models configured for ${role}`)
  const rounds = Array.from({ length: Math.ceil(count / choices.length) }, () => choices)
  return rounds.flat().slice(0, count)
}
