import { fixture } from './fixture.ts'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { type ExtensionAPI, initTheme } from '@earendil-works/pi-coding-agent'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { expect, test, vi } from 'vitest'

import { packageRoot } from '../../src/lib/resources.ts'
import { registerAuditCards } from '../../src/ui.ts'
import { testContext, testPi } from './pi-fixture.ts'
import { host, resultText, sandbox } from './host.ts'
import { spawned } from './support.ts'

const CARD_WIDTH = 80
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
  const skill = join(packageRoot, 'skills/show-me-your-work')
  const script = await spawned('bash', [join(skill, 'scripts/log.sh'), path, 'check', 'third', 'why', 'proof', 'ok'])
  expect(script.status).toBe(0)
  const [header, ...rows] = (await readFile(path, 'utf8')).trimEnd().split('\n')
  const template = await readFile(join(skill, 'references/decision-log-template.tsv'), 'utf8')
  expect(header).toBe(template.trimEnd())
  expect(rows.map((row) => row.split('\t').slice(1))).toStrictEqual([
    ['plan', 'first', 'why', 'proof', 'ok'],
    ['plan', 'second', 'why', 'proof', 'ok'],
    ['check', 'third', 'why', 'proof', 'ok']
  ])
  expect(h.entries.at(-1)).toMatchObject({
    customType: 'pstack.decision',
    data: { phase: 'plan', decision: 'second', result: 'ok' }
  })
})

test('the decision log escapes tabs and spreadsheet formulas into one TSV row', async () => {
  const h = host()
  const path = resultText(
    await h.call('pstack_log', {
      phase: 'test',
      decision: 'a\tb',
      reason: 'why',
      evidence: '=generated',
      result: 'green'
    })
  )
  expect(await readFile(path, 'utf8')).toContain("test\ta b\twhy\t'=generated\tgreen")
})

test('the native decision card reads saved entries, sanitizes terminal text, and ignores invalid history', async () => {
  initTheme('dark', false)
  const registerEntryRenderer = vi.fn<ExtensionAPI['registerEntryRenderer']>()
  const pi = testPi({ registerEntryRenderer, registerTool: () => undefined, registerCommand: () => undefined })
  registerAuditCards(pi)
  const registration = registerEntryRenderer.mock.calls.find(([name]) => name === 'pstack.decision')
  expect(registration).toBeDefined()
  const h = host()
  const clear = '\u001b[2J'
  await h.call('pstack_log', { ...decision, decision: `safe\nline${clear}` })
  const entry = h.entries.at(-1)
  const renderer = registration?.[1]
  const theme = testContext().ui.theme
  const options = { expanded: false, keyText: () => '', keyHint: () => '' }
  if (!entry || !renderer) throw Error('Missing decision renderer or saved entry')
  const rendered = renderer(entry, options, theme)?.render(CARD_WIDTH).join(' ') ?? ''
  expect(stripTerminalSequences(rendered)).toContain('plan | safe line | ok')
  expect(rendered).not.toContain(clear)
  for (const data of [null, { phase: 1 }, { phase: 'p', decision: 1 }, { phase: 'p', decision: 'd', result: 1 }]) {
    expect(renderer({ ...entry, data }, options, theme)).toBeUndefined()
  }
})

function entryRenderer(name: string) {
  initTheme('dark', false)
  const registerEntryRenderer = vi.fn<ExtensionAPI['registerEntryRenderer']>()
  const pi = testPi({ registerEntryRenderer, registerTool: () => undefined, registerCommand: () => undefined })
  registerAuditCards(pi)
  const renderer = registerEntryRenderer.mock.calls.find(([registered]) => registered === name)?.[1]
  if (!renderer) throw Error(`Missing renderer for ${name}`)
  const theme = testContext().ui.theme
  const options = { expanded: false, keyText: () => '', keyHint: () => '' }
  const base = { type: 'custom' as const, id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z' }
  return (data: unknown) => {
    const component = renderer({ ...base, customType: name, data }, options, theme)
    return component ? component.render(CARD_WIDTH).join(' ') : undefined
  }
}

const TEST_HEAD_LENGTH = 12
const TEST_PR_NUMBER = 42
const TEST_LOOP_SECONDS = 60
const TEST_LOOP_MAX = 5

test('the verdict audit card formats valid entries, strips escapes, and ignores invalid data', () => {
  const render = entryRenderer('pstack.verdict')
  const clear = '\u001b[2J'
  const head = 'a'.repeat(TEST_HEAD_LENGTH)
  const raw = render({ number: TEST_PR_NUMBER, head, verdict: `PASS${clear}` })
  expect(stripTerminalSequences(raw ?? '')).toContain('verdict | #42 aaaaaaaa | PASS')
  expect(raw).not.toContain(clear)
  const watchRaw = render({ source: 'watch-pr', forge: 'github', pr: TEST_PR_NUMBER, verdict: `READY${clear}` })
  expect(stripTerminalSequences(watchRaw ?? '')).toContain('watch-pr | github #42 | READY')
  expect(watchRaw).not.toContain(clear)
  expect(
    stripTerminalSequences(render({ source: 'watch-pr', forge: 'github', verdict: 'COMPLETE 2 PRs' }) ?? '')
  ).toContain('watch-pr | github | COMPLETE 2 PRs')
  for (const data of [
    null,
    { number: '42', head, verdict: 'PASS' },
    { number: TEST_PR_NUMBER, head: 1, verdict: 'PASS' }
  ]) {
    expect(render(data)).toBeUndefined()
  }
})

test('the authorization audit card formats valid entries, strips escapes, and ignores invalid data', () => {
  const render = entryRenderer('pstack.authorization')
  const clear = '\u001b[2J'
  const startRaw = render({ action: 'start-run', route: 'shipping', goal: `land${clear}` })
  expect(stripTerminalSequences(startRaw ?? '')).toContain('authorization | start-run | shipping | land')
  expect(startRaw).not.toContain(clear)
  expect(
    stripTerminalSequences(render({ action: 'ship', base: 'main', targets: [{ number: 7 }, { number: 8 }] }) ?? '')
  ).toContain('authorization | ship | main | #7, #8')
  expect(stripTerminalSequences(render({ action: 'mcp-worker', servers: [{ name: 'local-db' }] }) ?? '')).toContain(
    'authorization | mcp-worker | local-db'
  )
  expect(
    stripTerminalSequences(render({ action: 'resume-run', route: 'feature', goal: 'finish check' }) ?? '')
  ).toContain('authorization | resume-run | feature | finish check')
  expect(
    stripTerminalSequences(
      render({ action: 'remove-worktree', path: '/tmp/wt', head: 'b'.repeat(TEST_HEAD_LENGTH) }) ?? ''
    )
  ).toContain('authorization | remove-worktree | /tmp/wt | bbbbbbbb')
  expect(
    stripTerminalSequences(
      render({ action: 'start-loop', seconds: TEST_LOOP_SECONDS, max: TEST_LOOP_MAX, predicate: 'CI green' }) ?? ''
    )
  ).toContain('authorization | start-loop | 60s x5 | CI green')
  expect(stripTerminalSequences(render({ action: 'custom-gate' }) ?? '')).toContain('authorization | custom-gate')
  for (const data of [null, {}, { action: '   ' }, { action: 1 }]) {
    expect(render(data)).toBeUndefined()
  }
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
  expect(draft.tools).toContain('edit')
  expect(draft.tools).not.toContain('pstack_delegate')
  const template = await readFile(
    join(packageRoot, 'automations/benny/templates/reproduce-automation-prompt.md'),
    'utf8'
  )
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
