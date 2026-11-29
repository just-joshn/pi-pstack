import { fixture } from './fixture.ts'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { srcDir } from '../../src/lib/catalog.ts'
import { host, resultText, sandbox } from './host.ts'

const decision = {
  phase: 'plan',
  decision: 'first',
  reason: 'why',
  evidence: 'proof',
  result: 'ok'
}

test('an automation draft needs a known job kind and writes nothing without one', async () => {
  const h = host()
  await h.cmd('pstack-automation', 'nightly')
  await h.cmd('pstack-automation')
  expect(h.notifications).toStrictEqual(Array(2).fill('Choose benny-triage, benny-repro, or custom.'))
  await expect(() => readdir(h.artifacts)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('a custom automation draft asks for explicit instructions and carries no Benny configuration', async () => {
  const h = host()
  await h.cmd('pstack-automation', ' custom ')
  const path = join(h.artifacts, 'custom.job.json')
  const draft: unknown = JSON.parse(await readFile(path, 'utf8'))
  expect(draft).toStrictEqual({
    version: 1,
    enabled: false,
    kind: 'custom',
    cwd: h.ctx.cwd,
    tools: [],
    instructions: 'Supply explicit task, approved tools, trigger and finish predicate.'
  })
  expect(h.notifications).toStrictEqual([`Disabled draft: ${path}. No job was enabled and no watcher was started.`])
  expect(h.executions.length).toBe(0)
})

test('a second draft of the same kind does not overwrite the first', async () => {
  const h = host()
  await h.cmd('pstack-automation', 'custom')
  const path = join(h.artifacts, 'custom.job.json')
  const first = await readFile(path, 'utf8')
  h.ctx.cwd = join(sandbox, 'elsewhere')
  await expect(() => h.cmd('pstack-automation', 'custom')).rejects.toMatchObject({ code: 'EEXIST' })
  expect(await readFile(path, 'utf8')).toBe(first)
})

test('later decisions are appended under the one header', async () => {
  const h = host()
  const path = resultText(await h.call('pstack_log', decision))
  const again = resultText(await h.call('pstack_log', { ...decision, decision: 'second' }))
  expect(again).toBe(path)
  expect(path).toBe(join(h.artifacts, 'decisions.tsv'))
  const [header, ...rows] = (await readFile(path, 'utf8')).trimEnd().split('\n')
  expect(header).toBe('time\tphase\tdecision\treason\tevidence\tresult')
  expect(rows.map((row) => row.split('\t').slice(1))).toStrictEqual([
    ['plan', 'first', 'why', 'proof', 'ok'],
    ['plan', 'second', 'why', 'proof', 'ok']
  ])
})

test('the decision log escapes tabs into one TSV row', async () => {
  const h = host()
  const path = resultText(
    await h.call('pstack_log', {
      phase: 'test',
      decision: 'a\tb',
      reason: 'why',
      evidence: 'proof',
      result: 'green'
    })
  )
  expect((await readFile(path, 'utf8')).includes('test\ta b\twhy\tproof\tgreen')).toBeTruthy()
})

test("a Benny draft is upstream's prompt template in a disabled job, and runs nothing", async () => {
  const h = host()
  await h.cmd('pstack-automation', 'benny-repro')
  const draft = fixture(
    '{ enabled: boolean; name: string; instructions: string; tools: string[]; config: { sourceChannel: string; defaultBranch: string } }',
    JSON.parse(await readFile(join(h.artifacts, 'benny-repro.job.json'), 'utf8'))
  )
  expect(draft.enabled).toBe(false)
  expect(draft.name).toBe('benny-reproduce')
  expect(draft.config).toStrictEqual({ sourceChannel: '', defaultBranch: '' })
  expect(draft.tools.includes('edit') && draft.tools.includes('pstack_delegate')).toBeTruthy()
  const template = await readFile(join(srcDir, 'automations/benny/templates/reproduce-automation-prompt.md'), 'utf8')
  expect(
    draft.instructions.startsWith('Read and follow `.pi/automations/benny/skills/reproduce-and-fix-issues/SKILL.md`')
  ).toBeTruthy()
  expect(template.includes(draft.instructions)).toBeTruthy()
  expect(draft.instructions.includes('{{SLACK_MESSAGE_TS}}')).toBeTruthy()
  expect(h.executions.length).toBe(0)
  await h.cmd('pstack-automation', 'benny-triage')
  const triage = fixture(
    '{ tools: string[] }',
    JSON.parse(await readFile(join(h.artifacts, 'benny-triage.job.json'), 'utf8'))
  )
  expect(!triage.tools.includes('edit')).toBeTruthy()
})
