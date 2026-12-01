import { join } from 'node:path'

import { expect, test, vi } from 'vitest'

import { delegation, exists, onlyWorker, workerDirectories } from './delegation.ts'
import { echoPrompt, echoServer, starts, workspace } from './harness.ts'

// Each case starts real Pi 1.7.0 processes: a model probe and the worker itself.
const real = { timeout: 120_000 }
const worker = { mode: 'single', role: 'general-purpose', model: 'scripted/echo', thinking: 'off', readOnly: false }
const askForEcho = { ...worker, tasks: [echoPrompt('mcp__fixture__echo')] }

test(
  'a worker reaches only the project server its operator approved, in a checkout Pi does not trust',
  real,
  async () => {
    const ws = await workspace()
    const marker = ws.marker('fixture')
    const server = echoServer(marker)
    await ws.configure({ fixture: server })
    const operator = delegation(ws, { confirm: true })

    const response = await operator.call({ ...askForEcho, mcpServers: ['fixture'] })
    const { summary, path, sessionDir } = onlyWorker(response)

    expect(summary).toContain('echo:hi')
    expect(await starts(marker)).toBe(1)
    expect(path, 'a detached checkout, not the parent project').not.toBe(ws.project)
    expect(await exists(join(path, '.pi', 'mcp.json')), 'the checkout holds the project config Pi ignores').toBe(true)
    expect(operator.prompts).toHaveLength(1)
    expect(operator.prompts[0]).toContain(marker)
    expect(await exists(join(sessionDir, 'mcp-grant.json'))).toBe(false)
    expect(JSON.stringify(operator.entries), 'the session records digests, not the entry').not.toContain(marker)
    expect(operator.entries).toMatchObject([
      { customType: 'pstack.authorization', data: { action: 'mcp-worker', servers: [{ name: 'fixture' }] } },
      { customType: 'pstack.worker', data: { workers: [expect.objectContaining({ sessionDir, status: 'queued' })] } },
      { customType: 'pstack.worker', data: { workers: [expect.objectContaining({ sessionDir, status: 'done' })] } }
    ])
  }
)

test('without an approval the same checkout cannot reach or start the project server', real, async () => {
  const ws = await workspace()
  const marker = ws.marker('fixture')
  await ws.configure({ fixture: echoServer(marker) })
  const operator = delegation(ws, { confirm: true })

  const { summary } = onlyWorker(await operator.call(askForEcho))

  expect(summary).toContain('UNAVAILABLE')
  expect(summary).not.toContain('echo:hi')
  expect(await starts(marker)).toBe(0)
  expect(operator.prompts).toStrictEqual([])
})

test(
  'a denied approval, a Pi mode without a UI and an untrusted project launch no worker and start no server',
  real,
  async () => {
    const ws = await workspace()
    const marker = ws.marker('fixture')
    await ws.configure({ fixture: echoServer(marker) })
    const request = { ...askForEcho, mcpServers: ['fixture'] }

    const denied = delegation(ws, { confirm: false })
    await expect(denied.call(request)).rejects.toThrow(/not authorized/)
    expect(denied.prompts).toHaveLength(1)
    const headless = delegation(ws, { confirm: true, interactive: false })
    await expect(headless.call(request)).rejects.toThrow(/interactive approval/)
    const untrusted = delegation(ws, { confirm: true, trusted: false })
    await expect(untrusted.call(request)).rejects.toThrow(/trusted project/)

    expect([...headless.prompts, ...untrusted.prompts], 'neither asked an operator').toStrictEqual([])
    expect(await starts(marker)).toBe(0)
    expect(await workerDirectories(ws)).toStrictEqual([])
  }
)

test('read-only and Benny delegation refuse the grant before any approval is asked', real, async () => {
  const ws = await workspace()
  await ws.configure({ fixture: echoServer(ws.marker('fixture')) })
  const operator = delegation(ws, { confirm: true, providedByExtension: false })

  await expect(operator.call({ ...askForEcho, readOnly: true, mcpServers: ['fixture'] })).rejects.toThrow(
    /need write workers/
  )
  vi.stubEnv('PSTACK_BENNY_RUN', '1')
  await expect(operator.call({ ...askForEcho, mcpServers: ['fixture'] })).rejects.toThrow(/Benny/)

  expect(operator.prompts).toStrictEqual([])
  expect(await starts(ws.marker('fixture'))).toBe(0)
  expect(await workerDirectories(ws)).toStrictEqual([])
})

test('a project config changed after approval starts neither the old nor the new entry unapproved', real, async () => {
  const ws = await workspace()
  const approved = ws.marker('approved')
  const swapped = ws.marker('swapped')
  await ws.configure({ fixture: echoServer(approved) })
  // The operator is looking at the dialog when the file changes under it.
  const operator = delegation(ws, {
    confirm: async () => {
      await ws.configure({ fixture: echoServer(swapped) })
      return true
    }
  })

  const { summary } = onlyWorker(await operator.call({ ...askForEcho, mcpServers: ['fixture'] }))

  expect(summary).toContain('echo:hi')
  expect(await starts(approved), 'the worker started what was shown').toBe(1)
  expect(await starts(swapped), 'the swapped entry never started').toBe(0)
})

test('resuming asks again about the entry as it is now, and a denial starts nothing', real, async () => {
  const ws = await workspace()
  const first = ws.marker('first')
  const second = ws.marker('second')
  await ws.configure({ fixture: echoServer(first) })
  const initial = delegation(ws, { confirm: true })
  const { sessionDir } = onlyWorker(await initial.call({ ...askForEcho, mcpServers: ['fixture'] }))
  expect(await starts(first)).toBe(1)

  await ws.configure({ fixture: echoServer(second) })
  const resume = { mode: 'single', resume: sessionDir, tasks: [echoPrompt('mcp__fixture__echo')] }
  const denied = delegation(ws, { confirm: false })
  await expect(denied.call(resume)).rejects.toThrow(/not authorized/)
  expect(denied.prompts[0], 'it asks about the changed entry').toContain(second)
  expect(await starts(second)).toBe(0)

  const approved = delegation(ws, { confirm: true })
  const { summary } = onlyWorker(await approved.call(resume))
  expect(summary).toContain('echo:hi')
  expect(await starts(second)).toBe(1)
  expect(await starts(first), 'the old entry stays stopped').toBe(1)
})
