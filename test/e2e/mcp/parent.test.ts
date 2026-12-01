import { expect, test } from 'vitest'

import { echoPrompt, echoServer, starts, workspace } from './harness.ts'
import { runParent } from './parent.ts'

// Each case starts a real Pi 1.7.0 parent with the pstack extension, whose model calls pstack_delegate.
const real = { timeout: 120_000 }
const request = (task: string) => ({
  mode: 'single',
  role: 'general-purpose',
  readOnly: false,
  model: 'scripted/echo',
  thinking: 'off',
  tasks: [task],
  mcpServers: ['fixture']
})

async function project() {
  const ws = await workspace()
  const marker = ws.marker('fixture')
  await ws.configure({ fixture: echoServer(marker) })
  return { ws, marker, request: request(echoPrompt('mcp__fixture__echo')) }
}

test('a real parent asks its operator, and an approved worker reaches the project server', real, async () => {
  const { ws, marker, request } = await project()

  const outcome = await runParent(ws, { trusted: true, mode: 'rpc', approve: true, request })

  expect(outcome.isError).toBe(false)
  expect(outcome.text).toContain('echo:hi')
  expect(outcome.prompts).toHaveLength(1)
  expect(outcome.prompts[0]).toContain(marker)
  expect(await starts(marker)).toBe(1)
})

test('a real parent whose operator says no, or that is untrusted or has no UI, starts no server', real, async () => {
  const { ws, marker, request } = await project()
  const cases = [
    { options: { trusted: true, mode: 'rpc', approve: false }, failure: /not authorized/, asked: 1 },
    { options: { trusted: false, mode: 'rpc', approve: true }, failure: /trusted project/, asked: 0 },
    { options: { trusted: true, mode: 'json', approve: true }, failure: /interactive approval/, asked: 0 }
  ] as const

  for (const { options, failure, asked } of cases) {
    const outcome = await runParent(ws, { ...options, request })
    expect(outcome.isError).toBe(true)
    expect(outcome.text).toMatch(failure)
    expect(outcome.prompts).toHaveLength(asked)
  }
  expect(await starts(marker)).toBe(0)
})
