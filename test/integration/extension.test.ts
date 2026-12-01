import { readFile } from 'node:fs/promises'

import { expect, test } from 'vitest'

import { host } from './host.ts'
import { fixture } from './fixture.ts'

test('only workflow commands and orchestration tools are registered by the extension', () => {
  const h = host()
  expect([...h.commands.keys()].sort()).toEqual([
    'loop',
    'poteto-mode',
    'pstack-automation',
    'pstack-pause',
    'setup-pstack'
  ])
  expect([...h.tools.keys()].sort()).toEqual([
    'pstack_delegate',
    'pstack_history',
    'pstack_log',
    'pstack_plan',
    'pstack_pr',
    'pstack_ship',
    'pstack_wake',
    'pstack_watch_pr',
    'pstack_workers',
    'pstack_worktree'
  ])
  expect(h.events.has('before_agent_start')).toBeTruthy()
  expect(h.events.has('session_shutdown')).toBeTruthy()
})

test('the package allowlists source and docs, but not nested dependency installs', async () => {
  const manifest = fixture(
    '{ files: string[]; pi: { extensions: string[]; skills: string[] } }',
    JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
  )
  expect(manifest.files).toStrictEqual(['src/', '!src/**/node_modules', 'README.md', 'CHANGELOG.md', 'LICENSE'])
  for (const path of [...manifest.pi.extensions, ...manifest.pi.skills]) expect(path).toMatch(/^src\//)
})
