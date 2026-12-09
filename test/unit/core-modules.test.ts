import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadBundledAgent, parseAgentMarkdown } from '../../src/agents.ts'
import { parseLoopArgs } from '../../src/loop.ts'
import { type AvailablePiModel, isThinkingOption, resolvePiModel } from '../../src/models.ts'
import {
  getAdapterDocPath,
  getModelsRulePath,
  getPackageRoot,
  getPotetoSkillPath,
  resolveSafeAttachmentPath
} from '../../src/paths.ts'
import { buildSystemPromptAppendix, readModelsRuleFile } from '../../src/rules.ts'
import { boundTail, buildChildArgs, extractAssistantTextFromEvent } from '../../src/task-runner.ts'
import { formatTodoList } from '../../src/todo.ts'
import { validateGitRef } from '../../src/worktree.ts'

const SAMPLE_MODELS: readonly AvailablePiModel[] = [
  { provider: 'anthropic', id: 'claude-opus-4-6', reasoning: true },
  { provider: 'anthropic', id: 'claude-sonnet-4-5', reasoning: true },
  { provider: 'anthropic', id: 'claude-haiku-4-5', reasoning: false },
  { provider: 'google', id: 'gemini-3-pro', reasoning: true }
]

const SAMPLE_INTERVAL = 60
const SAMPLE_MAX_RUNS = 5
const DEFAULT_LOOP_RUNS = 20
const SAMPLE_TIMEOUT_MS = 10_000
const OVERSIZED_RULE_LEN = 20_000
const MAX_RULE_LEN = 16_384

describe('paths', () => {
  it('resolves package and agent paths safely', () => {
    expect(getPackageRoot().length).toBeGreaterThan(0)
    expect(getAdapterDocPath()).toMatch(/docs[\\/]harness[\\/]pi\.md$/)
    expect(getPotetoSkillPath()).toMatch(/skills[\\/]poteto-mode[\\/]SKILL\.md$/)
    expect(getModelsRulePath()).toMatch(/rules[\\/]pstack-models\.md$/)
  })

  it('rejects attachment traversal and null bytes', () => {
    const cwd = '/tmp/workspace'
    expect(resolveSafeAttachmentPath(cwd, 'src/a.ts')).toBe(resolve(cwd, 'src/a.ts'))
    expect(() => resolveSafeAttachmentPath(cwd, '../secret.txt')).toThrow(/escapes workspace/)
    expect(() => resolveSafeAttachmentPath(cwd, 'bad\0path')).toThrow(/Invalid attachment path/)
  })
})

describe('agents', () => {
  it('strips Cursor model frontmatter from poteto-agent and keeps body', async () => {
    const poteto = await loadBundledAgent('poteto-agent')
    expect(poteto?.name).toBe('poteto-agent')
    expect(poteto?.strippedModelSlug).toMatch(/^claude-/)
    expect(poteto?.body).toContain('Poteto subagent')
    expect(await loadBundledAgent('general')).toBeUndefined()
  })

  it('loads comment-sicko and handles minimal or missing frontmatter', async () => {
    const sicko = await loadBundledAgent('comment-sicko')
    expect(sicko?.name).toBe('comment-sicko')
    expect(sicko?.strippedModelSlug).toBeUndefined()
    expect(parseAgentMarkdown('Plain body', 'custom')).toEqual({
      name: 'custom',
      description: '',
      body: 'Plain body'
    })
    expect(parseAgentMarkdown('---\nfoo: bar\n---\nBody text', 'fallback')).toEqual({
      name: 'fallback',
      description: '',
      body: 'Body text'
    })
  })
})

describe('models', () => {
  it('maps Cursor slugs, role values, and inherit aliases accurately', () => {
    expect(isThinkingOption('xhigh')).toBe(true)
    expect(isThinkingOption('turbo')).toBe(false)
    expect(resolvePiModel('inherit-parent', undefined, SAMPLE_MODELS)).toEqual({})
    expect(resolvePiModel('auto', 'high', SAMPLE_MODELS)).toEqual({ thinking: 'high' })
    expect(resolvePiModel('claude-opus-5-5-xhigh-fast', undefined, SAMPLE_MODELS)).toEqual({
      model: 'anthropic/claude-opus-4-6',
      thinking: 'xhigh'
    })
    expect(resolvePiModel('claude-sonnet-4-5-medium', undefined, SAMPLE_MODELS)).toEqual({
      model: 'anthropic/claude-sonnet-4-5',
      thinking: 'medium'
    })
    expect(resolvePiModel('claude-haiku-4-5-low', undefined, SAMPLE_MODELS)).toEqual({
      model: 'anthropic/claude-haiku-4-5'
    })
    expect(resolvePiModel('gemini-4-neon-xhigh', undefined, SAMPLE_MODELS)).toEqual({
      model: 'google/gemini-3-pro',
      thinking: 'xhigh'
    })
    expect(resolvePiModel('anthropic/claude-opus-4-6 high', undefined, SAMPLE_MODELS)).toEqual({
      model: 'anthropic/claude-opus-4-6',
      thinking: 'high'
    })
    const fable = resolvePiModel('claude-fable-5-2-high', undefined, SAMPLE_MODELS)
    expect(fable.model).toBeUndefined()
    expect(fable.note).toMatch(/unavailable/)
    const unknown = resolvePiModel('grok-4-fast', undefined, SAMPLE_MODELS)
    expect(unknown.note).toMatch(/unavailable/)
    expect(
      resolvePiModel('cursor-gpt-5-high', undefined, [{ provider: 'openai', id: 'gpt-5', reasoning: true }])
    ).toEqual({ model: 'openai/gpt-5', thinking: 'high' })
  })
})

