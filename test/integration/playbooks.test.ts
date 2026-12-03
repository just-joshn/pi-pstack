import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { hasPlaybook, playbookRoutes, playbookSteps, readPlaybook } from '../../src/lib/playbooks.ts'
import { packageRoot } from '../../src/lib/resources.ts'
import { startPlan } from '../../src/lib/state.ts'

const skillsDir = join(packageRoot, 'skills')
const playbooksDir = join(skillsDir, 'poteto-mode/playbooks')
const SKILL_COUNT = 77
const PRINCIPLE_COUNT = 24
const ROUTE_COUNT = 22
const MAX_SKILL_NAME = 64
const MAX_DESCRIPTION = 1024
const AUTOPILOT_FULL_STEPS = 7

test('the pinned native skill and principle corpus is discoverable without command aliases', async () => {
  const skills = (await readdir(skillsDir, { withFileTypes: true })).filter((entry) => entry.isDirectory())
  expect(skills).toHaveLength(SKILL_COUNT)
  expect(skills.filter(({ name }) => name.startsWith('principle-'))).toHaveLength(PRINCIPLE_COUNT)
  await Promise.all(
    skills.map(async ({ name }) => {
      const text = await readFile(join(skillsDir, name, 'SKILL.md'), 'utf8')
      const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? ''
      expect(/^name: ([a-z0-9-]+)$/m.exec(front)?.[1]).toBe(name)
      const description = /^description: (.+)$/m.exec(front)?.[1] ?? ''
      const described: unknown = description.startsWith('"') ? JSON.parse(description) : description
      expect(name.length).toBeLessThanOrEqual(MAX_SKILL_NAME)
      expect(typeof described === 'string' && described.length > 0 && described.length <= MAX_DESCRIPTION).toBeTruthy()
      expect(text).not.toContain('~/.cursor')
    })
  )
})

test('exactly the authored 22 playbooks can initialize native todos', async () => {
  const files = (await readdir(playbooksDir)).filter((name) => name.endsWith('.md')).toSorted()
  expect(files).toHaveLength(ROUTE_COUNT)
  expect(playbookRoutes.map((name) => `${name}.md`).toSorted()).toEqual(files)
  for (const name of playbookRoutes) {
    assert(hasPlaybook(name))
    const { instructions } = await readPlaybook(name)
    expect(instructions).toBe(await readFile(join(playbooksDir, `${name}.md`), 'utf8'))
    expect(startPlan(name, 'goal').tasks.map(({ text }) => text)).toEqual(playbookSteps(name))
  }
  expect(hasPlaybook('constructor')).toBe(false)
  expect(() => startPlan('../SKILL', 'goal')).toThrow()
  await expect(readPlaybook('../SKILL')).rejects.toThrow(/Unknown playbook/)
  await expect(readPlaybook('constructor')).rejects.toThrow(/Unknown playbook/)
})

test('todo items preserve authored steps and their continuation lines', async () => {
  const { instructions: feature } = await readPlaybook('feature')
  const source = feature.match(/^3\. ([\s\S]*?)\n4\. /m)?.[1]
  expect(source).toContain('**Smallest safe decomposition.**')
  expect(playbookSteps('feature')?.[2]).toBe(source)
  const { instructions: babysit } = await readPlaybook('babysit')
  const first = babysit.match(/^- (.+)$/m)?.[1]
  expect(first).toContain('Declare the mode')
  expect(playbookSteps('babysit')?.[0]).toBe(first)
})

test('Autopilot-stack keeps the authored handoff and excludes the owner merge instruction', async () => {
  const { instructions } = await readPlaybook('autopilot-stack')
  const full = playbookSteps('autopilot-full') ?? []
  const [gates, owner, layout, verify, handoff, root, stop] = playbookSteps('autopilot-stack') ?? []
  expect(full).toHaveLength(AUTOPILOT_FULL_STEPS)
  expect([gates, verify, root, stop]).toEqual([full[0], full[3], full[5], full[6]])
  expect(handoff).toBe(instructions.match(/^1\. (.+)$/m)?.[1])
  expect(handoff).toContain('nobody pushes without the operator')
  expect(layout).toContain('Stack a PR only when it builds on another PR')
  expect(owner).toContain("each PR rebases onto its parent PR's branch")
  expect(owner).not.toContain('merges once steps 4 and 5 clear it')
  expect(owner).not.toContain('rebase onto current trunk and report')
})
