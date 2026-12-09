import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createExtensionHarness, extractFirstText } from '../helpers/mock-pi.ts'

const LOOP_TICK_MS = 5_000
const LOOP_DOUBLE_TICK_MS = 10_000
const OVER_MAX_TODOS = 101

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('extension registration', () => {
  it('registers all tools and commands cleanly', () => {
    const h = createExtensionHarness(process.cwd())
    expect([...h.tools.keys()].sort()).toEqual([
      'pstack_ask',
      'pstack_models',
      'pstack_task',
      'pstack_task_status',
      'pstack_todo'
    ])
    expect([...h.commands.keys()].sort()).toEqual(['loop', 'poteto-mode', 'pstack-todos'])
  })
})

describe('pstack_todo lifecycle', () => {
  it('persists, updates, validates, and restores todos across branches', async () => {
    const h = createExtensionHarness(process.cwd())
    const ctx = h.makeCtx(true)
    const todo = h.tools.get('pstack_todo')

    const setRes = await todo?.execute(
      'c1',
      { action: 'set', todos: [{ id: '1', content: 'Build', status: 'pending' }] },
      undefined,
      undefined,
      ctx
    )
    expect(extractFirstText(setRes)).toBe('[ ] 1: Build')

    await todo?.execute(
      'c2',
      { action: 'update', id: '1', status: 'completed', content: 'Done' },
      undefined,
      undefined,
      ctx
    )
    expect(h.statuses.get('pstack-pi-adaptor:todos')).toBe('todos 1/1')

    await h.commands.get('pstack-todos')?.handler('', h.makeCmdCtx(true))
    expect(h.notifications.at(-1)).toBe('[x] 1: Done')

    h.entries.push({ type: 'other' })
    await h.emit('session_start', {}, ctx)
    await h.emit('session_tree', {}, ctx)
    expect(extractFirstText(await todo?.execute('c3', { action: 'list' }, undefined, undefined, ctx))).toBe(
      '[x] 1: Done'
    )

    await expect(todo?.execute('c4', { action: 'update' }, undefined, undefined, ctx)).rejects.toThrow(/id is required/)
    await expect(todo?.execute('c5', { action: 'update', id: 'missing' }, undefined, undefined, ctx)).rejects.toThrow(
      /not found/
    )
    const tooMany = Array.from({ length: OVER_MAX_TODOS }, (_, i) => ({
      id: String(i),
      content: 'x',
      status: 'pending' as const
    }))
    await expect(todo?.execute('c6', { action: 'set', todos: tooMany }, undefined, undefined, ctx)).rejects.toThrow(
      /maximum/
    )

    await todo?.execute('c7', { action: 'clear' }, undefined, undefined, ctx)
    expect(h.statuses.get('pstack-pi-adaptor:todos')).toBeUndefined()
  })
})

describe('pstack_ask and pstack_models', () => {
  it('handles single, multi, toggle-off, custom, cancel, and non-interactive modes', async () => {
    const h = createExtensionHarness(process.cwd())
    const ask = h.tools.get('pstack_ask')

    await expect(ask?.execute('a0', { questions: [] }, undefined, undefined, h.makeCtx(true))).rejects.toThrow(
      /between 1/
    )

    const headless = await ask?.execute(
      'a1',
      { questions: [{ id: 'q1', prompt: 'Pick', options: [{ id: 'a', label: 'A' }] }] },
      undefined,
      undefined,
      h.makeCtx(false)
    )
    expect(extractFirstText(headless)).toContain('No interactive UI')

    h.selectQueue.push(
      'A',
      undefined,
      'Other (type custom answer)',
      '[ ] Opt 1',
      '[x] Opt 1',
      '[ ] Opt 1',
      'Other (type custom answer)',
      'Done selecting'
    )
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
      h.makeCtx(true)
    )
    expect(extractFirstText(res)).toBe('q1: a\nq2: (none)\nq3: Custom 1\nq4: o1, Extra')
  })

  it('lists available models and handles empty registries', async () => {
    const h = createExtensionHarness(process.cwd())
    const models = h.tools.get('pstack_models')
    expect(extractFirstText(await models?.execute('m1', {}, undefined, undefined, h.makeCtx(true)))).toContain(
      'anthropic/claude-opus-4-6'
    )
    expect(extractFirstText(await models?.execute('m2', {}, undefined, undefined, h.makeCtx(true, [])))).toBe(
      'No authenticated Pi models detected.'
    )
  })
})

describe('poteto-mode and rules hook', () => {
  it('injects pstack-models.md and restores /poteto-mode across branches', async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), 'pstack-pi-adaptor-rules-'))
    try {
      await mkdir(join(tmpDir, 'rules'), { recursive: true })
      await writeFile(join(tmpDir, 'rules', 'pstack-models.md'), 'bug-fix: anthropic/claude-opus-4-6 high\n')
      vi.stubEnv('PI_CODING_AGENT_DIR', tmpDir)

      const h = createExtensionHarness(process.cwd())
      const modeCmd = h.commands.get('poteto-mode')
      await modeCmd?.handler('status', h.makeCmdCtx(true))
      expect(h.notifications.at(-1)).toBe('poteto-mode is OFF.')

      await modeCmd?.handler('--on', h.makeCmdCtx(true))
      await h.emit('session_tree', {}, h.makeCtx(false))
      await modeCmd?.handler('status', h.makeCmdCtx(true))
      expect(h.notifications.at(-1)).toBe('poteto-mode is ON.')

      const results = await h.emit('before_agent_start', { systemPrompt: 'BASE' }, h.makeCtx(true))
      const first = results[0]
      expect(
        typeof first === 'object' && first !== null && 'systemPrompt' in first ? first.systemPrompt : ''
      ).toContain('bug-fix: anthropic/claude-opus-4-6 high')

      await modeCmd?.handler('fix bug', h.makeCmdCtx(true))
      expect(h.sentMessages.at(-1)).toContain('Task: fix bug')

      await modeCmd?.handler('--off', h.makeCmdCtx(true))
      expect(h.statuses.get('pstack-pi-adaptor:mode')).toBeUndefined()
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('/loop command lifecycle', () => {
  it('runs /loop ticks, status, stop, and shutdown cleanup', async () => {
    vi.useFakeTimers()
    const h = createExtensionHarness(process.cwd())
    const loopCmd = h.commands.get('loop')

    await loopCmd?.handler('status', h.makeCmdCtx(true))
    expect(h.notifications.at(-1)).toBe('No active loop.')

    await loopCmd?.handler('5 2 check status', h.makeCmdCtx(true))
    await loopCmd?.handler('status', h.makeCmdCtx(true))
    expect(h.notifications.at(-1)).toBe('Loop active (2 runs remaining).')

    vi.advanceTimersByTime(LOOP_TICK_MS)
    expect(h.sentMessages).toEqual(['check status'])
    vi.advanceTimersByTime(LOOP_DOUBLE_TICK_MS)
    expect(h.sentMessages).toEqual(['check status', 'check status'])

    await loopCmd?.handler('5 5 keep going', h.makeCmdCtx(true))
    await loopCmd?.handler('stop', h.makeCmdCtx(true))
    expect(h.notifications.at(-1)).toBe('Loop stopped.')

    await loopCmd?.handler('5 5 keep going', h.makeCmdCtx(true))
    await h.emit('session_shutdown', {}, h.makeCtx(true))
    expect(h.statuses.get('pstack-pi-adaptor:loop')).toBeUndefined()
  })
})
