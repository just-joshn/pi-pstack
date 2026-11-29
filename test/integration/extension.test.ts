import { readFile } from 'node:fs/promises'

import { expect, test } from 'vitest'

import { slashSkills } from '../../src/lib/catalog.ts'
import { host } from './host.ts'
import { fixture } from './fixture.ts'

const SLASH_SKILL_COUNT = 53

test('mock host registers all 53 slash skills and 10 native tools', () => {
  const h = host()
  expect(slashSkills.length).toBe(SLASH_SKILL_COUNT)
  for (const skill of slashSkills) expect(h.commands.has(skill.label.slice(1)), skill.id).toBeTruthy()
  expect(h.tools.size).toBe(10)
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
