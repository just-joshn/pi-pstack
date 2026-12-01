import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import type { McpServerConfig } from '@earendil-works/pi-coding-agent'

import { readBoundedJson } from './fs.ts'
import { isRecord } from './validation.ts'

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

export const readMcpJson = (path: string, optional = false) =>
  readBoundedJson(path, {
    maxBytes: MAX_MCP_BYTES,
    label: 'MCP configuration',
    optional,
    sizeError: 'MCP configuration must be a bounded regular file',
    changedError: 'MCP configuration changed while being read'
  })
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

function buildMcpGrant(
  entries: readonly (readonly [string, unknown])[],
  messages: { collision: string; invalid: (name: string) => string },
  check?: (name: string) => void
): McpGrant {
  if (new Set(entries.map(([name]) => nameInPi(name))).size !== entries.length) throw new Error(messages.collision)
  return Object.fromEntries(
    entries.map(([name, config]) => {
      if (!isServerName(name) || !isGrantable(config)) throw new Error(messages.invalid(name))
      check?.(name)
      return [name, config]
    })
  )
}

export function selectProjectServers(project: unknown, user: unknown, names: readonly string[]): McpGrant {
  const defined = serversOf(project)
  const shadowing = new Set(Object.keys(serversOf(user)).map(nameInPi))
  return buildMcpGrant(
    names.map((name) => [name, Object.hasOwn(defined, name) ? defined[name] : undefined] as const),
    {
      collision: 'Selected MCP server names collide in Pi',
      invalid: (name) => `.pi/mcp.json has no enabled server definition named ${name}`
    },
    (name) => {
      if (shadowing.has(nameInPi(name)))
        throw new Error(`MCP server ${name} is also configured at user level, which a worker would use instead`)
    }
  )
}

export function parseMcpGrant(value: unknown): McpGrant {
  if (!isRecord(value) || !isRecord(value.servers)) throw new Error('Invalid MCP grant')
  return buildMcpGrant(Object.entries(value.servers), {
    collision: 'MCP grant names collide in Pi',
    invalid: (name) => `MCP grant entry ${name} is not allowed`
  })
}

export const mcpDigest = (config: McpServerConfig) => createHash('sha256').update(JSON.stringify(config)).digest('hex')
