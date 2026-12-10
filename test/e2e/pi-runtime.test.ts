import { execFileSync } from 'node:child_process'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_MAX_RUNS } from '../../src/loop.ts'
import {
  assistantTexts,
  createSandbox,
  isAlive,
  messageTexts,
  ROOT,
  RpcDriver,
  runPi,
  type Sandbox
} from '../helpers/pi-runtime.ts'

// Real Pi 1.9.0 CLI, real child Pi processes, scripted faux model. Test names carry parity requirement IDs.

const TASK_TIMEOUT_MS = 90_000
const LOOP_TIMEOUT_MS = 30_000
// One settled run from the first loop, then DEFAULT_MAX_RUNS from the second.
const LOOP_SETTLED_RUNS = 1 + DEFAULT_MAX_RUNS
const CHILD_START_TIMEOUT_MS = 20_000
const CHILD_EXIT_TIMEOUT_MS = 10_000
let box: Sandbox

beforeEach(async () => {
  box = await createSandbox()
})

afterEach(async () => {
  await box.cleanup()
})

function call(tool: string, args: Record<string, unknown>): string {
  return `CALL ${tool} ${JSON.stringify(args)}`
}

function field(text: string, name: string): string {
  return text.match(new RegExp(`^${name}: (.+)$`, 'm'))?.[1] ?? ''
}

function toRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw new Error(`Expected a JSON object, got: ${String(value)}`)
  return Object.fromEntries(Object.entries(value))
}

function parseJsonl(text: string): Record<string, unknown>[] {
  return text
    .trim()
    .split('\n')
    .map((line) => toRecord(JSON.parse(line)))
}

function sleepingChildPid(pidDir: string): Promise<number> {
  return vi.waitFor(
    async () => {
      const [pid] = await readdir(pidDir)
      if (pid === undefined) throw new Error('No sleeping child has started yet.')
      return Number(pid)
    },
    { timeout: CHILD_START_TIMEOUT_MS }
  )
}

describe('print mode delegation', () => {
  it(
    '[CC-TOOL-TASK][CC-SUB-GENERAL][CC-MOD-INHERIT][CC-SUB-WRITABLE][CC-ADAPTER-READ] runs a child on the parent model without delegation tools',
    async () => {
      const { stdout, code } = await runPi(
        box,
        ['--thinking', 'medium', '-p'],
        call('pstack_task', { prompt: 'child hello' })
      )
      expect(code).toBe(0)
      expect(stdout).toContain('status: completed')
      expect(stdout).toContain('ECHO child hello')
      expect(stdout).toContain('MODEL=faux-reasoner')
      expect(stdout).toContain('REASONING=medium')
      expect(stdout).toMatch(/TOOLS=bash,edit,pstack_ask,pstack_models,pstack_todo,read,write/)
      expect(stdout).not.toMatch(/TOOLS=.*pstack_task/)
      expect(stdout).toContain(`ROOT=${ROOT}`)
      expect(stdout).toContain(`ADAPTER=${join(ROOT, 'docs', 'harness', 'pi.md')}`)
      expect(stdout).toContain('READ_ADAPTER=true')
      expect(stdout).toContain(`CWD=${box.repo}`)
    },
    TASK_TIMEOUT_MS
  )

  it(
    '[CC-SUB-READONLY] enforces read-only tools at the child process boundary',
    async () => {
      const brief = call('write', { path: 'pwned.txt', content: 'x' })
      const { stdout } = await runPi(box, ['-p'], call('pstack_task', { prompt: brief, readonly: true }))
      expect(stdout).toContain('TOOL_RESULT write: Tool write not found')
      const shell = [
        call('bash', { command: 'git log --oneline' }),
        call('bash', { command: 'echo x > pwned.txt' }),
        call('bash', { command: 'cd .. && touch pwned.txt' })
      ].join('\n')
      const gated = await runPi(box, ['-p'], call('pstack_task', { prompt: shell, readonly: true }))
      expect(gated.stdout).toContain('TOOL_RESULT bash: ')
      expect(gated.stdout).toMatch(/[0-9a-f]{7} init/)
      expect(gated.stdout).toContain('Read-only task: the command uses `>`')
      expect(gated.stdout).toContain('Read-only task: the command uses `&`')
      expect(existsSync(join(box.repo, 'pwned.txt'))).toBe(false)
      expect(existsSync(join(box.repo, '..', 'pwned.txt'))).toBe(false)
      const probe = await runPi(box, ['-p'], call('pstack_task', { prompt: 'probe', readonly: true }))
      expect(probe.stdout).toContain('TOOLS=bash,find,grep,ls,read')
      expect(probe.stdout).toContain('Constraint: this is a read-only task')
    },
    TASK_TIMEOUT_MS
  )
})

