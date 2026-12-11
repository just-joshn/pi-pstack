import { expect, it, vi } from 'vitest'
import { parseHeartbeat } from '../../src/heartbeat.ts'
import { fixture } from '../helpers/model-fixture.mts'
import { createFixtureSession } from '../helpers/session.ts'

const rangeMessage = 'Use a 1-second to 24-hour interval and an exit condition of at most 2000 characters.'

it.each([
  ['14400s', '4h'],
  ['86400s', '24h'],
  ['1440m', '24h'],
  ['60s', '1m']
])('accepts the %s heartbeat interval as %s', (interval, equivalent) => {
  expect(parseHeartbeat(`${interval} tests pass`)).toEqual(parseHeartbeat(`${equivalent} tests pass`))
  expect(parseHeartbeat(`${interval} tests pass`).predicate).toBe('tests pass')
})

it.each(['0s', '86401s', '1441m', '25h', '99999999999999999999s'])(
  'rejects the out-of-range %s interval with the range message',
  (interval) => {
    expect(() => parseHeartbeat(`${interval} tests pass`)).toThrow(rangeMessage)
  }
)

async function rpcSession() {
  const fx = await fixture(({ messages }) => {
    const last = messages.at(-1)
    if (last?.role === 'user' && JSON.stringify(last.content).includes('Check the loop')) {
      return { calls: [{ name: 'pstack_loop_stop', args: {} }] }
    }
    return { text: 'Fixture completed' }
  })
  const { session, ui } = await createFixtureSession(fx, 'rpc')
  const notices: string[] = []
  const errors: string[] = []
  await session.bindExtensions({
    mode: 'rpc',
    uiContext: { ...ui, notify: (message) => notices.push(message) },
    onError: ({ error }) => errors.push(error)
  })
  return { fx, session, notices, errors }
}

it.each([
  ['/pstack-loop stop', '600'],
  ['stop tool', '300']
])('re-arms the last schedule after %s', async (how, expected) => {
  const { fx, session, notices, errors } = await rpcSession()
  try {
    await session.prompt('/pstack-loop 10m tests pass')
    if (how === 'stop tool') {
      await session.prompt('/pstack-loop 5m lint passes')
      await session.prompt('Check the loop')
    } else {
      await session.prompt('/pstack-loop stop')
    }
    await session.prompt('/pstack-loop status')
    expect(notices.at(-1)).toBe('Pstack heartbeat is stopped.')
    await session.prompt('/pstack-loop resume')
    expect(errors).toEqual([])
    expect(notices.at(-1)).toBe(`Pstack heartbeat active every ${expected}s while Pi is open.`)
    await session.prompt('/pstack-loop status')
    expect(notices.at(-1)).toBe(`Pstack heartbeat active every ${expected}s.`)
  } finally {
    await session.prompt('/pstack-loop stop')
    session.dispose()
    await fx.close()
  }
})

it('says a mode change in an unsaved session lasts only until the session has a message', async () => {
  const fx = await fixture(() => ({ text: 'Fixture completed' }))
  const { session } = await createFixtureSession(fx)
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  const lastNotice = () => JSON.stringify(session.messages.at(-1))
  try {
    await session.prompt('/pstack-mode on')
    expect(lastNotice()).toContain('Poteto mode is on.')
    expect(lastNotice()).toContain('Pi saves this session at its first message')
    expect(stderr).toHaveBeenLastCalledWith(
      'Poteto mode is on. Pi saves this session at its first message. If this run ends before one, the setting is not kept.\n'
    )
    await session.prompt('Start the conversation')
    await session.prompt('/pstack-mode off')
    expect(lastNotice()).toContain('Poteto mode is off.')
    expect(lastNotice()).not.toContain('first message')
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('says a mode change in a session without a file applies only to this run', async () => {
  const fx = await fixture(() => ({ text: 'Fixture completed' }))
  const { session } = await createFixtureSession(fx, 'print', false, false)
  vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  try {
    await session.prompt('Start the conversation')
    await session.prompt('/pstack-mode on')
    expect(JSON.stringify(session.messages.at(-1))).toContain(
      'Poteto mode is on. This session is not saved, so the setting applies only to this run.'
    )
  } finally {
    session.dispose()
    await fx.close()
  }
})
