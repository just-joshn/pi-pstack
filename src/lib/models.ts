import { MAX_DELEGATE_ITEMS } from './delegate-parameters.ts'
import { isRecord } from './validation.ts'

export const INHERIT_PARENT = 'inherit-parent'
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
export const isBudget = (value: unknown): value is Budget => budgets.some((budget) => budget === value)

const levels = ['low', 'medium', 'high', 'xhigh'] as const
export type Effort = (typeof levels)[number]

export const MODEL_CONFIG_VERSION = 3
export const FIRST_DEFAULTS_VERSION = 1
export const GEMINI_DEFAULTS_VERSION = 2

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
      values.length > MAX_DELEGATE_ITEMS ||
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

export const modelId = (model: string) => model.slice(model.indexOf('/') + 1).toLowerCase()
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
export const seatFor = (role: Role, model: string | undefined) => {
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
  if (!Number.isInteger(count) || count < 1 || count > MAX_DELEGATE_ITEMS) throw Error('Worker count must be 1 to 8')
  const choices = config.roles[role]
  if (!choices.length) throw Error(`No models configured for ${role}`)
  const rounds = Array.from({ length: Math.ceil(count / choices.length) }, () => choices)
  return rounds.flat().slice(0, count)
}