describe('print mode agents and models', () => {
  it(
    '[CC-SUB-NAMED][CC-SUB-MODELLINE][SH-WORKER] loads bundled agents and never passes their Cursor model slug',
    async () => {
      const script = [
        call('pstack_task', { prompt: 'p', agent: 'poteto-agent' }),
        call('pstack_task', { prompt: 'c', agent: 'comment-sicko' })
      ].join('\n')
      const { stdout } = await runPi(box, ['-p'], script)
      expect(stdout).toContain('POTETO_AGENT=true')
      expect(stdout).toContain('COMMENT_SICKO=true')
      expect(stdout).toContain(`ECHO Read ${join(ROOT, 'skills', 'poteto-mode', 'worker.md')} before anything else.`)
      expect(stdout).not.toContain('claude-opus-5-5-xhigh-fast')
      expect(stdout.match(/MODEL=faux-reasoner/g)?.length).toBe(2)
    },
    TASK_TIMEOUT_MS
  )

  it(
    '[CC-MOD-CLAUDE][CC-MOD-OTHER][CC-MOD-ROLEVALUE] maps Cursor slugs and role values to real catalog models',
    async () => {
      const script = [
        call('pstack_task', { prompt: 'a', model: 'claude-opus-5-5-xhigh-fast' }),
        call('pstack_task', { prompt: 'b', model: 'gemini-4-neon-xhigh' }),
        call('pstack_task', { prompt: 'c', model: 'pstack-faux/faux-plain high' })
      ].join('\n')
      const { stdout } = await runPi(box, ['-p'], script)
      const [opus, gemini, plain] = stdout.split('TOOL_RESULT pstack_task:').slice(1)
      expect(opus).toContain('MODEL=claude-opus-5-5')
      expect(opus).toContain('does not support "xhigh", so it runs at "high"')
      expect(opus).toContain('REASONING=high')
      expect(gemini).toContain('is not available in Pi, so the subagent runs on the parent model')
      expect(gemini).toContain('MODEL=faux-reasoner')
      expect(plain).toContain('MODEL=faux-plain')
      expect(plain).toContain('REASONING=none')
    },
    TASK_TIMEOUT_MS
  )
})

describe('print mode attachments and background', () => {
  it(
    '[CC-SUB-ATTACH] lists attachments in the brief and rejects missing ones before spawning',
    async () => {
      const ok = await runPi(box, ['-p'], call('pstack_task', { prompt: 'look', fileAttachments: ['README.md'] }))
      expect(ok.stdout).toContain(`- ${join(box.repo, 'README.md')}`)
      const bad = await runPi(box, ['-p'], call('pstack_task', { prompt: 'look', fileAttachments: ['nope.md'] }))
      expect(bad.stdout).toContain('Attachment not found')
    },
    TASK_TIMEOUT_MS
  )

  it(
    '[CC-SUB-BACKGROUND] runs a background request in the foreground in print mode and says so',
    async () => {
      const { stdout } = await runPi(box, ['-p'], call('pstack_task', { prompt: 'bg', background: true }))
      expect(stdout).toContain('Ran in the foreground: print mode ends when the prompt does.')
      expect(stdout).toContain('status: completed')
    },
    TASK_TIMEOUT_MS
  )
})

