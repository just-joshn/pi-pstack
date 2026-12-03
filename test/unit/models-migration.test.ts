import { expect, test } from 'vitest'

import { roles } from '../../src/lib/models.ts'
import { migrateConfig } from '../../src/lib/models-migration.ts'

const chosenRoles = (overrides: Record<string, unknown> = {}) => ({
  ...Object.fromEntries(
    roles.map((r) => [r, r === 'arena cross-judge pool' ? ['google/gemini'] : ['anthropic/claude']])
  ),
  ...overrides
})
const available = ['a/claude-opus-5-5', 'a/claude-fable-5-2', 'g/gemini-4-neon', 'x/grok-4']
const fillers = chosenRoles()

test('a canonical file with a custom choice is kept as it is, with no migration notes', () => {
  const stored = { defaults: 3, budget: 'medium', roles: chosenRoles({ hillclimb: ['inherit-parent'] }) }
  const loaded = migrateConfig(stored, ['anthropic/claude', 'google/gemini'], 'canonical')
  expect(loaded.notes).toStrictEqual([])
  expect(loaded.unresolved).toStrictEqual([])
  expect(loaded.config).toStrictEqual(stored)
})

test("the legacy file applies upstream's old Gemini rule to panel seats only, and a canonical file keeps them", () => {
  const stored = {
    defaults: 3,
    budget: 'large',
    roles: {
      ...fillers,
      'arena runners': ['a/claude-opus-5-5', 'g/gemini-4-pro'],
      'interrogate reviewers': ['g/gemini-4-neon-high', 'g/gemini-4-neon'],
      'swarm workers': ['g/gemini-4-pro']
    }
  }
  const gemini = migrateConfig(stored, available, 'legacy')
  expect(gemini.config.roles['arena runners']).toStrictEqual(['a/claude-opus-5-5', 'g/gemini-4-neon'])
  expect(gemini.config.roles['interrogate reviewers']).toStrictEqual(['g/gemini-4-neon', 'g/gemini-4-neon'])
  expect(gemini.config.roles['swarm workers']).toStrictEqual(['g/gemini-4-pro'])
  const canonical = migrateConfig(stored, available, 'canonical')
  expect(canonical.config).toStrictEqual(stored)
  expect(canonical.notes).toStrictEqual([])
})

test("an older version applies upstream's judge-pool and Grok default rules", () => {
  const pool = migrateConfig(
    {
      defaults: 2,
      budget: 'large',
      roles: { ...fillers, 'arena cross-judge pool': ['g/gemini-4-neon', 'a/claude-fable-5-2', 'a/claude-opus-5-5'] }
    },
    available,
    'canonical'
  )
  expect(pool.config.roles['arena cross-judge pool']).toStrictEqual(['a/claude-opus-5-5', 'g/gemini-4-neon'])

  const grok = migrateConfig(
    {
      budget: 'large',
      roles: {
        ...fillers,
        'bug-fix': ['x/grok-4'],
        'arena runners': ['a/claude-opus-5-5', 'x/grok-4'],
        'interrogate reviewers': ['g/gemini-4-neon', 'x/grok-4', 'a/claude-fable-5-2']
      }
    },
    available,
    'canonical'
  )
  expect(grok.config.roles['bug-fix']).toStrictEqual(['a/claude-opus-5-5'])
  expect(grok.config.roles['arena runners']).toStrictEqual([
    'a/claude-fable-5-2',
    'a/claude-opus-5-5',
    'g/gemini-4-neon'
  ])
  expect(grok.config.roles['interrogate reviewers']).toStrictEqual([
    'g/gemini-4-neon',
    'a/claude-opus-5-5',
    'a/claude-fable-5-2'
  ])
  const kept = migrateConfig(
    { defaults: 2, budget: 'large', roles: chosenRoles({ 'bug-fix': ['x/grok-4'] }) },
    available,
    'canonical'
  )
  expect(kept.config.roles['bug-fix']).toStrictEqual(['x/grok-4'])
})
