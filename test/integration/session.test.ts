import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { fixture } from '../helpers/model-fixture.mts'
import { createFixtureSession } from '../helpers/session.ts'

it('stores mode and checklist on the active Pi branch and restores after reload', async () => {
  const fx = await fixture(({ messages }) => {
    const last = messages.at(-1)
    if (last?.role === 'user' && JSON.stringify(last.content).includes('Produce the checklist')) {
      return {
        calls: [{ name: 'pstack_plan', args: { items: [{ content: 'Fixture checklist', status: 'pending' }] } }]
      }
    }
    return { text: 'Fixture completed' }
  })
  const { session, sessionManager } = await createFixtureSession(fx)
  try {
    await session.prompt('Start without mode')
    const root = sessionManager.getLeafId()
    if (!root) throw new Error('Pi did not persist the first turn.')
    await session.prompt('/pstack-mode on')
    await session.prompt('Produce the checklist')
    expect(JSON.stringify(fx.requests.at(-1)?.messages)).toContain('Fixture checklist')
    expect(JSON.stringify(fx.requests.at(-1)?.messages)).toContain('The Principles section below grounds')
    await session.reload()
    await session.prompt('Mode after reload')
    expect(JSON.stringify(fx.requests.at(-1)?.messages)).toContain('The Principles section below grounds')
    expect((await session.navigateTree(root, { summarize: false })).cancelled).toBe(false)
    await session.prompt('Mode after tree navigation')
    const request = JSON.stringify(fx.requests.at(-1)?.messages)
    expect(request).not.toContain('The Principles section below grounds')
    expect(request).not.toContain('Fixture checklist')
    await session.prompt('/bro Retell this')
    expect(JSON.stringify(fx.requests.at(-1)?.messages)).toContain('Restate your last message.')
    await session.prompt('/pstack-mode off')
    await session.prompt('/pstack-mode status')
    expect(JSON.stringify(session.messages.at(-1))).toContain('Poteto mode is off.')
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('writes model choices only after approval and offers both verification routes', async () => {
  const fx = await fixture(() => ({ text: 'Fixture completed' }))
  const { session, ui } = await createFixtureSession(fx, 'rpc')
  const prompts: string[] = []
  let approve = false
  let invalid = false
  let draft: string | undefined
  const path = join(fx.agent, 'pstack', 'role-settings.json')
  try {
    await session.bindExtensions({
      mode: 'rpc',
      uiContext: {
        ...ui,
        select: async (_title, options) => options.at(-1),
        editor: async (_title, prefill) => {
          draft ??= prefill
          if (!invalid) return draft
          invalid = false
          return '{ invalid'
        },
        confirm: async (title) => {
          prompts.push(title)
          return title === 'Save pstack models?' && approve
        }
      }
    })
    await session.prompt('/setup-pstack')
    await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' })
    approve = true
    invalid = true
    await session.prompt('/skill:setup-pstack')
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
      budget: 'small',
      defaults: 3,
      roles: { 'swarm workers': ['fixture/claude-opus-5-5:off'] }
    })
    expect(prompts).toEqual(['Save pstack models?', 'Save pstack models?', 'Live verification', 'Formal verification'])
    expect(fx.requests).toHaveLength(0)
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('imports the previous Markdown role table without changing legacy files', async () => {
  const fx = await fixture(() => ({ text: 'No model request expected' }))
  const { session, ui } = await createFixtureSession(fx, 'rpc')
  const path = join(fx.agent, 'pstack', 'role-settings.json')
  const legacyJson = join(fx.agent, 'pstack', 'models.json')
  const legacyRule = join(fx.agent, 'rules', 'pstack-models.md')
  const oldJson = JSON.stringify({ defaults: 3, budget: 'large', roles: { 'bug-fix': ['auto'] } })
  const oldRule =
    '# defaults: 3\r\n# budget: medium (high)\r\nbug-fix: inherit-parent\r\narena runners: auto, fixture/fixture-model off\r\n'
  const budgetTitles: string[] = []
  try {
    await mkdir(join(fx.agent, 'pstack'))
    await mkdir(join(fx.agent, 'rules'))
    await writeFile(legacyJson, oldJson)
    await writeFile(legacyRule, oldRule)
    await session.bindExtensions({
      mode: 'rpc',
      uiContext: {
        ...ui,
        select: async (title, options) => {
          budgetTitles.push(title)
          return options.at(-1)
        },
        editor: async (_title, prefill) => prefill,
        confirm: async (title) => title === 'Save pstack models?'
      }
    })
    await session.prompt('/setup-pstack')
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({
      budget: 'small',
      roles: { 'bug-fix': ['inherit-parent'], 'arena runners': ['auto', 'fixture/fixture-model:off'] }
    })
    await session.prompt('/setup-pstack')
    expect(budgetTitles).toEqual([
      'Pstack reasoning budget (current: medium)',
      'Pstack reasoning budget (current: small)'
    ])
    expect(await readFile(legacyJson, 'utf8')).toBe(oldJson)
    expect(await readFile(legacyRule, 'utf8')).toBe(oldRule)
    expect(fx.requests).toHaveLength(0)
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('delegates to colon-bearing and explicitly chosen Fable models from a legacy rule and setup', async () => {
  const call = (name: string, args: Record<string, unknown>) => ({ calls: [{ name, args }] })
  const fx = await fixture(({ messages }) => {
    const user = JSON.stringify(messages.findLast((message) => message.role === 'user')?.content ?? '')
    const last = messages.at(-1)
    const tool = last?.role === 'tool' ? JSON.stringify(last.content) : undefined
    if (user.includes('WORKER_')) return { text: 'Worker finished.' }
    if (!tool) return call('pstack_delegate', { role: /DELEGATE ([a-z ,-]+)\./.exec(user)?.[1], brief: 'WORKER_TASK' })
    const id = /Started ([a-f0-9-]{36})/.exec(tool)?.[1]
    return id ? call('pstack_workers', { action: 'wait', ids: [id] }) : { text: tool }
  })
  const modelsPath = join(fx.agent, 'models.json')
  const catalog = JSON.parse(await readFile(modelsPath, 'utf8'))
  const base = catalog.providers.fixture
  base.models.push({ ...base.models[0], id: 'claude-fable-5-2', name: 'claude-fable-5-2' })
  catalog.providers.ollama = { ...base, models: [{ ...base.models[0], id: 'qwen3:30b', name: 'qwen3:30b' }] }
  await writeFile(modelsPath, JSON.stringify(catalog))
  await mkdir(join(fx.agent, 'rules'))
  await writeFile(
    join(fx.agent, 'rules', 'pstack-models.md'),
    '# defaults: 3\n# budget: large (xhigh)\nbug-fix: ollama/qwen3:30b off\njudgment and prose: fixture/claude-fable-5-2 off\n'
  )
  const { session, ui } = await createFixtureSession(fx, 'rpc')
  const workerModels = () =>
    fx.requests
      .filter(({ messages }) =>
        JSON.stringify(messages.find((message) => message.role === 'user')?.content).includes('WORKER_TASK')
      )
      .map(({ model }) => model)
  try {
    await session.prompt('DELEGATE bug-fix.')
    await session.prompt('DELEGATE judgment and prose.')
    expect(workerModels()).toEqual(['qwen3:30b', 'claude-fable-5-2'])
    await session.bindExtensions({
      mode: 'rpc',
      uiContext: {
        ...ui,
        select: async (_title, options) => options[0],
        editor: async (_title, prefill) => prefill,
        confirm: async (title) => title === 'Save pstack models?'
      }
    })
    await session.prompt('/setup-pstack')
    expect(JSON.parse(await readFile(join(fx.agent, 'pstack', 'role-settings.json'), 'utf8')).roles).toMatchObject({
      'bug-fix': ['ollama/qwen3:30b:off'],
      'judgment and prose': ['fixture/claude-fable-5-2:off']
    })
    await session.prompt('DELEGATE bug-fix.')
    expect(workerModels().at(-1)).toBe('qwen3:30b')
  } finally {
    session.dispose()
    await fx.close()
  }
})

it.each([false, true])('starts accepted verification work (both offers accepted: %s)', async (both) => {
  const fx = await fixture(() => ({ text: 'Verification prompt received.' }))
  const { session, ui } = await createFixtureSession(fx, 'rpc')
  const settled = Promise.withResolvers<void>()
  const unsubscribe = session.subscribe((event) => {
    if (event.type === 'agent_settled') settled.resolve()
  })
  try {
    await session.bindExtensions({
      mode: 'rpc',
      uiContext: {
        ...ui,
        select: async (_title, options) => options[0],
        editor: async (_title, prefill) => prefill,
        confirm: async (title) => both || title !== 'Formal verification'
      }
    })
    await session.prompt('/setup-pstack')
    await settled.promise
    expect(JSON.stringify(fx.requests.at(-1)?.messages)).toContain('create-verification-skill')
    expect(JSON.stringify(fx.requests.at(-1)?.messages).includes('create-formal-verification-skill')).toBe(both)
    expect(session.getLastAssistantText()).toBe('Verification prompt received.')
  } finally {
    unsubscribe()
    session.dispose()
    await fx.close()
  }
})

it('skips existing verification skills and honors configuration dialog cancellation', async () => {
  const fx = await fixture(() => ({ text: 'No model request expected' }))
  for (const name of ['verify-fixture', 'verify-fixture-formal']) {
    const folder = join(fx.cwd, '.pi', 'skills', name)
    await mkdir(folder, { recursive: true })
    await writeFile(
      join(folder, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Verify the fixture.\n---\nRun the existing fixture.\n`
    )
  }
  const { session, ui } = await createFixtureSession(fx, 'rpc', true)
  const confirmations: string[] = []
  let edit = false
  try {
    await session.bindExtensions({
      mode: 'rpc',
      uiContext: {
        ...ui,
        select: async (_title, choices) => choices[0],
        editor: async (_title, prefill) => (edit ? prefill : undefined),
        confirm: async (title) => {
          confirmations.push(title)
          return true
        }
      }
    })
    await session.prompt('/setup-pstack')
    await expect(access(join(fx.agent, 'pstack', 'role-settings.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    edit = true
    await session.prompt('/setup-pstack')
    expect(confirmations).toEqual(['Save pstack models?'])
    await session.bindExtensions({ mode: 'rpc', uiContext: { ...ui, select: async () => undefined } })
    await session.prompt('/setup-pstack')
    expect(fx.requests).toHaveLength(0)
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('refuses setup and authorization prompts in print mode', async () => {
  const fx = await fixture(({ messages }) => ({
    ...(messages.at(-1)?.role === 'tool'
      ? { text: JSON.stringify(messages.at(-1)?.content) }
      : {
          calls: [{ name: 'pstack_ask', args: { question: 'Can I write?', choices: ['Permit', 'Decline'] } }]
        })
  }))
  const { session } = await createFixtureSession(fx)
  try {
    await session.prompt('/setup-pstack')
    await expect(access(join(fx.agent, 'pstack', 'role-settings.json'))).rejects.toMatchObject({ code: 'ENOENT' })
    await session.prompt('Ask before writing')
    expect(session.getLastAssistantText()).toContain('No dialog is available')
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('observes the operator choice and only includes the active session trail', async () => {
  const request = (name: string, args: Record<string, unknown>) => ({ calls: [{ name, args }] })
  const fx = await fixture(({ messages }) => {
    if (messages.at(-1)?.role === 'tool') return { text: JSON.stringify(messages.at(-1)?.content) }
    const last = JSON.stringify(messages.at(-1)?.content)
    if (last.includes('Ask for preference'))
      return request('pstack_ask', { question: 'Which?', choices: ['One', 'Two'] })
    if (last.includes('Invalid choices')) return request('pstack_ask', { question: 'Which?', choices: ['One', 'One'] })
    if (last.includes('Invalid checklist'))
      return request('pstack_plan', {
        items: [
          { content: 'First', status: 'in_progress' },
          { content: 'Second', status: 'in_progress' }
        ]
      })
    if (last.includes('Find the trail')) return request('pstack_session', {})
    if (last.includes('Show role choices')) return request('pstack_models', {})
    return { text: 'Fixture response' }
  })
  const { session, ui } = await createFixtureSession(fx, 'rpc')
  let answer: string | undefined
  try {
    await session.bindExtensions({ mode: 'rpc', uiContext: { ...ui, select: async () => answer } })
    await session.prompt('Ask for preference')
    expect(session.getLastAssistantText()).toMatch(/did not select/)
    answer = 'Two'
    await session.prompt('Ask for preference')
    expect(session.getLastAssistantText()).toMatch(/Two/)
    await session.prompt('Invalid choices')
    expect(session.getLastAssistantText()).toMatch(/distinct and nonempty/)
    await session.prompt('Invalid checklist')
    expect(session.getLastAssistantText()).toMatch(/at most one item/)
    await session.prompt('Find the trail')
    expect(session.getLastAssistantText()).toMatch(/Active branch/)
    expect(session.getLastAssistantText()).toContain('Find the trail')
    await session.prompt('Show role choices')
    expect(session.getLastAssistantText()).toMatch(/arena runners/)
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('runs an explicitly armed heartbeat in the current Pi session and stops at a tool result', async () => {
  const fx = await fixture(({ messages }) => {
    const last = messages.at(-1)
    if (last?.role === 'user' && JSON.stringify(last.content).includes('Exit when checked')) {
      return { calls: [{ name: 'pstack_loop_stop', args: {} }] }
    }
    return { text: 'Checked the heartbeat' }
  })
  const { session, ui } = await createFixtureSession(fx, 'rpc')
  const notices: string[] = []
  try {
    await session.bindExtensions({
      mode: 'rpc',
      uiContext: {
        ...ui,
        notify: (line) => {
          notices.push(line)
        }
      }
    })
    await session.prompt('/pstack-loop status')
    expect(notices.at(-1)).toContain('stopped')
    await session.prompt('/pstack-loop 2s Exit when checked')
    expect(notices.at(-1)).toContain('active')
    await session.prompt('/pstack-loop stop')
    expect(notices.at(-1)).toContain('stopped')
    expect(fx.requests).toHaveLength(0)
    const settled = Promise.withResolvers<void>()
    const unsubscribe = session.subscribe((event) => {
      if (event.type === 'agent_settled') settled.resolve()
    })
    try {
      await session.prompt('/pstack-loop 1s Exit when checked')
      await settled.promise
    } finally {
      unsubscribe()
    }
    expect(session.getLastAssistantText()).toBe('Checked the heartbeat')
    await session.prompt('/pstack-loop status')
    expect(notices.at(-1)).toContain('stopped')
  } finally {
    session.dispose()
    await fx.close()
  }
})

it('reads string-backed messages and reports an in-memory trail', async () => {
  const fx = await fixture(({ messages }) =>
    messages.at(-1)?.role === 'tool'
      ? { text: JSON.stringify(messages.at(-1)?.content) }
      : { calls: [{ name: 'pstack_session', args: { limit: 10 } }] }
  )
  const { session, sessionManager } = await createFixtureSession(fx, 'print', false, false)
  try {
    sessionManager.appendMessage({ role: 'user', content: 'Prior recorded decision', timestamp: Date.now() })
    await session.reload()
    await session.prompt('Read the trail')
    expect(session.getLastAssistantText()).toContain('(in-memory session)')
    expect(session.getLastAssistantText()).toContain('Prior recorded decision')
  } finally {
    session.dispose()
    await fx.close()
  }
})
