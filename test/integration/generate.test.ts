import { fixture } from './fixture.ts'
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, onTestFinished, test } from 'vitest'

import { host, readResult } from './host.ts'
import { spawned } from './support.ts'

const packageRoot = fileURLToPath(new URL('../../', import.meta.url))

async function generatorCopy() {
  const dir = await mkdtemp(join(tmpdir(), 'catalog-generate-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await Promise.all(['scripts', 'src/lib', 'src/reference'].map((p) => mkdir(join(dir, p), { recursive: true })))
  await Promise.all(
    [
      'scripts/generate.py',
      'scripts/catalog-source.json',
      'src/reference/source-map.json',
      'src/lib/catalog-data.json',
      'src/reference/parity.json',
      'src/reference/PARITY.md',
      'biome.json'
    ].map((p) => copyFile(join(packageRoot, p), join(dir, p)))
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
  const full = h.state().plan?.tasks.map((task) => task.text) ?? []
  await h.call('pstack_plan', { action: 'start', route: 'autopilot-stack', goal: 'verify' })
  h.emit('session_tree')
  const shown = fixture('Summary', readResult(await h.call('pstack_plan', { action: 'show' })))
  const tasks = shown.plan?.tasks.map((task) => task.text)
  expect(tasks).toStrictEqual([
    full[0],
    `${full[1]} Rebase each PR onto its parent PR's branch and the stack root onto trunk. Restack PRs above a new lower head; unchanged patch IDs keep their verdict.`,
    "Run owners in parallel off trunk. Stack a PR only when it builds on another PR, using the parent PR's branch as its base.",
    full[3],
    "Stop when each PR is verified and green at its current head, then hand the PRs to the operator. After handoff, nobody pushes without the operator's go.",
    full[5],
    full[6]
  ])
})

const slow = { timeout: 30_000 }

test('generated checks are read-only, detect drift, and never write the ported files', slow, async () => {
  const { dir, run, success } = await generatorCopy()
  await success('--check')
  const catalogFile = join(dir, 'src/lib/catalog-data.json')
  const catalog = async () =>
    fixture(
      '{ steps: Record<string, string[]>; implementations: Record<string, string[]> }',
      JSON.parse(await readFile(catalogFile, 'utf8'))
    )
  const original = await readFile(catalogFile, 'utf8')

  const input = join(dir, 'scripts/catalog-source.json')
  const source = fixture('{ implementations: Record<string, string[]> }', JSON.parse(await readFile(input, 'utf8')))
  source.implementations['kit-ci-watcher'] = ['extension', 'agents/ci-watcher.md (changed)']
  await writeFile(input, JSON.stringify(source))
  expect((await run('--check')).status).not.toBe(0)
  expect(await readFile(catalogFile, 'utf8')).toBe(original)
  await success()
  expect((await catalog()).implementations['kit-ci-watcher']).toStrictEqual([
    'extension',
    'agents/ci-watcher.md (changed)'
  ])

  const playbook = join(dir, 'src/skills/poteto-mode/playbooks/investigation.md')
  const text = await readFile(playbook, 'utf8')
  await writeFile(playbook, text.replace('1. Trace the code', '1. **Read the code first.** Trace the code'))
  const check = await run('--check')
  expect(check.status).not.toBe(0)
  expect(check.stdout + check.stderr).toMatch(/src\/lib\/catalog-data\.json/)
  await success()
  const { investigation = [] } = (await catalog()).steps
  expect(investigation[0]).toBe('Read the code first.')
  expect(await readFile(playbook, 'utf8')).toMatch(/Read the code first/)
})
