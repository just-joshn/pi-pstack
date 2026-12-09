import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'

export type ThinkingOption = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'

export interface AvailablePiModel {
  readonly provider: string
  readonly id: string
  readonly reasoning: boolean
}

export interface ResolvedModelSelection {
  readonly model?: string
  readonly thinking?: ThinkingOption
  readonly note?: string
}

const VALID_THINKING: ReadonlySet<string> = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
const EFFORT_TOKENS: readonly ThinkingOption[] = ['xhigh', 'high', 'medium', 'low', 'minimal', 'off']
const INHERIT_ALIASES: ReadonlySet<string> = new Set(['auto', 'inherit-parent'])

export function isThinkingOption(value: string): value is ThinkingOption {
  return VALID_THINKING.has(value)
}

function formatModelKey(model: AvailablePiModel): string {
  return `${model.provider}/${model.id}`
}

function parseRoleValue(raw: string): { modelPart: string; effort?: ThinkingOption } {
  const trimmed = raw.trim()
  const parts = trimmed.split(/\s+/)
  const last = parts.at(-1)
  if (parts.length >= 2 && last && isThinkingOption(last)) {
    return { modelPart: parts.slice(0, -1).join(' '), effort: last }
  }
  return { modelPart: trimmed }
}

function parseCursorSlug(slug: string): { family: string; effort?: ThinkingOption } | undefined {
  const normalized = slug.toLowerCase().replace(/-fast$/, '')
  for (const effort of EFFORT_TOKENS) {
    if (normalized.endsWith(`-${effort}`)) {
      return { family: normalized.slice(0, -(effort.length + 1)), effort }
    }
  }
  return undefined
}

function findMatchingModel(needle: string, available: readonly AvailablePiModel[]): AvailablePiModel | undefined {
  const lower = needle.toLowerCase().replace(/^cursor-/, '')
  const exact = available.find((m) => formatModelKey(m).toLowerCase() === lower || m.id.toLowerCase() === lower)
  if (exact) return exact

  if (lower.includes('fable')) return undefined
  const families = ['claude-opus', 'claude-sonnet', 'claude-haiku', 'gemini', 'gpt', 'grok']
  const matchedFamily = families.find((prefix) => lower.startsWith(prefix))
  if (!matchedFamily) return undefined
  return available.find((m) => m.id.toLowerCase().includes(matchedFamily))
}

export function resolvePiModel(
  requestedModel: string | undefined,
  requestedThinking: ThinkingOption | undefined,
  available: readonly AvailablePiModel[]
): ResolvedModelSelection {
  if (!requestedModel || INHERIT_ALIASES.has(requestedModel.trim().toLowerCase())) {
    return requestedThinking ? { thinking: requestedThinking } : {}
  }

  const { modelPart, effort } = parseRoleValue(requestedModel)
  const slugInfo = parseCursorSlug(modelPart)
  const targetThinking = requestedThinking ?? effort ?? slugInfo?.effort
  const lookup = slugInfo ? slugInfo.family : modelPart
  const matched = findMatchingModel(lookup, available)

  if (!matched) {
    return {
      note: `Model "${requestedModel}" is unavailable in Pi; inheriting parent model.`
    }
  }

  const thinking = matched.reasoning ? targetThinking : undefined
  const modelKey = formatModelKey(matched)
  return thinking ? { model: modelKey, thinking } : { model: modelKey }
}

export function registerModelsTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'pstack_models',
    label: 'pstack Models',
    description: 'List authenticated Pi models and supported thinking levels for setup-pstack and pstack_task.',
    parameters: Type.Object({}),
    async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
      const models = ctx.modelRegistry.getAvailable().map((m) => ({
        provider: m.provider,
        id: m.id,
        key: `${m.provider}/${m.id}`,
        reasoning: m.reasoning,
        thinkingLevels: m.reasoning ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'] : ['off']
      }))
      const lines = models.map((m) => `${m.key} (reasoning: ${m.reasoning ? 'yes' : 'no'})`)
      const text =
        models.length > 0
          ? `Available Pi models (${models.length}):\n${lines.join('\n')}`
          : 'No authenticated Pi models detected.'
      return {
        content: [{ type: 'text', text }],
        details: { models }
      }
    }
  })
}
