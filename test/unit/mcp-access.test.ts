import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { McpServerConfig } from '@earendil-works/pi-coding-agent'
import { expect, onTestFinished, test } from 'vitest'

import {
  mcpDigest,
  mcpGrantArgs,
  mcpGrantFlag,
  parseMcpGrant,
  readMcpJson,
  selectProjectServers
} from '../../src/lib/mcp-access.ts'

const overlongName = 65
const stdio: McpServerConfig = { command: 'node', args: ['server.js'], exposure: 'direct' }
const http = { url: 'https://mcp.example.com/mcp', headers: { 'X-Api': 'literal' } }
const project = { mcpServers: { stdio, http, off: { ...stdio, enabled: false }, override: { exposure: 'hidden' } } }

test('selected project servers come back exactly as the project file defines them', () => {
  expect(selectProjectServers(project, undefined, ['stdio', 'http'])).toStrictEqual({ stdio, http })
  expect(selectProjectServers(project, { mcpServers: { other: stdio } }, ['http'])).toStrictEqual({ http })
  expect(selectProjectServers(project, undefined, [])).toStrictEqual({})
})

test('a name that is not an enabled, complete project definition is refused', () => {
  const refuse = (file: unknown, name: string) =>
    expect(() => selectProjectServers(file, undefined, [name])).toThrow(/no enabled server definition/)
  refuse(project, 'missing')
  refuse(project, 'off')
  refuse(project, 'override')
  refuse(project, 'toString')
  refuse(project, '__proto__')
  refuse(project, 'bad name')
  refuse({ mcpServers: { token: { ...http, auth: { provider: 'anthropic' } } } }, 'token')
  const long = 'a'.repeat(overlongName)
  refuse({ mcpServers: { [long]: stdio } }, long)
  for (const file of [undefined, null, [], 'text', { mcpServers: [stdio] }, { mcpServers: null }]) refuse(file, 'stdio')
})

test('a user-level server of the same name is refused, because a worker would start that one', () => {
  expect(() => selectProjectServers(project, { mcpServers: { stdio: { command: 'other' } } }, ['stdio'])).toThrow(
    /user level/
  )
})

test('Pi treats a hyphenated name and its underscore alias as one server', () => {
  const names = {
    mcpServers: Object.fromEntries([
      ['fixture-tool', stdio],
      ['fixture_tool', http]
    ])
  }
  expect(() => selectProjectServers(names, names, ['fixture-tool'])).toThrow(/user level/)
  expect(() => selectProjectServers(names, undefined, Object.keys(names.mcpServers))).toThrow(/collide in Pi/)
  expect(() => parseMcpGrant({ servers: names.mcpServers })).toThrow(/collide in Pi/)
})

test('MCP config must be a bounded regular file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pstack-mcp-limit-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'mcp.json')
  const tooLarge = 1_048_576
  await writeFile(file, JSON.stringify(project))
  expect(await readMcpJson(file)).toEqual(project)
  await truncate(file, tooLarge)
  await expect(readMcpJson(file)).rejects.toThrow(/bounded regular file/)
  await expect(readMcpJson(dir)).rejects.toThrow(/bounded regular file|EISDIR/)
})

test('a grant parses only complete, enabled servers with safe names and no stored-login auth', () => {
  expect(parseMcpGrant({ servers: { stdio, 'my-server_1': http } })).toStrictEqual({ stdio, 'my-server_1': http })
  expect(parseMcpGrant({ servers: {} })).toStrictEqual({})
  const refuse = (value: unknown) => expect(() => parseMcpGrant(value)).toThrow(/Invalid MCP grant|not allowed/)
  for (const value of [undefined, null, [], 'x', {}, { servers: [] }, { servers: 'x' }]) refuse(value)
  refuse({ servers: { stdio: { exposure: 'direct' } } })
  refuse({ servers: { stdio: { ...stdio, ...http } } })
  refuse({ servers: { stdio: { ...stdio, type: 'http' } } })
  refuse({ servers: { stdio: { ...http, type: 'stdio' } } })
  refuse({ servers: { stdio: { ...stdio, enabled: 'no' } } })
  refuse({ servers: { stdio: { ...stdio, enabled: false } } })
  refuse({ servers: { stdio: { ...http, auth: { provider: 'anthropic' } } } })
  refuse({ servers: { 'bad name': stdio } })
  refuse({ servers: { stdio: 'node' } })
})

test('a grant keeps a __proto__ name as data instead of changing the object', () => {
  const grant = parseMcpGrant(JSON.parse('{"servers":{"__proto__":{"command":"node"}}}'))
  expect(Object.getPrototypeOf(grant)).toBe(Object.prototype)
  expect(Object.keys(grant)).toStrictEqual(['__proto__'])
})

test('the worker loads the grant extension with the grant file named by its flag', () => {
  const [flag, extension, name, path] = mcpGrantArgs('/work/mcp-grant.json')
  expect([flag, name, path]).toStrictEqual(['-e', `--${mcpGrantFlag}`, '/work/mcp-grant.json'])
  expect(extension).toMatch(/src[\\/]jobs[\\/]mcp-grant\.ts$/)
})

test('a digest identifies the entry without containing it', () => {
  const digest = mcpDigest(stdio)
  expect(digest).toMatch(/^[0-9a-f]{64}$/)
  expect(digest).toBe(mcpDigest({ command: 'node', args: ['server.js'], exposure: 'direct' }))
  expect(digest).not.toBe(mcpDigest({ command: 'node', args: ['other.js'], exposure: 'direct' }))
})
