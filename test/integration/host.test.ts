import { fixture } from './fixture.ts'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import '../../extensions/pstack.ts'
import { host, readResult, sandbox } from './host.ts'

test('an extension imported before the test host still uses only the sandbox', async () => {
  const h = host()
  await h.cmd('setup-pstack', 'show')
  expect(h.shown().path).toBe(join(sandbox, 'pstack', 'models.json'))
  const history = fixture('{ artifacts: string }', readResult(await h.call('pstack_history', {})))
  expect(history.artifacts).toBe(join(sandbox, 'pstack', 'sessions', h.ctx.sessionManager.getSessionId()))
})
