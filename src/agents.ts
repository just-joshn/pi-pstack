import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getAgentsDir } from './paths.ts'

export const AGENT_KINDS = ['general', 'poteto-agent', 'comment-sicko'] as const
export type AgentKind = (typeof AGENT_KINDS)[number]
const AGENT_KIND_SET: ReadonlySet<unknown> = new Set(AGENT_KINDS)

export function isAgentKind(value: unknown): value is AgentKind {
  return AGENT_KIND_SET.has(value)
}

export interface ParsedAgentDefinition {
  readonly name: string
  readonly description: string
  readonly body: string
  /** Cursor `model:` slug, dropped so it never reaches Pi; the parent passes a mapped model instead. */
  readonly strippedModelSlug?: string
  /** Cursor `is_background:`; the default for `background` when the call leaves it out. */
  readonly isBackground: boolean
}

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/

function extractField(frontmatter: string, key: string): string | undefined {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))
  return match?.[1]?.trim().replace(/^["']|["']$/g, '')
}

export function parseAgentMarkdown(raw: string, fallbackName: string): ParsedAgentDefinition {
  const match = raw.match(FRONTMATTER_PATTERN)
  if (!match) return { name: fallbackName, description: '', body: raw.trim(), isBackground: false }
  const frontmatter = match[1] ?? ''
  const strippedModelSlug = extractField(frontmatter, 'model')
  return {
    name: extractField(frontmatter, 'name') ?? fallbackName,
    description: extractField(frontmatter, 'description') ?? '',
    body: (match[2] ?? '').trim(),
    isBackground: extractField(frontmatter, 'is_background') === 'true',
    ...(strippedModelSlug ? { strippedModelSlug } : {})
  }
}

export async function loadBundledAgent(kind: AgentKind): Promise<ParsedAgentDefinition | undefined> {
  if (kind === 'general') return undefined
  const raw = await readFile(join(getAgentsDir(), `${kind}.md`), 'utf8')
  return parseAgentMarkdown(raw, kind)
}
