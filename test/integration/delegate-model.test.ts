import { expect, it } from 'vitest'
import { fixture } from '../helpers/model-fixture.mts'
import { createFixtureSession } from '../helpers/session.ts'

const call = (name: string, args: Record<string, unknown>) => ({ calls: [{ name, args }] })

// The parent picks a model for one job, as Claude Code's Agent tool accepts `model` and `effort`.
it.each([
  ['fixture-alt/gemini-4-neon', 'gemini-4-neon', /using fixture-alt\/gemini-4-neon:off\.$/],
  [
    'fixture/not-listed',
    'claude-opus-5-5',
    /using fixture\/claude-opus-5-5:off\. fixture\/not-listed unavailable\. Used the bug-fix model\./
  ]
])('starts a worker on the model the parent names: %s', async (model, served, started) => {
  const fx = await fixture(({ messages }) => {
    const user = JSON.stringify(messages.findLast((message) => message.role === 'user')?.content ?? '')
    const last = messages.at(-1)
    if (user.includes('WORKER_MODEL')) return { text: 'Worker finished.' }
    if (last?.role !== 'tool') return call('pstack_delegate', { role: 'bug-fix', brief: 'WORKER_MODEL', model })
    const id = /Started ([a-f0-9-]{36})/.exec(JSON.stringify(last.content))?.[1]
    return id && !JSON.stringify(last.content).includes('complete')
      ? call('pstack_workers', { action: 'wait', ids: [id] })
      : { text: 'done' }
  })
  const { session } = await createFixtureSession(fx, 'rpc')
  try {
    await session.prompt('Delegate the job.')
    const results = session.messages
      .filter((message) => message.role === 'toolResult')
      .map((message) => JSON.stringify(message.content))
    expect(JSON.parse(results[0] ?? '[]')[0]?.text).toMatch(started)
    const worker = fx.requests.find(
      (request) => JSON.stringify(request.messages).includes('WORKER_MODEL') && request.model !== 'fixture-model'
    )
    expect(worker?.model).toBe(served)
  } finally {
    session.dispose()
    await fx.close()
  }
})
