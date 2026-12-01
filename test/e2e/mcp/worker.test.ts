import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { echoServer, runWorker, starts, workspace } from './harness.ts'
import { writeMcpGrant } from '../../../src/jobs/mcp-authorize.ts'

// Each case starts real Pi 1.7.0 workers with the offline scripted model.
const real = { timeout: 120_000 }
const tool = 'mcp__fixture__echo'

async function grantFile(ws: Awaited<ReturnType<typeof workspace>>, servers: Record<string, unknown>) {
  const dir = join(ws.dir, 'grants')
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'mcp-grant.json')
  await writeFile(path, JSON.stringify({ servers }))
  return path
}

test('a write worker reaches a user-level server; read-only and Benny workers do not', real, async () => {
  const ws = await workspace()
  const marker = ws.marker('user')
  await writeFile(join(ws.agent, 'mcp.json'), JSON.stringify({ mcpServers: { fixture: echoServer(marker) } }))

  const write = await runWorker(ws, { cwd: ws.project, readOnly: false, tool })
  expect(write).toMatchObject({ status: 'success', report: expect.stringContaining('echo:hi') })
  expect(await starts(marker)).toBe(1)

  const read = await runWorker(ws, { cwd: ws.project, readOnly: true, tool })
  vi.stubEnv('PSTACK_BENNY_RUN', '1')
  const benny = await runWorker(ws, { cwd: ws.project, readOnly: false, tool })

  for (const outcome of [read, benny]) {
    expect(outcome.status).toBe('success')
    expect(outcome.report).toContain('RESULT')
    expect(outcome.report).not.toContain('echo:hi')
  }
  expect(await starts(marker), 'no further start').toBe(1)
})

test('a granted server never starts for a read-only or Benny worker, whatever the grant file says', real, async () => {
  const ws = await workspace()
  const marker = ws.marker('granted')
  const mcpGrant = await writeMcpGrant(ws.dir, { fixture: echoServer(marker) })

  const read = await runWorker(ws, { cwd: ws.project, readOnly: true, tool, mcpGrant })
  vi.stubEnv('PSTACK_BENNY_RUN', '1')
  const benny = await runWorker(ws, { cwd: ws.project, readOnly: false, tool, mcpGrant })

  for (const outcome of [read, benny]) {
    expect(outcome.status).toBe('success')
    expect(outcome.report).not.toContain('echo:hi')
  }
  expect(await starts(marker)).toBe(0)
})

test('an altered or missing grant starts no server in a write worker', real, async () => {
  const ws = await workspace()
  const marker = ws.marker('altered')
  const credentialed = { ...echoServer(marker), auth: { provider: 'anthropic' } }
  const attempts = [
    await grantFile(ws, { fixture: credentialed }),
    await grantFile(ws, { fixture: { ...echoServer(marker), enabled: false } }),
    join(ws.dir, 'missing-grant.json')
  ]

  for (const mcpGrant of attempts) {
    const outcome = await runWorker(ws, { cwd: ws.project, readOnly: false, tool, mcpGrant })
    expect(outcome.status).toBe('success')
    expect(outcome.report).toContain('UNAVAILABLE')
  }
  expect(await starts(marker)).toBe(0)
})
