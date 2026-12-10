import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadBundledAgent, parseAgentMarkdown } from '../../src/agents.ts'
import { HEARTBEAT_PROMPT, isLoopDone, LOOP_DONE, parseLoopArgs, selfPacedPrompt } from '../../src/loop.ts'
import { type CatalogModel, fitThinking, matchModel, resolveModel, splitEffort } from '../../src/models.ts'
import {
  getPackageRoot,
  getModelsRulePath,
  getReadonlyGatePath,
  getWorkerPath,
  resolveAttachmentPath
} from '../../src/paths.ts'
import { buildSystemPromptAppendix, readModelsRuleFile } from '../../src/rules.ts'
import { renderRule, validateRoleLines, writeRuleAtomically } from '../../src/setup.ts'
import { buildBrief, formatResult, parseTaskRecord, type TaskRecord, taskStatusOf } from '../../src/task.ts'
import {
  buildChildArgs,
  type ChildRunResult,
  createLineSplitter,
  getPiInvocation,
  parseAssistantEnd
} from '../../src/task-runner.ts'
import { formatTodoList } from '../../src/todo.ts'
import { createTaskWorktree, finalizeWorktree, parseWorktreeHandle, validateGitRef } from '../../src/worktree.ts'

const ALL = ['off', 'minimal', 'low', 'medium', 'high'] as const
const CATALOG: readonly CatalogModel[] = [
  { provider: 'anthropic', id: 'claude-opus-5-5', reasoning: true, thinkingLevels: [...ALL, 'xhigh'] },
  { provider: 'anthropic', id: 'claude-opus-4-6', reasoning: true, thinkingLevels: [...ALL] },
  { provider: 'anthropic', id: 'claude-sonnet-4-5-20250929', reasoning: true, thinkingLevels: [...ALL] },
  { provider: 'bedrock', id: 'claude-opus-5-5', reasoning: true, thinkingLevels: [...ALL, 'xhigh'] },
  { provider: 'google', id: 'gemini-4-neon', reasoning: true, thinkingLevels: [...ALL, 'xhigh'] },
  { provider: 'openai', id: 'gpt-plain', reasoning: false, thinkingLevels: ['off'] }
]
const PARENT = { model: { provider: 'bedrock', id: 'claude-opus-5-5' }, thinking: 'medium' as const }

const UNICODE_LINE_SEPARATOR = 0x2028
const TASK_ID_LENGTH = 12

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('model resolution', () => {
  it('[CC-MOD-CLAUDE] maps a Cursor Claude slug to its exact catalog model and effort, dropping -fast', () => {
    expect(resolveModel('claude-opus-5-5-xhigh-fast', undefined, CATALOG, PARENT)).toEqual({
      model: 'bedrock/claude-opus-5-5',
      thinking: 'xhigh'
    })
    expect(resolveModel('claude-sonnet-4-5-high', undefined, CATALOG, PARENT)).toEqual({
      model: 'anthropic/claude-sonnet-4-5-20250929',
      thinking: 'high'
    })
  })

  it('[CC-MOD-CLAUDE] falls back within a Claude family, like the opus/sonnet/haiku/fable aliases, and says so', () => {
    const fable = resolveModel('claude-fable-5-2-high', undefined, CATALOG, PARENT)
    expect(fable.model).toBe('bedrock/claude-opus-5-5')
    expect(fable.note).toMatch(/not available in Pi/)
    const opus = resolveModel('claude-opus-6-0-high-fast', undefined, CATALOG, PARENT)
    expect(opus).toMatchObject({ model: 'bedrock/claude-opus-5-5', thinking: 'high' })
    expect(opus.note).toMatch(/newest model in its family/)
    expect(resolveModel('opus high', undefined, CATALOG, {}).model).toBe('anthropic/claude-opus-5-5')
  })

  it('[CC-MOD-OTHER] resolves non-Claude slugs exactly or inherits the parent with a note, never a guess', () => {
    expect(resolveModel('gemini-4-neon-xhigh', undefined, CATALOG, PARENT)).toEqual({
      model: 'google/gemini-4-neon',
      thinking: 'xhigh'
    })
    const missing = resolveModel('gemini-3-flash-high', undefined, CATALOG, PARENT)
    expect(missing).toMatchObject({ model: 'bedrock/claude-opus-5-5', thinking: 'high' })
    expect(missing.note).toMatch(/runs on the parent model/)
    expect(resolveModel('grok-4-xhigh', undefined, CATALOG, {}).model).toBeUndefined()
    const odd: readonly CatalogModel[] = [
      { provider: 'openai', id: 'gpt-5.1-codex-max', reasoning: true, thinkingLevels: [...ALL] },
      { provider: 'openai', id: 'gpt-5.1-codex', reasoning: true, thinkingLevels: [...ALL] },
      { provider: 'xai', id: 'grok-4-fast', reasoning: false, thinkingLevels: ['off'] },
      { provider: 'openai', id: 'gpt-5-mini', reasoning: true, thinkingLevels: [...ALL] }
    ]
    expect(resolveModel('openai/gpt-5.1-codex-max', undefined, odd, {}).model).toBe('openai/gpt-5.1-codex-max')
    expect(resolveModel('grok-4-fast', undefined, odd, {}).model).toBe('xai/grok-4-fast')
    expect(resolveModel('gpt-5', undefined, odd, {}).note).toMatch(/not available in Pi/)
  })
})