describe('worktrees', () => {
  it(
    '[CC-SUB-CLOUD][CC-SUB-BASE][CC-CO-CLOUD] keeps a changed worktree on its branch and removes a pristine one',
    async () => {
      execFileSync('git', ['switch', '-c', 'feature'], { cwd: box.repo })
      await writeFile(join(box.repo, 'feature.txt'), 'feature\n')
      execFileSync('git', ['add', '.'], { cwd: box.repo })
      execFileSync('git', ['commit', '-m', 'feature'], { cwd: box.repo })
      execFileSync('git', ['switch', 'main'], { cwd: box.repo })
      const edit = call('write', { path: 'worker.txt', content: 'done' })
      const script = [
        call('pstack_task', { prompt: edit, isolation: 'worktree', baseBranch: 'feature' }),
        call('pstack_task', { prompt: 'nothing', isolation: 'worktree' })
      ].join('\n')
      const { stdout } = await runPi(box, ['-p'], script)
      const [changed, pristine] = stdout.split('TOOL_RESULT pstack_task:').slice(1)
      const path = field(changed ?? '', 'worktree')
      expect(field(changed ?? '', 'branch')).toMatch(/^pstack\/[0-9a-f]{12}$/)
      expect(readFileSync(join(path, 'worker.txt'), 'utf8')).toBe('done')
      expect(existsSync(join(path, 'feature.txt'))).toBe(true)
      expect(existsSync(join(box.repo, 'worker.txt'))).toBe(false)
      expect(pristine).toContain('worktree: removed (no changes)')
      const branches = execFileSync('git', ['branch', '--list', 'pstack/*'], { cwd: box.repo, encoding: 'utf8' })
      expect(branches.replace(/^[*+ ]+/gm, '').trim()).toBe(field(changed ?? '', 'branch'))
    },
    TASK_TIMEOUT_MS
  )
})

