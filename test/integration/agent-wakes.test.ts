import { expect, it } from 'vitest'
import { type FixtureRequest, fixture } from '../helpers/model-fixture.mts'
import { createFixtureSession } from '../helpers/session.ts'

const call = (name: string, args: Record<string, unknown>) => ({ calls: [{ name, args }] })
const wakePrefix = 'Background pstack worker'
const pollMs = 25
const waitLimitMs = 5000
const quietMs = 1500

async function eventually(check: () => boolean, limit = waitLimitMs) {
  const end = Date.now() + limit
  while (!check()) {
    if (Date.now() > end) return false
    await new Promise((done) => setTimeout(done, pollMs))
  }
  return true
}

const sent = (request: FixtureRequest) => JSON.stringify(request.messages)

// autonomous-run step 2 and autopilot-full step 6: the agent arms the wake mechanism itself.
it('lets the model arm the heartbeat, wakes it, and lets it stop at the predicate', async () => {
  const fx = await fixture(({ messages }) => {
    const all = JSON.stringify(messages)
    const last = messages.at(-1)
    if (last?.role === 'tool') return { text: 'ok' }
    if (all.includes('LOOP_PREDICATE_MET')) return call('pstack_loop_stop', {})
    if (all.includes('ARM_THE_LOOP'))
      return call('pstack_loop_start', { interval: '1s', condition: 'LOOP_PREDICATE_MET' })
    return { text: 'ok' }
  })
  const { session, ui } = await createFixtureSession(fx, 'rpc')
  await session.bindExtensions({ mode: 'rpc', uiContext: ui })
  try {
    await session.prompt('ARM_THE_LOOP')
    const armed = session.messages.find((message) => message.role === 'toolResult')
    expect(JSON.stringify(armed?.content)).toContain('Pstack heartbeat active every 1s while Pi is open.')
    expect(
      await eventually(() => fx.requests.some((request) => sent(request).includes('Pstack heartbeat. Check')))
    ).toBe(true)
    expect(
      await eventually(() =>
        session.messages.some(
          (message) =>
            message.role === 'toolResult' && JSON.stringify(message.content).includes('Pstack heartbeat stopped.')
        )
      )
    ).toBe(true)
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('refuses to arm a heartbeat that could never wake in print mode', async () => {
  const fx = await fixture(({ messages }) =>
    messages.at(-1)?.role === 'tool'
      ? { text: JSON.stringify(messages.at(-1)?.content) }
      : call('pstack_loop_start', { interval: '1s', condition: 'never' })
  )
  const { session } = await createFixtureSession(fx, 'print')
  try {
    await session.prompt('Arm it.')
    const result = session.messages.find((message) => message.role === 'toolResult')
    expect(JSON.stringify(result?.content)).toContain('A heartbeat needs an open interactive or RPC session.')
  } finally {
    session.dispose()
    await fx.close()
  }
})

// Claude Code guide: background subagents "notify you when they finish". A worker nobody waits on wakes the parent.
it.each([
  ['wakes the parent when a worker it is not waiting on finishes', false],
  ['does not wake the parent for a worker it already waited on', true]
])('%s', async (_label, waits) => {
  const fx = await fixture(({ messages }) => {
    const user = JSON.stringify(messages.find((message) => message.role === 'user')?.content ?? '')
    const last = messages.at(-1)
    if (user.includes('WORKER_BACKGROUND')) return { text: 'BACKGROUND_RESULT' }
    if (last?.role !== 'tool')
      return JSON.stringify(last).includes(wakePrefix)
        ? { text: 'woken' }
        : call('pstack_delegate', { role: 'swarm workers', brief: 'WORKER_BACKGROUND' })
    const id = /Started ([a-f0-9-]{36})/.exec(JSON.stringify(last.content))?.[1]
    return waits && id ? call('pstack_workers', { action: 'wait', ids: [id] }) : { text: 'started' }
  })
  const { session } = await createFixtureSession(fx, 'rpc')
  try {
    await session.prompt('Start the background job.')
    const woke = () =>
      fx.requests.some((request) => sent(request).includes(wakePrefix) && sent(request).includes('BACKGROUND_RESULT'))
    expect(await eventually(woke, waits ? quietMs : waitLimitMs)).toBe(!waits)
  } finally {
    session.dispose()
    await fx.close()
  }
})

// A fan-out starts each worker before it waits. A worker that ends in between is collected by the wait, so it must
// not also start a turn of its own.
it('does not wake the parent for a worker that ended before the parent waited on it', async () => {
  const fx = await fixture(({ messages }) => {
    const user = JSON.stringify(messages.find((message) => message.role === 'user')?.content ?? '')
    const last = messages.at(-1)
    if (user.includes('WORKER_EARLY')) return { text: 'EARLY_RESULT' }
    if (JSON.stringify(last).includes(wakePrefix)) return { text: 'woken' }
    if (last?.role !== 'tool') return call('pstack_delegate', { role: 'swarm workers', brief: 'WORKER_EARLY' })
    const text = JSON.stringify(last.content)
    const id = /Started ([a-f0-9-]{36})/.exec(JSON.stringify(messages))?.[1]
    if (text.includes('Started')) return call('bash', { command: 'sleep 0.5' })
    return text.includes('EARLY_RESULT') ? { text: 'collected' } : call('pstack_workers', { action: 'wait', ids: [id] })
  })
  const { session } = await createFixtureSession(fx, 'rpc')
  try {
    await session.prompt('Start then collect the worker.')
    expect(JSON.stringify(session.messages)).toContain('EARLY_RESULT')
    expect(await eventually(() => fx.requests.some((request) => sent(request).includes(wakePrefix)), quietMs)).toBe(
      false
    )
  } finally {
    session.dispose()
    await fx.close()
  }
})
