import type { ThinkingLevel } from '@earendil-works/pi-agent-core'
import { getSupportedThinkingLevels, type Model } from '@earendil-works/pi-ai'

/** Pi's thinking levels in ascending order. Roles never run above `xhigh` (setup-pstack step 3b). */
export const THINKING_LADDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const ROLE_EFFORT_CAP: ThinkingLevel = 'xhigh'
const INHERIT_ALIASES: ReadonlySet<string> = new Set(['auto', 'inherit-parent'])
const CLAUDE_FAMILY = /^(?:claude-)?(opus|sonnet|haiku|fable)(?:-|$)/
/** A dated build of an id, such as `claude-sonnet-4-5-20250929`; any other suffix names a different model. */
const DATE_SUFFIX = /^-\d{8}$/
const COMPARE = new Intl.Collator('en', { numeric: true })

export interface CatalogModel {
  readonly provider: string
  readonly id: string
  readonly reasoning: boolean
  readonly thinkingLevels: readonly ThinkingLevel[]
}

export interface ParentModel {
  readonly provider: string
  readonly id: string
}

export interface ModelSelection {
  /** `provider/id` to pass as `--model`; absent only when the parent has no model either. */
  readonly model?: string
  readonly thinking?: ThinkingLevel
  /** Says what was substituted or dropped, so the parent can report it as the adapter requires. */
  readonly note?: string
}

const LEVELS: ReadonlySet<string> = new Set(THINKING_LADDER)

export function isThinkingLevel(value: string): value is ThinkingLevel {
  return LEVELS.has(value)
}

/**
 * The models this session may use: the `--models` / `enabledModels` scope when one is set, otherwise everything
 * authenticated, as docs/extensions.md#ctxmodelregistry--ctxmodel--ctxthinkinglevel--ctxscopedmodels advises.
 */
export function sessionModels(ctx: {
  readonly scopedModels: readonly { readonly model: Model<string> }[]
  readonly modelRegistry: { getAvailable(): Model<string>[] }
}): CatalogModel[] {
  const scoped = ctx.scopedModels.map((s) => s.model)
  return toCatalog(scoped.length > 0 ? scoped : ctx.modelRegistry.getAvailable())
}

export function toCatalog(models: readonly Model<string>[]): CatalogModel[] {
  return models.map((m) => ({
    provider: m.provider,
    id: m.id,
    reasoning: m.reasoning,
    thinkingLevels: getSupportedThinkingLevels(m)
  }))
}

