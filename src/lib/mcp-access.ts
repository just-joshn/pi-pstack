import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

import type { McpServerConfig } from '@earendil-works/pi-coding-agent'

import { isRecord, parseJson } from './validation.ts'

export const mcpExtensions = ['builtin:mcp', 'builtin:codemode', 'builtin:tool-search']
export const mcpTools = ['codemode', 'tool_search']

export const mcpGrantFlag = 'pstack-mcp-grant'
export const mcpGrantFile = 'mcp-grant.json'
const grantExtension = fileURLToPath(new URL('../jobs/mcp-grant.ts', import.meta.url))
export const mcpGrantArgs = (grantPath: string) => ['-e', grantExtension, `--${mcpGrantFlag}`, grantPath]

export type McpGrant = Readonly<Record<string, McpServerConfig>>

const serverName = /^[A-Za-z0-9_-]{1,64}$/
const nameInPi = (name: string) => name.replaceAll('-', '_')
const MAX_MCP_BYTES = 262_144

export async function readMcpJson(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > MAX_MCP_BYTES) throw Error('MCP configuration must be a bounded regular file')
    const buffer = Buffer.alloc(stat.size + 1)
    let total = 0
    while (total < buffer.length) {
      const { bytesRead } = await file.read(buffer, total, buffer.length - total, total)
      if (!bytesRead) return parseJson(buffer.subarray(0, total).toString('utf8'), 'MCP configuration')
      total += bytesRead
    }
    throw Error('MCP configuration changed while being read')
  } finally {
    await file.close()
  }
}
export const isServerName = (value: unknown): value is string => typeof value === 'string' && serverName.test(value)

function isGrantable(value: unknown): value is McpServerConfig {
  // Pi denies stored provider login tokens in project files, not in extension registrations.
  if (!isRecord(value) || 'auth' in value || (value.enabled !== undefined && value.enabled !== true)) return false
  const { command, url, type } = value
  return (
    (typeof command === 'string' &&
      command.trim() !== '' &&
      url === undefined &&
      (type === undefined || type === 'stdio')) ||
    (typeof url === 'string' &&
      url.trim() !== '' &&
      command === undefined &&
      (type === undefined || type === 'http' || type === 'streamable-http'))
  )
}

const serversOf = (file: unknown) => (isRecord(file) && isRecord(file.mcpServers) ? file.mcpServers : {})

/** The named entries of a project `.pi/mcp.json`, unchanged. A user-level server of the same name would win in a worker. */
export function selectProjectServers(project: unknown, user: unknown, names: readonly string[]): McpGrant {
  const defined = serversOf(project)
  const shadowing = new Set(Object.keys(serversOf(user)).map(nameInPi))
  if (new Set(names.map(nameInPi)).size !== names.length) throw Error('Selected MCP server names collide in Pi')
  return Object.fromEntries(
    names.map((name) => {
      const config = Object.hasOwn(defined, name) ? defined[name] : undefined
      if (!isServerName(name) || !isGrantable(config))
        throw new Error(`.pi/mcp.json has no enabled server definition named ${name}`)
      if (shadowing.has(nameInPi(name)))
        throw new Error(`MCP server ${name} is also configured at user level, which a worker would use instead`)
      return [name, config]
    })
  )
}

export function parseMcpGrant(value: unknown): McpGrant {
  if (!isRecord(value) || !isRecord(value.servers)) throw new Error('Invalid MCP grant')
  const entries = Object.entries(value.servers)
  if (new Set(entries.map(([name]) => nameInPi(name))).size !== entries.length)
    throw Error('MCP grant names collide in Pi')
  return Object.fromEntries(
    entries.map(([name, config]) => {
      if (!isServerName(name) || !isGrantable(config)) throw new Error(`MCP grant entry ${name} is not allowed`)
      return [name, config]
    })
  )
}

export const mcpDigest = (config: McpServerConfig) => createHash('sha256').update(JSON.stringify(config)).digest('hex')
