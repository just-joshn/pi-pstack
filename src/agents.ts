import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getAgentsDir } from './paths.ts'

export type AgentKind = 'general' | 'poteto-agent' | 'comment-sicko'

export interface ParsedAgentDefinition {
  readonly name: string
  readonly description: string
  readonly body: string
  readonly strippedModelSlug?: string
}

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/

function extractField(frontmatter: string, key: string): string | undefined {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, 'm'))
  return match?.[1]?.trim().replace(/^["']|["']$/g, '')
}

export function parseAgentMarkdown(raw: string, fallbackName: string): ParsedAgentDefinition {
  const match = raw.match(FRONTMATTER_PATTERN)
  if (!match) {
    return { name: fallbackName, description: '', body: raw.trim() }
  }
  const frontmatter = match[1] ?? ''
  const body = (match[2] ?? '').trim()
  const name = extractField(frontmatter, 'name') ?? fallbackName
  const description = extractField(frontmatter, 'description') ?? ''
  const strippedModelSlug = extractField(frontmatter, 'model')
  if (strippedModelSlug) {
    return { name, description, body, strippedModelSlug }
  }
  return { name, description, body }
}

export async function loadBundledAgent(kind: AgentKind): Promise<ParsedAgentDefinition | undefined> {
  if (kind === 'general') {
    return undefined
  }
  const filePath = join(getAgentsDir(), `${kind}.md`)
  const raw = await readFile(filePath, 'utf8')
  return parseAgentMarkdown(raw, kind)
}
