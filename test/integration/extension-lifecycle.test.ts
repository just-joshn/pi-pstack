import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createExtensionHarness, extractFirstText } from '../helpers/mock-pi.ts'

const OVER_MAX_TODOS = 101
const FIVE_SECONDS_MS = 5_000
const PROMPTS_AFTER_THREE_RUNS = 3
const PAST_MAX_RUNS_TICKS = 3

function promptEvent(): { systemPromptOptions: { sections: Record<string, string> } } {
  return { systemPromptOptions: { sections: {} } }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('extension registration', () => {
  it('[CC-TOOL-TASK] registers every tool and command once, and withholds delegation from subagents', () => {
    const h = createExtensionHarness(process.cwd())
    expect([...h.tools.keys()].sort()).toEqual([
      'pstack_ask',
      'pstack_models',
      'pstack_task',
      'pstack_task_status',
      'pstack_todo'
    ])
    expect([...h.commands.keys()].sort()).toEqual(['loop', 'poteto-mode', 'pstack-todos'])
    vi.stubEnv('PI_PSTACK_SUBAGENT', '1')
    expect([...createExtensionHarness(process.cwd()).tools.keys()]).not.toContain('pstack_task')
  })
})

describe('pstack_todo lifecycle', () => {
  it('[CC-TOOL-TODO] persists, updates, validates, and restores todos from the active branch', async () => {
    const h = createExtensionHarness(process.cwd())
    const ctx = h.makeCtx()
    const todo = h.tools.get('pstack_todo')
    const run = (params: Record<string, unknown>) => todo?.execute('c', params, undefined, undefined, ctx)
    expect(
      extractFirstText(await run({ action: 'set', todos: [{ id: '1', content: 'Build', status: 'pending' }] }))
    ).toBe('[ ] 1: Build')
    await run({ action: 'update', id: '1', status: 'completed', content: 'Done' })
    expect(h.statuses.get('pstack:todos')).toBe('todos 1/1')
    await h.commands.get('pstack-todos')?.handler('', h.makeCmdCtx())
    expect(h.notifications.at(-1)).toBe('[x] 1: Done')
    await h.emit('session_tree', {}, ctx)
    expect(extractFirstText(await run({ action: 'list' }))).toBe('[x] 1: Done')
    h.entries.length = 1
    await h.emit('session_tree', {}, ctx)
    expect(extractFirstText(await run({ action: 'list' }))).toBe('[ ] 1: Build')
    await expect(run({ action: 'update' })).rejects.toThrow(/id is required/)
    await expect(run({ action: 'update', id: 'missing' })).rejects.toThrow(/not found/)
    const tooMany = Array.from({ length: OVER_MAX_TODOS }, (_, i) => ({
      id: String(i),
      content: 'x',
      status: 'pending'
    }))
    await expect(run({ action: 'set', todos: tooMany })).rejects.toThrow(/maximum/)
    await run({ action: 'clear' })
    expect(h.statuses.get('pstack:todos')).toBeUndefined()
  })
})

describe('pstack_ask', () => {
  it('[CC-TOOL-ASK] handles single, multi, toggle-off, custom, cancel, and no-UI modes', async () => {
    const h = createExtensionHarness(process.cwd())
    const ask = h.tools.get('pstack_ask')
    await expect(ask?.execute('a0', { questions: [] }, undefined, undefined, h.makeCtx())).rejects.toThrow(/between 1/)
    const question = { id: 'q1', prompt: 'Pick', options: [{ id: 'a', label: 'A' }] }
    const headless = await ask?.execute(
      'a1',
      { questions: [question] },
      undefined,
      undefined,
      h.makeCtx({ hasUi: false })
    )
    expect(extractFirstText(headless)).toContain('Ask the user in plain text')
    h.selectQueue.push('A', undefined, 'Other (type custom answer)', '[ ] Opt 1', '[x] Opt 1', '[ ] Opt 1')
    h.selectQueue.push('Other (type custom answer)', 'Done selecting')
    h.inputQueue.push('Custom 1', 'Extra')
    const res = await ask?.execute(
      'a2',
      {
        questions: [
          { id: 'q1', prompt: 'S1', options: [{ id: 'a', label: 'A' }] },
          { id: 'q2', prompt: 'S2', options: [{ id: 'b', label: 'B' }] },
          { id: 'q3', prompt: 'S3', options: [{ id: 'c', label: 'C' }] },
          { id: 'q4', prompt: 'M1', options: [{ id: 'o1', label: 'Opt 1' }], allowMultiple: true }
        ]
      },
      undefined,
      undefined,
      h.makeCtx()
    )
    expect(extractFirstText(res)).toBe('q1: a\nq2: (none)\nq3: Custom 1\nq4: o1, Extra')
  })
})

describe('pstack_models (setup-pstack)', () => {
  it('[CC-SETUP-DETECT][CC-SETUP-WRITE][CC-SETUP-LOAD] lists models, refuses invalid rules, and writes valid ones', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pstack-setup-'))
    try {
      vi.stubEnv('PI_CODING_AGENT_DIR', dir)
      const h = createExtensionHarness(process.cwd())
      const tool = h.tools.get('pstack_models')
      const run = (params: Record<string, unknown>, models?: []) =>
        tool?.execute('m', params, undefined, undefined, h.makeCtx(models ? { models } : {}))
      expect(extractFirstText(await run({ action: 'list' }))).toContain('anthropic/claude-opus-5-5 — thinking: off')
      expect(extractFirstText(await run({ action: 'list' }, []))).toContain('No authenticated Pi models detected')
      await expect(run({ action: 'write' })).rejects.toThrow(/budget is required/)
      const bad = { action: 'write', budget: 'large', roles: [{ role: 'bug-fix', values: ['made/up high'] }] }
      await expect(run(bad)).rejects.toThrow(/Rule not written/)
      const good = {
        action: 'write',
        budget: 'small',
        roles: [{ role: 'bug-fix', values: ['anthropic/claude-opus-5-5 medium'] }]
      }
      expect(extractFirstText(await run(good))).toContain(join(dir, 'rules', 'pstack-models.md'))
      const rule = await readFile(join(dir, 'rules', 'pstack-models.md'), 'utf8')
      expect(rule).toContain('# budget: small (medium)\nbug-fix: anthropic/claude-opus-5-5 medium\n')
      const event = promptEvent()
      await h.emit('before_agent_start', event, h.makeCtx())
      expect(event.systemPromptOptions.sections.pstack).toContain('bug-fix: anthropic/claude-opus-5-5 medium')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('poteto-mode', () => {
  it('[SH-MODE] toggles per branch, restores on session_start, and injects a pstack prompt section', async () => {
    const h = createExtensionHarness(process.cwd())
    const mode = h.commands.get('poteto-mode')
    await mode?.handler('status', h.makeCmdCtx())
    expect(h.notifications.at(-1)).toBe('poteto-mode is OFF.')
    await mode?.handler('--on', h.makeCmdCtx())
    await h.emit('session_start', { reason: 'resume' }, h.makeCtx({ hasUi: false }))
    await mode?.handler('status', h.makeCmdCtx())
    expect(h.notifications.at(-1)).toBe('poteto-mode is ON.')
    const event = promptEvent()
    await h.emit('before_agent_start', event, h.makeCtx())
    expect(event.systemPromptOptions.sections.pstack).toContain('Active Mode: poteto-mode')
    await mode?.handler('fix bug', h.makeCmdCtx())
    expect(h.sentMessages.at(-1)).toContain('Task: fix bug')
    await mode?.handler('--off', h.makeCmdCtx())
    expect(h.statuses.get('pstack:mode')).toBeUndefined()
  })
})

describe('/loop', () => {
  it('[SH-LOOP] heartbeats fire only when idle, stop at maxRuns, and clear on shutdown', async () => {
    vi.useFakeTimers()
    const h = createExtensionHarness(process.cwd())
    const loop = h.commands.get('loop')
    await loop?.handler('status', h.makeCmdCtx())
    expect(h.notifications.at(-1)).toBe('No active loop.')
    await loop?.handler('5s 2 check status', h.makeCmdCtx({ idle: false }))
    vi.advanceTimersByTime(FIVE_SECONDS_MS)
    expect(h.sentMessages).toEqual([])
    await loop?.handler('5s 2 check status', h.makeCmdCtx())
    vi.advanceTimersByTime(FIVE_SECONDS_MS * PAST_MAX_RUNS_TICKS)
    expect(h.sentMessages).toEqual(['check status', 'check status'])
    expect(h.statuses.get('pstack:loop')).toBeUndefined()
    await loop?.handler('5s keep going', h.makeCmdCtx())
    await loop?.handler('stop', h.makeCmdCtx())
    expect(h.notifications.at(-1)).toBe('No active loop.')
    await loop?.handler('5s keep going', h.makeCmdCtx())
    await h.emit('session_shutdown', {}, h.makeCtx())
    vi.advanceTimersByTime(FIVE_SECONDS_MS * 2)
    expect(h.sentMessages).toHaveLength(2)
  })

  it('[SH-LOOP] self-paced loops re-prompt on agent_settled until LOOP DONE or an abort', async () => {
    const h = createExtensionHarness(process.cwd())
    const loop = h.commands.get('loop')
    const reply = (text: string) =>
      h.entries.push({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text }] } })
    await loop?.handler('until done', h.makeCmdCtx())
    expect(h.sentMessages).toHaveLength(1)
    reply('still working')
    await h.emit('agent_settled', { aborted: false }, h.makeCtx())
    expect(h.sentMessages).toHaveLength(2)
    reply('I will end with\nLOOP DONE\nonce the tests pass, but they still fail')
    await h.emit('agent_settled', { aborted: false }, h.makeCtx())
    expect(h.sentMessages).toHaveLength(PROMPTS_AFTER_THREE_RUNS)
    reply('all green\nLOOP DONE')
    await h.emit('agent_settled', { aborted: false }, h.makeCtx())
    expect(h.sentMessages).toHaveLength(PROMPTS_AFTER_THREE_RUNS)
    expect(h.notifications.at(-1)).toBe('Loop finished.')
    await loop?.handler('again', h.makeCmdCtx())
    await h.emit('agent_settled', { aborted: true }, h.makeCtx())
    expect(h.notifications.at(-1)).toBe('Loop stopped: run aborted.')
  })
})
