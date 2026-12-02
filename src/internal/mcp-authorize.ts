import { join } from 'node:path'

import { type ExtensionAPI, type ExtensionContext, getAgentDir } from '@earendil-works/pi-coding-agent'

import { atomicWrite } from '../lib/fs.ts'
import { isBennyRun } from '../lib/jobs.ts'
import { type McpGrant, mcpDigest, mcpGrantFile, readMcpJson, selectProjectServers } from '../lib/mcp-access.ts'
import { appendAuthorization, fail } from './support.ts'

const REVIEW_LIMIT_CHARS = 8_000
const HEX_RADIX = 16
const ESCAPE_DIGITS = 4
const hiddenCharacter = /(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu
const visible = (text: string) =>
  text.replace(
    hiddenCharacter,
    (char) => `\\u${(char.codePointAt(0) ?? 0).toString(HEX_RADIX).padStart(ESCAPE_DIGITS, '0')}`
  )

function approvalText(grant: McpGrant) {
  const entries = Object.entries(grant).map(([name, config]) => `${name}: ${visible(JSON.stringify(config, null, 2))}`)
  const text = [
    'Worker checkouts are untrusted, so Pi loads none of their .pi/mcp.json. Approving starts exactly these entries',
    'in each write worker of this call. Values in env and headers may expand environment variables or run commands.',
    '',
    ...entries
  ].join('\n')
  return text.length > REVIEW_LIMIT_CHARS ? fail('These MCP server entries are too long to review and approve') : text
}

export async function authorizeProjectMcp(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  names: readonly string[],
  signal?: AbortSignal
): Promise<McpGrant> {
  if (isBennyRun()) fail('Benny delegates get no MCP servers')
  if (!ctx.isProjectTrusted?.()) fail('Project MCP servers need a trusted project, which this session does not have')
  if (!ctx.hasUI) fail('Project MCP servers for workers need interactive approval, which this Pi mode cannot show')
  const [project, user] = await Promise.all([
    readMcpJson(join(ctx.cwd, '.pi', 'mcp.json'), true),
    readMcpJson(join(getAgentDir(), 'mcp.json'), true)
  ])
  const grant = selectProjectServers(project, user, names)
  const approved = await ctx.ui.confirm(
    'Give write workers these project MCP servers?',
    approvalText(grant),
    signal ? { signal } : undefined
  )
  if (!approved) fail('Project MCP servers not authorized')
  signal?.throwIfAborted()
  appendAuthorization(pi, {
    action: 'mcp-worker',
    servers: Object.entries(grant).map(([name, config]) => ({ name, sha256: mcpDigest(config) }))
  })
  return grant
}

export async function writeMcpGrant(sessionDir: string, grant: McpGrant) {
  const path = join(sessionDir, mcpGrantFile)
  await atomicWrite(path, JSON.stringify({ servers: grant }))
  return path
}
