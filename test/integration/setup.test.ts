import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent'
import { expect, it } from 'vitest'
import { type FixtureRequest, fixture, type TestFixture } from '../helpers/model-fixture.mts'
import { createFixtureSession } from '../helpers/session.ts'

const judge = 'arena cross-judge pool'
const inherit = ['inherit-parent']
const everyRole = (judgePool: string[]) => ({
  'feature, refactoring': inherit,
  'bug-fix': inherit,
  'perf-issue': inherit,
  hillclimb: inherit,
  'judgment and prose': inherit,
  'arena runners': inherit,
  [judge]: judgePool,
  'swarm workers': inherit,
  'interrogate reviewers': inherit
})

function showModels(request: FixtureRequest) {
  const last = request.messages.at(-1)
  if (last?.role === 'tool') return { text: JSON.stringify(last.content) }
  return { calls: [{ name: 'pstack_models', args: {} }] }
}

async function writeAgentFile(fx: TestFixture, file: string, content: string) {
  const path = join(fx.agent, file)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
  return path
}

async function setupSession(fx: TestFixture, editor: ExtensionUIContext['editor']) {
  const { session, ui } = await createFixtureSession(fx, 'rpc')
  const notices: string[] = []
  await session.bindExtensions({
    mode: 'rpc',
    uiContext: {
      ...ui,
      notify: (message) => notices.push(message),
      select: async (_title, options) => options[0],
      editor,
      confirm: async (title) => title === 'Save pstack models?'
    }
  })
  return { session, notices }
}

it.each([
  [
    'an empty cross-judge pool',
    'pstack/models.json',
    JSON.stringify({ defaults: 3, budget: 'large', roles: everyRole([]) }),
    ['Budget: large', 'bug-fix: inherit-parent', `${judge}: none`]
  ],
  [
    'string seats and an unlimited budget',
    'pstack-models.json',
    JSON.stringify({ budget: 'unlimited', roles: { 'bug-fix': 'fixture/fixture-model' } }),
    ['Budget: large', 'bug-fix: fixture/fixture-model']
  ],
  [
    'an unlimited Markdown budget',
    'rules/pstack-models.md',
    '# defaults: 3\n# budget: unlimited\nbug-fix: fixture/fixture-model xhigh\n',
    ['Budget: large', 'bug-fix: fixture/fixture-model xhigh']
  ]
])('reads legacy settings with %s and leaves the file unchanged', async (_label, file, content, expected) => {
  const fx = await fixture(showModels)
  const path = await writeAgentFile(fx, file, content)
  const { session } = await createFixtureSession(fx)
  try {
    await session.prompt('Show models.')
    for (const line of expected) expect(session.getLastAssistantText()).toContain(line)
    expect(await readFile(path, 'utf8')).toBe(content)
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('names an unreadable settings file and lets setup replace it from defaults', async () => {
  const fx = await fixture(showModels)
  const content = '# defaults: 3\n# budget: large (xhigh)\nbug-fix: claude-opus-5-5 high\n'
  const legacy = await writeAgentFile(fx, 'rules/pstack-models.md', content)
  const drafts: string[] = []
  const { session, notices } = await setupSession(fx, async (_title, prefill) => {
    drafts.push(prefill ?? '')
    return prefill
  })
  try {
    await session.prompt('Show models.')
    expect(session.getLastAssistantText()).toContain(legacy)
    await session.prompt('/setup-pstack')
    expect(notices.some((notice) => notice.includes(legacy))).toBe(true)
    expect(JSON.parse(drafts[0] ?? '').roles['bug-fix']).toEqual(['fixture/claude-opus-5-5:off'])
    await session.prompt('Show models.')
    expect(session.getLastAssistantText()).toContain('bug-fix: fixture/claude-opus-5-5:off')
    expect(await readFile(legacy, 'utf8')).toBe(content)
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('reopens the editor with the submitted text after one invalid value', async () => {
  const fx = await fixture(() => ({ text: 'No model request expected' }))
  const drafts: string[] = []
  let submitted = ''
  const { session, notices } = await setupSession(fx, async (_title, prefill) => {
    drafts.push(prefill ?? '')
    if (drafts.length > 1) return undefined
    const draft = JSON.parse(prefill ?? '')
    draft.roles['bug-fix'] = ['fixture/fixture-model']
    draft.roles.hillclimb = ['fixture/claude-opus-5-5:hihg']
    submitted = JSON.stringify(draft, null, 2)
    return submitted
  })
  try {
    await session.prompt('/setup-pstack')
    expect(notices.at(-1)).toMatch(/hillclimb/)
    expect(drafts[1]).toBe(submitted)
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('drafts no judge it cannot run, discloses the empty pool, and rejects alias judges', async () => {
  const fx = await fixture(() => ({ text: 'No model request expected' }))
  const modelsPath = join(fx.agent, 'models.json')
  const catalog = JSON.parse(await readFile(modelsPath, 'utf8'))
  catalog.providers.fixture.models = [catalog.providers.fixture.models[0]]
  catalog.providers['fixture-alt'] = undefined
  await writeFile(modelsPath, JSON.stringify(catalog))
  const drafts: string[] = []
  const { session, notices } = await setupSession(fx, async (_title, prefill) => {
    drafts.push(prefill ?? '')
    if (drafts.length > 1) return undefined
    const draft = JSON.parse(prefill ?? '')
    draft.roles[judge] = ['inherit-parent']
    return JSON.stringify(draft)
  })
  try {
    await session.prompt('/setup-pstack')
    expect(JSON.parse(drafts[0] ?? '').roles[judge]).toEqual([])
    expect(notices.some((notice) => notice.includes(judge) && /no detected model/i.test(notice))).toBe(true)
    expect(notices.at(-1)).toMatch(/arena cross-judge pool: inherit-parent never judges/)
  } finally {
    session.dispose()
    await fx.close()
  }
})
