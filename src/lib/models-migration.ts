import {
  aliases,
  family,
  FIRST_DEFAULTS_VERSION,
  GEMINI_DEFAULTS_VERSION,
  INHERIT_PARENT,
  isBudget,
  isRole,
  judgeRole,
  MODEL_CONFIG_VERSION,
  modelId,
  panelRoles,
  parseModelConfig,
  type ResolvedConfig,
  resolveDefault,
  resolveDefaults,
  type Role,
  roles,
  seatFor
} from './models.ts'
import { isRecord } from './validation.ts'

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
  /** Only an older version or the pre-canonical file can hold an old package default; canonical v3 is all user choice. */
  oldDefaults: boolean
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
  return m.oldDefaults && panel && migrated.some(isOldGemini)
    ? replaceSeats(m, role, migrated, isOldGemini, 'gemini-4-neon')
    : migrated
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

export function migrateConfig(
  input: unknown,
  available: readonly string[],
  file: 'canonical' | 'legacy'
): LoadedConfig {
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
    oldDefaults: legacy || file === 'legacy',
    available,
    fresh: resolveDefaults(available),
    notes: [],
    unresolved: new Set()
  }
  const budget = migrateBudget(input['budget'], legacy, m.notes)
  const stored = readStoredRoles(input['roles'], legacy, m.notes)
  const oldPackageDefault =
    m.oldDefaults &&
    roles.every((role) => {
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