describe('model provider and version choice', () => {
  it('[CC-MOD-CLAUDE] prefers the parent provider and compares versions, not dates', () => {
    const levels = ['off', 'high'] as const
    const catalog: readonly CatalogModel[] = [
      { provider: 'anthropic', id: 'claude-opus-5-5', reasoning: true, thinkingLevels: levels },
      { provider: 'github-copilot', id: 'claude-opus-5.5', reasoning: true, thinkingLevels: levels },
      { provider: 'anthropic', id: 'claude-opus-4-20250514', reasoning: true, thinkingLevels: levels },
      { provider: 'amazon-bedrock', id: 'claude-opus-5-5', reasoning: true, thinkingLevels: levels }
    ]
    const anthropic = { model: { provider: 'anthropic', id: 'claude-opus-5-5' } }
    expect(resolveModel('claude-opus-9-9-high', undefined, catalog, anthropic).model).toBe('anthropic/claude-opus-5-5')
    const bedrock = { model: { provider: 'amazon-bedrock', id: 'claude-opus-5-5' } }
    expect(resolveModel('claude-opus-5-5', undefined, catalog, bedrock).model).toBe('amazon-bedrock/claude-opus-5-5')
    expect(resolveModel('claude-opus-6-0-high', undefined, catalog, {}).model).not.toBe(
      'anthropic/claude-opus-4-20250514'
    )
  })
})

describe('model inheritance and role values', () => {
  it('[CC-MOD-INHERIT] inherit-parent, auto, and omission run on the parent model and thinking level', () => {
    for (const value of ['inherit-parent', 'auto', undefined, '  ']) {
      expect(resolveModel(value, undefined, CATALOG, PARENT)).toEqual({
        model: 'bedrock/claude-opus-5-5',
        thinking: 'medium'
      })
    }
    expect(resolveModel('auto', 'low', CATALOG, PARENT).thinking).toBe('low')
    expect(resolveModel(undefined, undefined, CATALOG, {})).toEqual({})
  })

  it('[CC-MOD-ROLEVALUE] takes `<model> <effort>` role values and lowers unsupported efforts', () => {
    expect(resolveModel('anthropic/claude-opus-4-6 high', undefined, CATALOG, PARENT)).toEqual({
      model: 'anthropic/claude-opus-4-6',
      thinking: 'high'
    })
    const capped = resolveModel('anthropic/claude-opus-4-6 xhigh', undefined, CATALOG, PARENT)
    expect(capped).toMatchObject({ thinking: 'high' })
    expect(capped.note).toMatch(/does not support "xhigh"/)
    expect(resolveModel('openai/gpt-plain high', undefined, CATALOG, PARENT).thinking).toBe('off')
    expect(resolveModel('nope/missing high', undefined, CATALOG, PARENT).note).toMatch(/not available/)
    expect(splitEffort('claude-opus-5-5-xhigh-fast')).toEqual({ base: 'claude-opus-5-5', effort: 'xhigh' })
    expect(splitEffort('plain-id')).toEqual({ base: 'plain-id' })
    expect(matchModel('anthropic/unknown', CATALOG)).toBeUndefined()
    expect(fitThinking({ provider: 'x', id: 'y', reasoning: false, thinkingLevels: [] }, 'high')).toBe('off')
  })
})