export function modelKey(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`
}

/** Splits `<model> <effort>` role values and `<family>-<effort>[-fast]` Cursor slugs. */
export function splitEffort(raw: string): { base: string; effort?: ThinkingLevel } {
  const parts = raw.trim().split(/\s+/)
  const last = parts.at(-1)
  if (parts.length >= 2 && last && isThinkingLevel(last)) return { base: parts.slice(0, -1).join(' '), effort: last }
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/-fast$/, '')
  const match = slug.match(/^(.+)-(off|minimal|low|medium|high|xhigh|max)$/)
  if (match?.[1] && match[2] && isThinkingLevel(match[2])) return { base: match[1], effort: match[2] }
  return { base: slug }
}

function preferParent(candidates: readonly CatalogModel[], parent: ParentModel | undefined): CatalogModel | undefined {
  return candidates.find((m) => m.provider === parent?.provider) ?? candidates[0]
}

/** Orders `claude-opus-5-5`, `claude-opus-5.5`, and dated builds by version alone. */
function versionKey(id: string): string {
  return id.replace(/-\d{8}$/, '').replaceAll('.', '-')
}

/** The newest family member, from the parent's provider when it offers the family at all. */
function newestInFamily(
  family: string,
  catalog: readonly CatalogModel[],
  parent: ParentModel | undefined
): CatalogModel | undefined {
  const members = catalog.filter((m) => m.id.startsWith(`claude-${family}-`) || m.id === family)
  const sameProvider = members.filter((m) => m.provider === parent?.provider)
  const pool = sameProvider.length > 0 ? sameProvider : members
  return pool.toSorted((a, b) => COMPARE.compare(versionKey(b.id), versionKey(a.id)))[0]
}

interface Match {
  readonly model: CatalogModel
  readonly substituted: boolean
}

/**
 * Exact `provider/id`, then exact id, then a dated build of that id. Only Claude families fall back to the
 * newest family member, mirroring the Claude Code adapter's `opus`/`sonnet`/`haiku`/`fable` aliases.
 * Every other slug resolves exactly or not at all, so no unconfirmed model is ever chosen.
 */
export function matchModel(base: string, catalog: readonly CatalogModel[], parent?: ParentModel): Match | undefined {
  const lower = base.toLowerCase()
  const byKey = catalog.find((m) => modelKey(m).toLowerCase() === lower)
  if (byKey) return { model: byKey, substituted: false }
  if (lower.includes('/')) return undefined
  const exact = preferParent(
    catalog.filter((m) => m.id.toLowerCase() === lower),
    parent
  )
  if (exact) return { model: exact, substituted: false }
  const dated = preferParent(
    catalog.filter((m) => {
      const id = m.id.toLowerCase()
      return id.startsWith(lower) && DATE_SUFFIX.test(id.slice(lower.length))
    }),
    parent
  )
  if (dated) return { model: dated, substituted: false }
  const family = lower.match(CLAUDE_FAMILY)?.[1]
  const fallback = family ? newestInFamily(family, catalog, parent) : undefined
  return fallback ? { model: fallback, substituted: true } : undefined
}

/** Highest supported level at or below the requested one, so an effort is lowered, never invented. */
export function fitThinking(model: CatalogModel, requested: ThinkingLevel): ThinkingLevel {
  if (model.thinkingLevels.includes(requested)) return requested
  const ceiling = THINKING_LADDER.indexOf(requested)
  const allowed = model.thinkingLevels.filter((level) => THINKING_LADDER.indexOf(level) <= ceiling)
  return allowed.at(-1) ?? 'off'
}

function inheritParent(parent: ParentModel | undefined, thinking: ThinkingLevel | undefined, note?: string) {
  return {
    ...(parent ? { model: modelKey(parent) } : {}),
    ...(thinking ? { thinking } : {}),
    ...(note ? { note } : {})
  }
}

export function resolveModel(
  requested: string | undefined,
  requestedThinking: ThinkingLevel | undefined,
  catalog: readonly CatalogModel[],
  parent: { readonly model?: ParentModel; readonly thinking?: ThinkingLevel }
): ModelSelection {
  const raw = requested?.trim() ?? ''
  if (raw === '' || INHERIT_ALIASES.has(raw.toLowerCase())) {
    return inheritParent(parent.model, requestedThinking ?? parent.thinking)
  }
  // An exact catalog id wins before any slug parsing, so `gpt-5.1-codex-max` or `grok-4-fast` stay themselves.
  const verbatim = catalog.some((m) => modelKey(m) === raw || m.id === raw)
  const { base, effort } = verbatim ? { base: raw, effort: undefined } : splitEffort(raw)
  const match = matchModel(base, catalog, parent.model)
  if (!match) {
    const note = `Model "${raw}" is not available in Pi, so the subagent runs on the parent model.`
    return inheritParent(parent.model, requestedThinking ?? effort ?? parent.thinking, note)
  }
  const wanted = requestedThinking ?? effort
  const thinking = wanted ? fitThinking(match.model, wanted) : undefined
  const notes = [
    match.substituted ? `"${raw}" is not available, so the newest model in its family runs instead.` : '',
    wanted && thinking !== wanted
      ? `${modelKey(match.model)} does not support "${wanted}", so it runs at "${thinking}".`
      : ''
  ].filter(Boolean)
  return {
    model: modelKey(match.model),
    ...(thinking ? { thinking } : {}),
    ...(notes.length > 0 ? { note: notes.join(' ') } : {})
  }
}

export function isAboveRoleCap(level: ThinkingLevel): boolean {
  return THINKING_LADDER.indexOf(level) > THINKING_LADDER.indexOf(ROLE_EFFORT_CAP)
}