describe('resume and transcripts', () => {
  it(
    '[CC-SUB-RESUME][CC-PATH-TRANSCRIPTS] resumes a task across a parent restart from its saved transcript',
    async () => {
      const first = await runPi(box, ['--session-id', 'parent-a', '-p'], call('pstack_task', { prompt: 'first' }))
      const taskId = field(first.stdout, 'TOOL_RESULT pstack_task: taskId')
      const session = field(first.stdout, 'session')
      expect(session.replaceAll('\\', '/')).toMatch(/_parent-a\/subagents\/[^/]+\.jsonl$/)
      const slug = `--${box.repo.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
      expect(session.startsWith(join(box.agentDir, 'sessions', slug))).toBe(true)
      expect(first.stdout).toContain('USER_TURNS=1')
      const second = await runPi(
        box,
        ['--session-id', 'parent-a', '-p'],
        call('pstack_task', { prompt: 'again', resume: taskId })
      )
      expect(second.stdout).toContain('ECHO again')
      expect(second.stdout).toContain('USER_TURNS=2')
      const other = await runPi(
        box,
        ['--session-id', 'parent-b', '-p'],
        call('pstack_task', { prompt: 'x', resume: taskId })
      )
      expect(other.stdout).toContain(`Unknown taskId to resume: ${taskId}`)
    },
    TASK_TIMEOUT_MS
  )

  it(
    '[DOC-USAGE] records subagent usage in the parent session',
    async () => {
      await runPi(box, ['--session-id', 'usage-a', '-p'], call('pstack_task', { prompt: 'u' }))
      const all = await readdir(join(box.agentDir, 'sessions'), { recursive: true, encoding: 'utf8' })
      const parent = all.find((name) => name.endsWith('_usage-a.jsonl')) ?? ''
      const entries = parseJsonl(await readFile(join(box.agentDir, 'sessions', parent), 'utf8'))
      expect(entries.some((e) => e.type === 'usage' && e.kind === 'subagent' && e.model === 'faux-reasoner')).toBe(true)
      expect(entries.some((e) => e.type === 'custom' && e.customType === 'pstack:task')).toBe(true)
    },
    TASK_TIMEOUT_MS
  )
})

describe('json mode', () => {
  it(
    '[CC-TOOL-TASK] keeps stdout strict JSONL while a child runs',
    async () => {
      const { stdout, code } = await runPi(box, ['--mode', 'json', '-p'], call('pstack_task', { prompt: 'json' }))
      expect(code).toBe(0)
      const records = parseJsonl(stdout)
      const end = records.find((r) => r.type === 'tool_execution_end' && r.toolName === 'pstack_task')
      expect(end?.isError).toBe(false)
      expect(records.at(-1)?.type).toBe('agent_settled')
    },
    TASK_TIMEOUT_MS
  )
})

describe('rpc mode background tasks', () => {
  it(
    '[CC-SUB-BACKGROUND] notifies the parent with a new turn when a background task finishes',
    async () => {
      const rpc = new RpcDriver(box)
      try {
        rpc.send({ id: 'p1', type: 'prompt', message: call('pstack_task', { prompt: 'later', background: true }) })
        await rpc.waitFor((r) => r.type === 'agent_settled')
        const started = rpc.records.length
        const notice = await rpc.waitFor(
          (r) => r.type === 'message_end' && JSON.stringify(r).includes('pstack:task-done'),
          started
        )
        expect(JSON.stringify(notice)).toContain('status: completed')
        await rpc.waitFor((r) => r.type === 'agent_settled', started)
        expect(assistantTexts(rpc.records).join('\n')).toContain('ECHO later')
      } finally {
        await rpc.stop()
      }
    },
    TASK_TIMEOUT_MS
  )

  it(
    '[CC-TOOL-TASK] aborting the parent kills the running child process',
    async () => {
      const rpc = new RpcDriver(box)
      try {
        rpc.send({ id: 'p1', type: 'prompt', message: call('pstack_task', { prompt: 'SLEEP 60000' }) })
        const pid = await sleepingChildPid(box.pidDir)
        expect(isAlive(pid)).toBe(true)
        rpc.send({ id: 'a1', type: 'abort' })
        await rpc.waitFor((r) => r.type === 'agent_settled')
        await expect.poll(() => isAlive(pid), { timeout: CHILD_EXIT_TIMEOUT_MS }).toBe(false)
      } finally {
        await rpc.stop()
      }
    },
    TASK_TIMEOUT_MS
  )
})

describe('rpc mode ui and loops', () => {
  it(
    '[CC-TOOL-ASK] asks through the RPC extension UI and returns the chosen option id',
    async () => {
      const rpc = new RpcDriver(box)
      try {
        const question = {
          id: 'q1',
          prompt: 'Pick one',
          options: [
            { id: 'a', label: 'Alpha' },
            { id: 'b', label: 'Beta' }
          ]
        }
        rpc.send({ id: 'p1', type: 'prompt', message: call('pstack_ask', { questions: [question] }) })
        const request = await rpc.waitFor((r) => r.type === 'extension_ui_request' && r.method === 'select')
        expect(request.options).toEqual(['Alpha', 'Beta', 'Other (type custom answer)'])
        rpc.send({ type: 'extension_ui_response', id: request.id, value: 'Beta' })
        await rpc.waitFor((r) => r.type === 'agent_settled')
        expect(assistantTexts(rpc.records).join('\n')).toContain('TOOL_RESULT pstack_ask: q1: b')
      } finally {
        await rpc.stop()
      }
    },
    TASK_TIMEOUT_MS
  )
})

describe('rpc mode prompt modes', () => {
  it(
    '[SH-MODE] /poteto-mode --on keeps poteto-mode in the system prompt on later turns',
    async () => {
      const rpc = new RpcDriver(box)
      try {
        rpc.send({ id: 'm1', type: 'prompt', message: '/poteto-mode --on' })
        await rpc.waitFor((r) => r.type === 'response' && r.id === 'm1')
        rpc.send({ id: 'p1', type: 'prompt', message: 'hello' })
        await rpc.waitFor((r) => r.type === 'agent_settled')
        expect(assistantTexts(rpc.records).join('\n')).toContain('POTETO_MODE=true')
      } finally {
        await rpc.stop()
      }
    },
    TASK_TIMEOUT_MS
  )

  it(
    '[SH-LOOP] /loop <prompt> re-prompts after each run until the agent reports LOOP DONE',
    async () => {
      const rpc = new RpcDriver(box)
      try {
        const settled = () => rpc.records.filter((r) => r.type === 'agent_settled').length
        const notice = (text: string) => (r: { type: string; method?: unknown; message?: unknown }) =>
          r.type === 'extension_ui_request' && r.method === 'notify' && r.message === text
        rpc.send({ id: 'l1', type: 'prompt', message: '/loop FINISH_NOW' })
        await rpc.waitFor(notice('Loop finished.'))
        await rpc.waitFor((r) => r.type === 'agent_settled')
        expect(settled()).toBe(1)
        rpc.send({ id: 'l2', type: 'prompt', message: '/loop keep going' })
        await expect.poll(settled, { timeout: LOOP_TIMEOUT_MS }).toBe(LOOP_SETTLED_RUNS)
        const mark = rpc.records.length
        rpc.send({ id: 'l3', type: 'prompt', message: '/loop status' })
        await rpc.waitFor(notice('No active loop.'), mark)
        expect(assistantTexts(rpc.records).join('\n')).toContain('LOOP DONE')
      } finally {
        await rpc.stop()
      }
    },
    TASK_TIMEOUT_MS
  )
})

describe('skills and setup-pstack', () => {
  it(
    '[CC-TOOL-SKILL] expands /skill:<name> from the installed package',
    async () => {
      const { stdout } = await runPi(box, ['-p'], '/skill:why trace this')
      expect(stdout).toContain(join(ROOT, 'skills', 'why', 'SKILL.md'))
      expect(stdout).toContain('trace this')
    },
    TASK_TIMEOUT_MS
  )

  it(
    '[CC-SETUP-DETECT][CC-SETUP-WRITE][CC-SETUP-LOAD][CC-MOD-RULE] detects models, writes the rule, and loads it next session',
    async () => {
      const listed = await runPi(box, ['-p'], call('pstack_models', { action: 'list' }))
      expect(listed.stdout).toContain('pstack-faux/faux-reasoner — thinking: off, minimal, low, medium, high')
      expect(listed.stdout).toContain('pstack-faux/faux-plain — thinking: off')
      const roles = [{ role: 'bug-fix', values: ['pstack-faux/faux-reasoner high'] }]
      const written = await runPi(box, ['-p'], call('pstack_models', { action: 'write', budget: 'medium', roles }))
      expect(written.stdout).toContain(join(box.agentDir, 'rules', 'pstack-models.md'))
      const rule = readFileSync(join(box.agentDir, 'rules', 'pstack-models.md'), 'utf8')
      expect(rule).toContain('# defaults: 3\n# budget: medium (high)\nbug-fix: pstack-faux/faux-reasoner high\n')
      const next = await runPi(box, ['-p'], 'hello')
      expect(next.stdout).toContain('MODELS_RULE=true')
      const bad = [{ role: 'bug-fix', values: ['pstack-faux/faux-plain high'] }]
      const rejected = await runPi(box, ['-p'], call('pstack_models', { action: 'write', budget: 'large', roles: bad }))
      expect(rejected.stdout).toContain('does not support "high"')
      expect(readFileSync(join(box.agentDir, 'rules', 'pstack-models.md'), 'utf8')).toBe(rule)
    },
    TASK_TIMEOUT_MS
  )
})

describe('parallel calls and schema validation', () => {
  it(
    '[CC-TOOL-TASK] runs sibling pstack_task calls from one message concurrently in separate sessions and worktrees',
    async () => {
      const script = [
        'PARALLEL',
        call('pstack_task', { prompt: 'left', isolation: 'worktree' }),
        call('pstack_task', { prompt: 'right', isolation: 'worktree' }),
        call('pstack_todo', { action: 'set', todos: [{ id: '1', content: 'a', status: 'pending' }] })
      ].join('\n')
      const { stdout } = await runPi(box, ['-p'], script)
      const ids = [...stdout.matchAll(/taskId: ([0-9a-f]{12})/g)].map((m) => m[1])
      expect(new Set(ids).size).toBe(2)
      expect(stdout).toContain('ECHO left')
      expect(stdout).toContain('ECHO right')
      expect(stdout.match(/worktree: removed \(no changes\)/g)).toHaveLength(2)
      expect(stdout).toContain('TOOL_RESULT pstack_todo: [ ] 1: a')
    },
    TASK_TIMEOUT_MS
  )

  it(
    '[CC-TOOL-TASK] Pi rejects arguments outside the pstack_task schema before anything runs',
    async () => {
      const { stdout } = await runPi(box, ['-p'], call('pstack_task', { prompt: 'x', agent: 'bogus' }))
      expect(stdout).toContain('TOOL_RESULT pstack_task: Validation failed for tool "pstack_task"')
      expect(stdout).not.toContain('taskId:')
    },
    TASK_TIMEOUT_MS
  )
})

describe('session restoration in the real runtime', () => {
  it(
    '[CC-TOOL-TODO][SH-MODE] restores todos and poteto-mode when the session is resumed',
    async () => {
      const todos = [{ id: '1', content: 'carry over', status: 'in_progress' }]
      await runPi(box, ['--session-id', 'keep', '-p'], call('pstack_todo', { action: 'set', todos }))
      await runPi(box, ['--session-id', 'keep', '-p'], '/poteto-mode --on')
      const next = await runPi(box, ['--session-id', 'keep', '-p'], call('pstack_todo', { action: 'list' }))
      expect(next.stdout).toContain('TOOL_RESULT pstack_todo: [~] 1: carry over')
      const mode = await runPi(box, ['--session-id', 'keep', '-p'], 'hello')
      expect(mode.stdout).toContain('POTETO_MODE=true')
      const fresh = await runPi(box, ['--session-id', 'other', '-p'], 'hello')
      expect(fresh.stdout).toContain('POTETO_MODE=false')
    },
    TASK_TIMEOUT_MS
  )
})

describe('fork and session listing in the real runtime', () => {
  it(
    '[CC-TOOL-TODO] a fork keeps the todos of the branch it forks from',
    async () => {
      const rpc = new RpcDriver(box)
      try {
        const set = (id: string, content: string) =>
          call('pstack_todo', { action: 'set', todos: [{ id, content, status: 'pending' }] })
        rpc.send({ id: 'a', type: 'prompt', message: set('1', 'first') })
        await rpc.waitFor((r) => r.type === 'agent_settled')
        const mark = rpc.records.length
        rpc.send({ id: 'b', type: 'prompt', message: set('2', 'second') })
        await rpc.waitFor((r) => r.type === 'agent_settled', mark)
        rpc.send({ id: 'f', type: 'get_fork_messages' })
        const forks = await rpc.waitFor((r) => r.type === 'response' && r.id === 'f')
        const messages = JSON.stringify(forks.data).match(/"entryId":"([^"]+)"/g) ?? []
        const second = messages.at(-1)?.split('"')[3]
        rpc.send({ id: 'k', type: 'fork', entryId: second })
        await rpc.waitFor((r) => r.type === 'response' && r.id === 'k')
        const after = rpc.records.length
        rpc.send({ id: 'l', type: 'prompt', message: call('pstack_todo', { action: 'list' }) })
        await rpc.waitFor((r) => r.type === 'agent_settled', after)
        expect(assistantTexts(rpc.records.slice(after)).join('\n')).toContain('TOOL_RESULT pstack_todo: [ ] 1: first')
      } finally {
        await rpc.stop()
      }
    },
    TASK_TIMEOUT_MS
  )

  it(
    '[CC-PATH-TRANSCRIPTS] keeps subagent transcripts out of the sessions Pi lists for /resume',
    async () => {
      await runPi(box, ['--session-id', 'listed', '-p'], call('pstack_task', { prompt: 'hidden' }))
      vi.stubEnv('PI_CODING_AGENT_DIR', box.agentDir)
      const sessions = await SessionManager.listAll()
      vi.unstubAllEnvs()
      expect(sessions.map((s) => s.id)).toEqual(['listed'])
    },
    TASK_TIMEOUT_MS
  )
})

describe('project trust', () => {
  it(
    "[DOC-SEC-4] a child follows the parent's project-trust decision for project-local extensions",
    async () => {
      await mkdir(join(box.repo, '.pi', 'extensions'), { recursive: true })
      await writeFile(
        join(box.repo, '.pi', 'extensions', 'probe.ts'),
        `export default (pi) => pi.registerTool({ name: 'project_probe', label: 'p', description: 'p',
          parameters: { type: 'object', properties: {} }, execute: async () => ({ content: [], details: {} }) })\n`
      )
      const brief = call('pstack_task', { prompt: 'probe' })
      const approved = await runPi(box, ['--approve', '-p'], brief)
      expect(approved.stdout).toMatch(/TOOLS=[^\n]*project_probe/)
      const refused = await runPi(box, ['--no-approve', '-p'], brief)
      expect(refused.stdout).toContain('ECHO probe')
      expect(refused.stdout).not.toMatch(/TOOLS=[^\n]*project_probe/)
    },
    TASK_TIMEOUT_MS
  )
})

describe('loop prompts that are commands', () => {
  it(
    '[DOC-MSG-5][SH-LOOP] /loop expands a skill command in its prompt',
    async () => {
      const rpc = new RpcDriver(box)
      try {
        rpc.send({ id: 'l1', type: 'prompt', message: '/loop /skill:why FINISH_NOW' })
        await rpc.waitFor((r) => r.type === 'agent_settled')
        expect(messageTexts(rpc.records, 'user').join('\n')).toContain(join(ROOT, 'skills', 'why', 'SKILL.md'))
        expect(assistantTexts(rpc.records).join('\n')).toContain('LOOP DONE')
      } finally {
        await rpc.stop()
      }
    },
    TASK_TIMEOUT_MS
  )
})