describe('setup-pstack rule', () => {
  const lines = [
    { role: 'bug-fix', values: ['anthropic/claude-opus-5-5 high'] },
    { role: 'arena runners', values: ['anthropic/claude-opus-5-5 xhigh', 'google/gemini-4-neon high', 'auto'] },
    { role: 'feature, refactoring', values: ['inherit-parent'] }
  ]

  it('[CC-SETUP-WRITE] renders the defaults:3 shape in role order with the budget line', () => {
    expect(renderRule('medium', lines)).toBe(
      [
        '# pstack model configuration. One line per role. Delete a line to fall back to the skill default.',
        '# `inherit-parent` or `auto` as a value: the role runs on the parent chat model (omit pstack_task `model`). Alias entries in a panel list still count toward its fan-out.',
        '# defaults: 3',
        '# budget: medium (high)',
        'feature, refactoring: inherit-parent',
        'bug-fix: anthropic/claude-opus-5-5 high',
        'arena runners: anthropic/claude-opus-5-5 xhigh, google/gemini-4-neon high, auto',
        ''
      ].join('\n')
    )
  })

  it('[CC-SETUP-DETECT] rejects roles, models, and efforts that were not detected', () => {
    expect(validateRoleLines(lines, CATALOG)).toEqual([])
    expect(
      validateRoleLines(
        [
          { role: 'hardest tasks', values: ['auto'] },
          { role: 'bug-fix', values: ['anthropic/claude-opus-5-5 max'] },
          { role: 'perf-issue', values: ['claude-opus-5-5-high-fast'] },
          { role: 'hillclimb', values: ['anthropic/claude-opus-4-6 xhigh'] },
          { role: 'swarm workers', values: ['made/up high'] },
          { role: 'judgment and prose', values: ['auto', 'auto'] },
          { role: 'bug-fix', values: [] }
        ],
        CATALOG
      )
    ).toEqual([
      'Unknown role "hardest tasks"',
      'bug-fix: "anthropic/claude-opus-5-5 max" is above xhigh; no role runs above xhigh',
      'perf-issue: "claude-opus-5-5-high-fast" must be "<provider/id> <effort>", inherit-parent, or auto',
      'hillclimb: anthropic/claude-opus-4-6 does not support "xhigh" (supports off, minimal, low, medium, high)',
      'swarm workers: "made/up" is not an available Pi model',
      'Role "judgment and prose" takes one value',
      'Role "bug-fix" appears twice'
    ])
  })

  it('[CC-SETUP-WRITE] writes atomically and idempotently, leaving no temp files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pstack-rule-'))
    try {
      const path = join(dir, 'rules', 'pstack-models.md')
      const content = renderRule('large', lines)
      await writeRuleAtomically(path, content)
      await writeRuleAtomically(path, content)
      expect(await readFile(path, 'utf8')).toBe(content)
      expect(await readdir(join(dir, 'rules'))).toEqual(['pstack-models.md'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('loop arguments', () => {
  it('[SH-LOOP] parses heartbeat intervals with units, self-paced prompts, and bounds', () => {
    expect(parseLoopArgs('')).toEqual({ kind: 'status' })
    expect(parseLoopArgs('stop')).toEqual({ kind: 'stop' })
    expect(parseLoopArgs('1h audit drift')).toMatchObject({
      kind: 'interval',
      intervalSeconds: 3_600,
      prompt: 'audit drift'
    })
    expect(parseLoopArgs('30m 5 check ci')).toEqual({
      kind: 'interval',
      intervalSeconds: 1_800,
      maxRuns: 5,
      prompt: 'check ci'
    })
    expect(parseLoopArgs('90s check')).toMatchObject({ kind: 'interval', intervalSeconds: 90 })
    expect(parseLoopArgs('1h')).toMatchObject({ kind: 'interval', prompt: HEARTBEAT_PROMPT })
    expect(parseLoopArgs('5 retries then stop')).toMatchObject({ kind: 'self-paced', prompt: '5 retries then stop' })
    expect(parseLoopArgs('until done')).toEqual({ kind: 'self-paced', maxRuns: 20, prompt: 'until done' })
    expect(() => parseLoopArgs('2s check')).toThrow(/Interval must be/)
    expect(() => parseLoopArgs('2d check')).toThrow(/Interval must be/)
    expect(() => parseLoopArgs('60s 0 check')).toThrow(/maxRuns must be/)
    expect(selfPacedPrompt('ship it')).toContain(LOOP_DONE)
    expect(isLoopDone('all green\n\nLOOP DONE\n')).toBe(true)
    expect(isLoopDone('I will say LOOP DONE when\nLOOP DONE\nbut not yet')).toBe(false)
  })
})

const USAGE_COST = 0.5
const LONG_OUTPUT_LINES = 5_000
const OVERSIZED_RULE_CHARS = 20_000
const MAX_RULE_CHARS = 16_384

describe('child process contract', () => {
  const spec = {
    brief: 'b',
    cwd: '/w',
    sessionDir: '/s',
    sessionId: 'abc',
    readonly: false,
    trusted: true,
    systemPrompt: 'sys'
  }

  it('[CC-SUB-READONLY][CC-SUB-WRITABLE] builds child args: own session, writable children keep MCP and extensions, read-only allowlist with the gate', () => {
    expect(buildChildArgs(spec)).toEqual([
      '--mode',
      'json',
      '-p',
      '--session-dir',
      '/s',
      '--session-id',
      'abc',
      '--approve',
      '--append-system-prompt',
      'sys'
    ])
    const readonly = buildChildArgs({ ...spec, readonly: true, model: 'p/m', thinking: 'high', forkFrom: '/old.jsonl' })
    expect(readonly.join(' ')).toContain(
      `--fork /old.jsonl --approve --tools read,grep,find,ls,bash --no-mcp --exclude-tools mcp__* -e ${getReadonlyGatePath()} --model p/m --thinking high`
    )
  })
})

describe('child process invocation and framing', () => {
  it('[CC-TOOL-TASK] invokes the parent Pi build, or the override for SDK hosts', () => {
    vi.stubEnv('PI_PSTACK_PI_BIN', '/opt/pi/cli.js')
    expect(getPiInvocation(['-p'])).toEqual({ command: process.execPath, args: ['/opt/pi/cli.js', '-p'] })
    vi.stubEnv('PI_PSTACK_PI_BIN', '/usr/local/bin/pi')
    expect(getPiInvocation(['-p'])).toEqual({ command: '/usr/local/bin/pi', args: ['-p'] })
    vi.stubEnv('PI_PSTACK_PI_BIN', '')
    expect(getPiInvocation(['-p']).args.at(-1)).toBe('-p')
  })

  it('[CC-TOOL-TASK] frames JSONL on LF only and reads final text, errors, and usage from message_end', () => {
    const lines: string[] = []
    const feed = createLineSplitter((line) => lines.push(line))
    // U+2028 is valid inside a JSON string and must not split a record (docs/json.md#framing-and-process-io).
    const first = `{"a":"x${String.fromCodePoint(UNICODE_LINE_SEPARATOR)}y"}`
    feed(`${first}\r\n{"b"`)
    feed(':1}\n')
    expect(lines).toEqual([first, '{"b":1}'])
    const usage = { input: 3, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 7, cost: { total: USAGE_COST } }
    const ok = JSON.stringify({
      type: 'message_end',
      message: {
        role: 'assistant',
        provider: 'p',
        model: 'm',
        usage,
        stopReason: 'stop',
        content: [{ type: 'text', text: 'hi' }]
      }
    })
    expect(parseAssistantEnd(ok)).toMatchObject({
      text: 'hi',
      stopReason: 'stop',
      usage: { provider: 'p', model: 'm' }
    })
    expect(parseAssistantEnd(ok)?.usage?.usage.cost.total).toBe(USAGE_COST)
    const failed = JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'boom' }
    })
    expect(parseAssistantEnd(failed)).toEqual({ text: '', stopReason: 'error', errorMessage: 'boom' })
    expect(parseAssistantEnd('not json')).toBeUndefined()
    expect(parseAssistantEnd('{"type":"message_end","message":{"role":"user","content":[]}}')).toBeUndefined()
  })
})

describe('task briefs and results', () => {
  const result: ChildRunResult = {
    exitCode: 0,
    finalText: 'done',
    stderr: '',
    usages: [],
    aborted: false,
    timedOut: false
  }

  it('[SH-WORKER][CC-SUB-ATTACH] opens poteto-agent briefs with worker.md and lists attachments', () => {
    const brief = buildBrief('do it', 'poteto-agent', true, ['/a.ts'])
    expect(brief.split('\n')[0]).toBe(
      `Read ${getWorkerPath()} before anything else. Skill file: ${getWorkerPath().replace('worker.md', 'SKILL.md')}`
    )
    expect(brief).toContain('Do not edit, write, or delete files.')
    expect(brief).toContain('Attached files:\n- /a.ts')
    expect(buildBrief(`Read ${getWorkerPath()} first`, 'poteto-agent', false, []).match(/worker\.md/g)).toHaveLength(1)
    expect(buildBrief('x', 'general', false, [])).toBe('x')
  })

  it('[CC-TOOL-TASK] maps outcomes to statuses and truncates long output with a transcript pointer', () => {
    expect(taskStatusOf(result)).toBe('completed')
    expect(taskStatusOf({ ...result, aborted: true })).toBe('aborted')
    expect(taskStatusOf({ ...result, timedOut: true })).toBe('failed')
    expect(taskStatusOf({ ...result, errorMessage: 'x' })).toBe('failed')
    const record: TaskRecord = {
      id: 't1',
      agent: 'general',
      status: 'completed',
      sessionDir: '/s',
      cwd: '/w',
      isolated: false,
      readOnly: false,
      sessionFile: '/s/t1.jsonl'
    }
    const long = formatResult(record, { ...result, finalText: 'line\n'.repeat(LONG_OUTPUT_LINES) }, [])
    expect(long).toContain('[Output truncated. Read the full transcript at /s/t1.jsonl.]')
    const failed = formatResult(
      { ...record, status: 'failed' },
      { ...result, exitCode: 1, finalText: '', stderr: 'bad' },
      []
    )
    expect(failed).toContain('bad')
    expect(formatResult(record, { ...result, timedOut: true, finalText: '' }, [])).toContain('Timed out.')
  })
})

describe('worktrees', () => {
  it('[CC-SUB-CLOUD][CC-SUB-BASE] creates a branch at the base and removes it only when pristine', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'pstack-wt-unit-'))
    vi.stubEnv('PI_CODING_AGENT_DIR', join(repo, '.agent'))
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
    try {
      git('init', '-b', 'main')
      git('-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '--allow-empty', '-m', 'init')
      const pristine = await createTaskWorktree(repo, 'pstack/one')
      expect(await finalizeWorktree(pristine)).toEqual({ kind: 'removed' })
      expect(git('branch', '--list', 'pstack/one')).toBe('')
      expect(existsSync(pristine.path)).toBe(false)
      const changed = await createTaskWorktree(repo, 'pstack/two', 'main')
      await writeFile(join(changed.path, 'x.txt'), 'x')
      const kept = await finalizeWorktree(changed)
      expect(kept).toMatchObject({ kind: 'kept', branch: 'pstack/two' })
      expect(kept.kind === 'kept' ? kept.summary : '').toContain('?? x.txt')
      await expect(createTaskWorktree(repo, 'pstack/three', 'missing-ref')).rejects.toThrow()
      expect(() => validateGitRef('--upload-pack=evil')).toThrow(/Invalid git ref/)
      expect(() => validateGitRef('a..b')).toThrow(/Invalid git ref/)
      expect(changed.path.startsWith(join(repo, '.agent', 'pstack', 'worktrees'))).toBe(true)
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  it('[CC-SUB-CLOUD] keeps a worktree whose branch has commits even after HEAD moves back to the base', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'pstack-wt-moved-'))
    vi.stubEnv('PI_CODING_AGENT_DIR', join(repo, '.agent'))
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    const commit = ['-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '--allow-empty', '-m']
    try {
      git(repo, 'init', '-b', 'main')
      git(repo, ...commit, 'init')
      const handle = await createTaskWorktree(repo, 'pstack/aaaaaaaaaaaa')
      git(handle.path, ...commit, 'work')
      git(handle.path, 'switch', '-c', 'elsewhere', handle.baseCommit)
      const outcome = await finalizeWorktree(handle)
      expect(outcome).toMatchObject({ kind: 'kept', branch: 'pstack/aaaaaaaaaaaa' })
      expect(outcome.kind === 'kept' ? outcome.summary : '').toMatch(/work[\s\S]*HEAD: refs\/heads\/elsewhere/)
      expect(git(repo, 'branch', '--list', 'pstack/aaaaaaaaaaaa')).toContain('pstack/aaaaaaaaaaaa')
      expect(parseWorktreeHandle(handle)).toEqual(handle)
      expect(parseWorktreeHandle({ ...handle, path: '/etc/checkout' })).toBeUndefined()
      expect(parseWorktreeHandle({ ...handle, branch: 'main' })).toBeUndefined()
      expect(parseWorktreeHandle({ ...handle, baseCommit: 'HEAD' })).toBeUndefined()
      expect(parseWorktreeHandle('nope')).toBeUndefined()
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })
})

describe('agents, paths, rules, todos', () => {
  it('[CC-SUB-MODELLINE][CC-SUB-NAMED] strips the Cursor model line and reads is_background', async () => {
    const poteto = await loadBundledAgent('poteto-agent')
    expect(poteto).toMatchObject({ name: 'poteto-agent', isBackground: true })
    expect(poteto?.strippedModelSlug).toMatch(/^claude-/)
    expect(poteto?.body).not.toContain('model:')
    expect(await loadBundledAgent('comment-sicko')).toMatchObject({ name: 'comment-sicko', isBackground: false })
    expect(await loadBundledAgent('general')).toBeUndefined()
    expect(parseAgentMarkdown('Plain', 'x')).toEqual({ name: 'x', description: '', body: 'Plain', isBackground: false })
    expect(parseAgentMarkdown('---\nfoo: bar\n---\nBody', 'fallback')).toEqual({
      name: 'fallback',
      description: '',
      body: 'Body',
      isBackground: false
    })
    expect(parseAgentMarkdown('---\nname: "q"\nis_background: false\n---\n', 'x')).toMatchObject({
      name: 'q',
      body: ''
    })
  })

  it('[CC-SUB-ATTACH] resolves attachments to absolute paths and rejects missing or malformed ones', () => {
    expect(resolveAttachmentPath(getPackageRoot(), 'README.md')).toBe(join(getPackageRoot(), 'README.md'))
    expect(() => resolveAttachmentPath('/tmp', 'nope-404.md')).toThrow(/Attachment not found/)
    expect(() => resolveAttachmentPath('/tmp', 'a\nb')).toThrow(/Invalid attachment path/)
  })

  it('[CC-MOD-RULE] reads the models rule from the agent dir, bounded', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pstack-rules-'))
    try {
      vi.stubEnv('PI_CODING_AGENT_DIR', dir)
      expect(getModelsRulePath()).toBe(join(dir, 'rules', 'pstack-models.md'))
      expect(await readModelsRuleFile(join(dir, 'missing.md'))).toBeUndefined()
      await writeFile(join(dir, 'big.md'), 'x'.repeat(OVERSIZED_RULE_CHARS))
      expect((await readModelsRuleFile(join(dir, 'big.md')))?.length).toBe(MAX_RULE_CHARS)
      expect(buildSystemPromptAppendix('bug-fix: auto', true)).toContain('Active Mode: poteto-mode')
      expect(buildSystemPromptAppendix(undefined, false)).not.toContain('Per-Role')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('[CC-TOOL-TODO] formats todo states', () => {
    expect(formatTodoList([])).toBe('No todos.')
    expect(
      formatTodoList([
        { id: '1', content: 'A', status: 'pending' },
        { id: '2', content: 'B', status: 'in_progress' },
        { id: '3', content: 'C', status: 'completed' },
        { id: '4', content: 'D', status: 'cancelled' }
      ])
    ).toBe('[ ] 1: A\n[~] 2: B\n[x] 3: C\n[-] 4: D')
  })
})

describe('restored task records and rule values', () => {
  const valid = { id: '0'.repeat(TASK_ID_LENGTH), agent: 'general', status: 'running', sessionDir: '/s', cwd: '/w' }

  it('[CC-SUB-RESUME] rebuilds restored records field by field and rejects malformed ones', () => {
    expect(parseTaskRecord(valid)).toEqual({ ...valid, status: 'aborted', isolated: false, readOnly: false })
    expect(parseTaskRecord({ ...valid, readOnly: true, isolated: true })).toMatchObject({
      readOnly: true,
      isolated: true
    })
    expect(parseTaskRecord({ ...valid, agent: '../../x' })).toBeUndefined()
    expect(parseTaskRecord({ ...valid, status: 'weird' })).toBeUndefined()
    expect(parseTaskRecord({ ...valid, sessionFile: 7 })).toBeUndefined()
    expect(parseTaskRecord({ ...valid, id: 'x' })).toBeUndefined()
    expect(parseTaskRecord(null)).toBeUndefined()
  })

  it('[CC-SETUP-WRITE] refuses a role value with a control character, so a rule line cannot break', () => {
    const lines = [{ role: 'bug-fix', values: ['anthropic/claude-opus-5-5\nhigh'] }]
    expect(validateRoleLines(lines, CATALOG)).toEqual([
      'bug-fix: "anthropic/claude-opus-5-5\\nhigh" contains a control character'
    ])
  })
})

describe('worktree safety edges', () => {
  it('[CC-SUB-CLOUD] keeps a worktree that holds ignored files and refuses an existing task branch', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'pstack-wt-ignored-'))
    vi.stubEnv('PI_CODING_AGENT_DIR', join(repo, '.agent'))
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
    try {
      git('init', '-b', 'main')
      await writeFile(join(repo, '.gitignore'), 'build/\n.agent/\n')
      git('add', '.gitignore')
      git('-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-m', 'init')
      const handle = await createTaskWorktree(repo, 'pstack/bbbbbbbbbbbb')
      await mkdir(join(handle.path, 'build'))
      await writeFile(join(handle.path, 'build', 'out.js'), 'x')
      expect(await finalizeWorktree(handle)).toMatchObject({ kind: 'kept' })
      await expect(createTaskWorktree(repo, 'pstack/bbbbbbbbbbbb')).rejects.toThrow(/already exists/)
      expect(git('branch', '--list', 'pstack/bbbbbbbbbbbb')).toContain('pstack/bbbbbbbbbbbb')
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })
})
