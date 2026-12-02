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
  for (const event of [
    'session_start',
    'before_agent_start',
    'tool_call',
    'tool_result',
    'turn_end',
    'agent_before_settle',
    'agent_settled',
    'session_before_compact',
    'session_tree',
    'session_shutdown'
  ]) {
    expect(h.events.has(event), `missing lifecycle handler for ${event}`).toBeTruthy()
  }
})

test('the package allowlists source and docs, but not nested dependency installs', async () => {
  const manifest = fixture(
    '{ files: string[]; pi: { extensions: string[]; skills: string[] } }',
    JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
  )
  expect(manifest.files).toStrictEqual([
    'extensions/',
    'src/',
    'skills/',
    'agents/',
    'upstream/',
    'automations/',
    'licenses/',
    'docs/guide/',
    '!**/node_modules',
    'README.md',
    'CHANGELOG.md',
    'LICENSE'
  ])
  expect(manifest.pi.extensions).toStrictEqual(['extensions/pstack.ts'])
  expect(manifest.pi.skills).toStrictEqual(['skills'])
})
