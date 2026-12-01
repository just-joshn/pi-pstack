import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, onTestFinished, test } from 'vitest'

import grantExtension from '../../src/jobs/mcp-grant.ts'
import { mcpGrantFlag } from '../../src/lib/mcp-access.ts'
import { testPi } from './pi-fixture.ts'

type Handler = (...args: never[]) => unknown
const stdio = { command: 'node', args: ['server.js'] }
const http = { url: 'https://mcp.example.com/mcp' }

async function grantFile(contents: string) {
  const dir = await mkdtemp(join(tmpdir(), 'pstack-grant-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'mcp-grant.json')
  await writeFile(path, contents)
  return path
}

/** The extension in a stub Pi that reports `flag` as its flag value and records what it registers. */
function load(flag: string | undefined) {
  const flags: string[] = []
  const registered: [string, unknown][] = []
  const handlers = new Map<string, Handler>()
  grantExtension(
    testPi({
      registerFlag: (name) => {
        flags.push(name)
      },
      getFlag: () => flag,
      on: (name: string, handler: Handler) => {
        handlers.set(name, handler)
        return () => handlers.delete(name)
      },
      registerMcpServer: (name, config) => {
        registered.push([name, config])
      }
    })
  )
  return {
    flags,
    registered,
    async start() {
      const handler = handlers.get('session_start')
      if (!handler) throw new Error('The extension did not handle session_start')
      await Reflect.apply(handler, undefined, [])
    }
  }
}

test('the extension registers the flag and, at session start, exactly the servers the grant file lists', async () => {
  const { flags, registered, start } = load(await grantFile(JSON.stringify({ servers: { stdio, http } })))
  expect(flags).toStrictEqual([mcpGrantFlag])
  expect(registered, 'nothing starts before the session does').toStrictEqual([])

  await start()

  expect(registered).toStrictEqual([
    ['stdio', stdio],
    ['http', http]
  ])
})

test('a worker started without the flag registers nothing', async () => {
  const { registered, start } = load(undefined)
  await start()
  expect(registered).toStrictEqual([])
})

test('a missing, unparseable or disallowed grant registers nothing at all', async () => {
  const contents = [
    JSON.stringify({ servers: { stdio, bad: { ...http, auth: { provider: 'anthropic' } } } }),
    JSON.stringify({ servers: { stdio, off: { ...http, enabled: false } } }),
    JSON.stringify({ servers: 'stdio' }),
    '{ not json'
  ]
  const files = [...(await Promise.all(contents.map(grantFile))), '/nonexistent/mcp-grant.json']

  for (const file of files) {
    const { registered, start } = load(file)
    await expect(start()).rejects.toThrow()
    expect(registered).toStrictEqual([])
  }
})
