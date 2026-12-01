import { fixture } from './fixture.ts'
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, onTestFinished, test } from 'vitest'

import { playbookSteps } from '../../src/lib/playbooks.ts'
import { host, readResult } from './host.ts'
import { spawned } from './support.ts'

const packageRoot = fileURLToPath(new URL('../../', import.meta.url))

async function generatorCopy() {
  const dir = await mkdtemp(join(tmpdir(), 'catalog-generate-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await Promise.all(['scripts', 'src/lib'].map((p) => mkdir(join(dir, p), { recursive: true })))
  await Promise.all(
    ['scripts/generate.py', 'src/lib/playbook-steps.json', 'biome.json'].map((p) =>
      copyFile(join(packageRoot, p), join(dir, p))
    )
  )
  const playbooks = 'src/skills/poteto-mode/playbooks'
  await cp(join(packageRoot, playbooks), join(dir, playbooks), { recursive: true })
  await symlink(join(packageRoot, 'node_modules'), join(dir, 'node_modules'), 'junction')
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const run = (...args: string[]) => spawned(python, ['scripts/generate.py', ...args], { cwd: dir, timeout: 35_000 })
  const success = async (...args: string[]) => {
    const r = await run(...args)
    if (r.status !== 0) throw new Error(r.stderr + r.stdout)
  }
  return { dir, run, success }
}

test('persisted autopilot-stack plan retains stack rebases and stops before merge', async () => {
  const h = host({ confirm: true })
  await h.call('pstack_plan', { action: 'start', route: 'autopilot-full', goal: 'ship' })
  await h.call('pstack_plan', { action: 'start', route: 'autopilot-stack', goal: 'verify' })
  await h.emit('session_tree')
  const shown = fixture('Summary', readResult(await h.call('pstack_plan', { action: 'show' })))
  const tasks = shown.plan?.tasks.map((task) => task.text)
  expect(tasks).toStrictEqual(playbookSteps('autopilot-stack'))
  const [, owner, layout, , handoff] = tasks ?? []
  expect(owner).toContain("each PR rebases onto its parent PR's branch")
  expect(owner).not.toContain('merges once steps 4 and 5 clear it')
  expect(layout).toContain('Stack a PR only when it builds on another PR')
  expect(handoff).toContain("nobody pushes without the operator's go")
})

const slow = { timeout: 30_000 }

test('generated checks are read-only, detect drift, and never write the ported files', slow, async () => {
  const { dir, run, success } = await generatorCopy()
  await success('--check')
  const steps = join(dir, 'src/lib/playbook-steps.json')
  const original = await readFile(steps, 'utf8')

  const playbook = join(dir, 'src/skills/poteto-mode/playbooks/investigation.md')
  const text = await readFile(playbook, 'utf8')
  const edited = text.replace('1. Trace the code', '1. **Read the code first.** Trace the code')
  await writeFile(playbook, edited)
  const check = await run('--check')
  expect(check.status).not.toBe(0)
  expect(check.stdout + check.stderr).toMatch(/src\/lib\/playbook-steps\.json/)
  expect(await readFile(steps, 'utf8')).toBe(original)
  await success()
  const { investigation = [] } = fixture('Record<string, string[]>', JSON.parse(await readFile(steps, 'utf8')))
  expect(investigation[0]).toContain('**Read the code first.**')
  expect(investigation[0]).toBe(edited.match(/^1\. (.+)$/m)?.[1])
  expect(await readFile(playbook, 'utf8')).toBe(edited)
})