describe('loop args and git ref validation', () => {
  it('parses valid and invalid /loop arguments', () => {
    expect(parseLoopArgs('')).toEqual({ kind: 'status' })
    expect(parseLoopArgs('stop')).toEqual({ kind: 'stop' })
    expect(parseLoopArgs('60 5 check ci')).toEqual({
      kind: 'start',
      intervalSeconds: SAMPLE_INTERVAL,
      maxRuns: SAMPLE_MAX_RUNS,
      prompt: 'check ci'
    })
    expect(parseLoopArgs('60 check ci')).toEqual({
      kind: 'start',
      intervalSeconds: SAMPLE_INTERVAL,
      maxRuns: DEFAULT_LOOP_RUNS,
      prompt: 'check ci'
    })
    expect(() => parseLoopArgs('abc')).toThrow(/Usage:/)
    expect(() => parseLoopArgs('1 check')).toThrow(/Interval must be/)
    expect(() => parseLoopArgs('60 0 check')).toThrow(/maxRuns must be/)
    expect(() => parseLoopArgs('60')).toThrow(/prompt is required/)
  })

  it('validates safe git refs and rejects option injection', () => {
    expect(validateGitRef('main')).toBe('main')
    expect(validateGitRef('feat/pstack-pi-adaptor')).toBe('feat/pstack-pi-adaptor')
    expect(() => validateGitRef('--upload-pack=evil')).toThrow(/Invalid git ref/)
    expect(() => validateGitRef('a..b')).toThrow(/Invalid git ref/)
    expect(() => validateGitRef('main;rm')).toThrow(/Invalid git ref/)
  })
})

describe('rules, todos, and task runner helpers', () => {
  it('reads empty, bounded, and oversized model rule files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pstack-pi-adaptor-rule-unit-'))
    try {
      expect(await readModelsRuleFile(join(dir, 'missing.md'))).toBeUndefined()
      const emptyFile = join(dir, 'empty.md')
      await writeFile(emptyFile, '   \n')
      expect(await readModelsRuleFile(emptyFile)).toBeUndefined()
      const bigFile = join(dir, 'big.md')
      await writeFile(bigFile, 'x'.repeat(OVERSIZED_RULE_LEN))
      expect((await readModelsRuleFile(bigFile))?.length).toBe(MAX_RULE_LEN)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
    const plain = buildSystemPromptAppendix('/pkg', '/pkg/docs/harness/pi.md', '/pkg/s', undefined, false)
    expect(plain).not.toContain('Persistent poteto-mode')
  })
})

describe('todos and task runner helpers', () => {
  it('formats todos and builds child CLI args and JSONL parsing', () => {
    expect(formatTodoList([])).toBe('No todos.')
    expect(
      formatTodoList([
        { id: '1', content: 'A', status: 'pending' },
        { id: '2', content: 'B', status: 'in_progress' },
        { id: '3', content: 'C', status: 'completed' },
        { id: '4', content: 'D', status: 'cancelled' }
      ])
    ).toBe('[ ] 1: A\n[~] 2: B\n[x] 3: C\n[-] 4: D')

    const args = buildChildArgs({
      prompt: 'hello',
      cwd: '/tmp',
      sessionFile: '/tmp/s.jsonl',
      readonly: true,
      model: 'anthropic/claude-opus-4-6',
      thinking: 'high',
      systemPrompt: 'sys',
      timeoutMs: SAMPLE_TIMEOUT_MS
    })
    expect(args).toContain('read,grep,find,ls')
    expect(args).toContain('--append-system-prompt')

    const msgLine = JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] }
    })
    expect(extractAssistantTextFromEvent(msgLine)).toBe('final answer')
    expect(extractAssistantTextFromEvent('not json')).toBeUndefined()
    expect(extractAssistantTextFromEvent('{invalid')).toBeUndefined()
    expect(extractAssistantTextFromEvent('{"type":"other"}')).toBeUndefined()
    expect(
      extractAssistantTextFromEvent('{"type":"message_end","message":{"role":"user","content":[]}}')
    ).toBeUndefined()
    expect(
      extractAssistantTextFromEvent(
        '{"type":"message_end","message":{"role":"assistant","content":[{"type":"tool_use"}]}}'
      )
    ).toBeUndefined()
    const overBuffer = 200_005
    expect(boundTail('a'.repeat(overBuffer)).length).toBe(overBuffer - SAMPLE_MAX_RUNS)
  })
})
