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
  // Echo the tool's own text. JSON encoding would double each backslash in a Windows path.
  if (last?.role === 'tool')
    return {
      text: Array.isArray(last.content)
        ? last.content
            .map((part) => (part && typeof part === 'object' && 'text' in part ? String(part.text) : ''))
            .join('')
        : String(last.content ?? '')
    }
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

// setup-pstack step 2: an older rule's default values are replaced before the budget step, and the operator is told.
it('replaces old default values from an earlier rule and names each replacement', async () => {
  const fx = await fixture(showModels)
  const modelsPath = join(fx.agent, 'models.json')
  const catalog = JSON.parse(await readFile(modelsPath, 'utf8'))
  const base = catalog.providers.fixture.models[0]
  catalog.providers.fixture.models.push(
    { ...base, id: 'grok-4', name: 'grok-4' },
    { ...base, id: 'claude-fable-5-2', name: 'claude-fable-5-2' }
  )
  catalog.providers['fixture-alt'].models.push({ ...base, id: 'gemini-4-pro', name: 'gemini-4-pro' })
  await writeFile(modelsPath, JSON.stringify(catalog))
  const rule = [
    '# budget: large',
    'hardest tasks: fixture/claude-opus-5-5 xhigh',
    'bug-fix: fixture/grok-4 high',
    'judgment and prose: fixture/grok-4 high',
    'arena runners: fixture/claude-opus-5-5 high, fixture/grok-4 high',
    'interrogate reviewers: fixture/claude-fable-5-2 high, fixture-alt/gemini-4-pro high, fixture/grok-4 high',
    `${judge}: fixture/claude-fable-5-2 high, fixture/claude-opus-5-5 high, fixture-alt/gemini-4-neon high`
  ].join('\n')
  const path = await writeAgentFile(fx, 'rules/pstack-models.md', `${rule}\n`)
  let draft = ''
  const { session, notices } = await setupSession(fx, async (_title, prefill) => {
    draft ||= prefill ?? ''
    return undefined
  })
  try {
    await session.prompt('/setup-pstack')
    const roles = JSON.parse(draft).roles
    expect(roles['bug-fix']).toEqual(['fixture/claude-opus-5-5:off'])
    expect(roles['judgment and prose']).toEqual(['fixture/claude-opus-5-5:off'])
    expect(roles['arena runners']).toEqual([
      'fixture/claude-fable-5-2:off',
      'fixture/claude-opus-5-5:off',
      'fixture-alt/gemini-4-neon:off'
    ])
    expect(roles['interrogate reviewers']).toEqual([
      'fixture/claude-fable-5-2:off',
      'fixture-alt/gemini-4-neon:off',
      'fixture/claude-opus-5-5:off'
    ])
    expect(roles[judge]).toEqual(['fixture/claude-opus-5-5:off', 'fixture-alt/gemini-4-neon:off'])
    const told = notices.join('\n')
    expect(told).toContain('Dropped retired role lines: hardest tasks.')
    for (const role of ['bug-fix', 'judgment and prose', 'arena runners', 'interrogate reviewers', judge])
      expect(told).toContain(role)
    expect(await readFile(path, 'utf8')).toBe(`${rule}\n`)
  } finally {
    session.dispose()
    await fx.close()
  }
})

// setup-pstack steps 3c and 4 with no detected model: only aliases pass, and a typed model is asked for again.
it('accepts only aliases when no model is available and asks again for a typed model', async () => {
  const fx = await fixture(showModels)
  const modelsPath = join(fx.agent, 'models.json')
  const catalog = JSON.parse(await readFile(modelsPath, 'utf8'))
  for (const provider of Object.values<{ apiKey?: string | undefined }>(catalog.providers)) provider.apiKey = undefined
  await writeFile(modelsPath, JSON.stringify(catalog))
  const drafts: string[] = []
  const { session, notices } = await setupSession(fx, async (_title, prefill) => {
    drafts.push(prefill ?? '')
    const value = JSON.parse(prefill ?? '{}')
    value.roles['bug-fix'] = drafts.length === 1 ? ['fixture/claude-opus-5-5'] : ['auto']
    return JSON.stringify(value)
  })
  try {
    await session.prompt('/setup-pstack')
    expect(JSON.parse(drafts[0] ?? '').roles['bug-fix']).toEqual(['inherit-parent'])
    expect(notices.join('\n')).toContain('Available models: none detected.')
    expect(notices.join('\n')).toContain('bug-fix: fixture/claude-opus-5-5 is unavailable at that effort.')
    const saved = JSON.parse(await readFile(join(fx.agent, 'pstack', 'role-settings.json'), 'utf8'))
    expect(saved.roles['bug-fix']).toEqual(['auto'])
    expect(saved.roles[judge]).toEqual([])
  } finally {
    session.dispose()
    await fx.close()
  }
})
