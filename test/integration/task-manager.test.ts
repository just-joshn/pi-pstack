import { execFileSync } from 'node:child_process'
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createExtensionHarness, type ExtensionHarness, extractFirstText, extractTaskId } from '../helpers/mock-pi.ts'

// A fake `pi` that honours the child contract pstack relies on: --session-dir/--session-id create the session file,
// the brief arrives on stdin, and the final answer is a JSONL message_end with usage.
const FAKE_PI = `#!/usr/bin/env node
const fs = require('node:fs'); const path = require('node:path')
const args = process.argv.slice(2)
const at = (flag) => args[args.indexOf(flag) + 1]
let brief = ''
process.stdin.on('data', (c) => { brief += c })
process.stdin.on('end', () => {
  fs.mkdirSync(at('--session-dir'), { recursive: true })
  fs.writeFileSync(path.join(at('--session-dir'), '2026_' + at('--session-id') + '.jsonl'), '{}\\n')
  if (brief.includes('FAIL_ME')) { process.stderr.write('simulated failure\\n'); process.exit(1) }
  if (brief.includes('TOUCH')) fs.writeFileSync(path.join(process.cwd(), 'touched.txt'), 'x')
  if (brief.includes('SLEEP_ME')) { setTimeout(() => process.exit(0), 30000); return }
  if (brief.includes('NO_END')) process.exit(0)
  const stopReason = brief.includes('ERROR_STOP') ? 'error' : 'stop'
  const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, cost: { total: 0.01 } }
  const message = { role: 'assistant', provider: 'anthropic', model: 'claude-opus-5-5', usage, stopReason,
    errorMessage: stopReason === 'error' ? 'provider exploded' : undefined,
    content: [{ type: 'text', text: 'ARGS:' + JSON.stringify(args) + ' BRIEF:' + brief }] }
  process.stdout.write(JSON.stringify({ type: 'message_end', message }) + '\\n')
})
`
const TIMEOUT_TEST_MS = 30_000
const MAX_RUNNING = 8
const EXECUTABLE_MODE = 0o755
let dir: string
let agentDir: string
let h: ExtensionHarness

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pstack-task-int-'))
  agentDir = await mkdtemp(join(tmpdir(), 'pstack-task-agent-'))
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir)
  const bin = join(dir, 'fake-pi.cjs')
  await writeFile(bin, FAKE_PI)
  await chmod(bin, EXECUTABLE_MODE)
  vi.stubEnv('PI_PSTACK_PI_BIN', bin)
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync('git', ['-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '--allow-empty', '-m', 'i'], { cwd: dir })
  h = createExtensionHarness(dir)
})

afterEach(async () => {
  await h.emit('session_shutdown', {}, h.makeCtx())
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
  await rm(agentDir, { recursive: true, force: true })
})

function run(
  params: Record<string, unknown>,
  options: Parameters<ExtensionHarness['makeCtx']>[0] = {},
  signal?: AbortSignal
) {
  return h.tools.get('pstack_task')?.execute('t', params, signal, undefined, h.makeCtx(options))
}

function status(params: Record<string, unknown>, signal?: AbortSignal) {
  return h.tools.get('pstack_task_status')?.execute('s', params, signal, undefined, h.makeCtx())
}

describe('pstack_task with a protocol-faithful fake child', () => {
  it('[CC-TOOL-TASK][CC-MOD-INHERIT] passes the parent model, records usage and the task, and stores transcripts beside the parent', async () => {
    const parent = join(dir, 'sessions', '2026_parent.jsonl')
    const text = extractFirstText(await run({ prompt: 'hello' }, { sessionFile: parent }))
    expect(text).toContain('"--model","anthropic/claude-opus-5-5","--thinking","medium"')
    expect(text).toContain(`session: ${join(dir, 'sessions', '2026_parent', 'subagents')}`)
    expect(h.usages).toEqual([expect.objectContaining({ kind: 'subagent', model: 'claude-opus-5-5' })])
    expect(h.entries.at(-1)).toMatchObject({
      customType: 'pstack:task',
      data: { status: 'completed', agent: 'general' }
    })
  })

  it('[CC-SUB-RESUME] resumes from a record restored on session_start by forking its transcript', async () => {
    const first = await run({ prompt: 'one' })
    const id = extractTaskId(first)
    const restored = createExtensionHarness(dir)
    restored.entries.push(...h.entries)
    await restored.emit('session_start', { reason: 'reload' }, restored.makeCtx())
    const resumed = await restored.tools
      .get('pstack_task')
      ?.execute('r', { prompt: 'two', resume: id }, undefined, undefined, restored.makeCtx())
    expect(extractFirstText(resumed)).toMatch(/"--fork","[^"]+_[0-9a-f]{12}\.jsonl"/)
    await expect(run({ prompt: 'x', resume: 'missing' })).rejects.toThrow(/Unknown taskId to resume: missing/)
    await restored.emit('session_shutdown', {}, restored.makeCtx())
  })

  it('[CC-SUB-BACKGROUND] backgrounds per agent default, notifies on completion, and supports wait, get, and list', async () => {
    const started = await run({ prompt: 'bg', agent: 'poteto-agent' }, { mode: 'rpc' })
    expect(extractFirstText(started)).toMatch(/Started background task [0-9a-f]{12} \(poteto-agent\)/)
    const id = extractTaskId(started)
    expect(extractFirstText(await status({ action: 'wait', taskId: id }))).toContain('status: completed')
    expect(h.customMessages.at(-1)).toMatchObject({
      message: { customType: 'pstack:task-done', details: { taskId: id, status: 'completed' } },
      options: { triggerTurn: true, deliverAs: 'followUp' }
    })
    expect(extractFirstText(await status({ action: 'get', taskId: id }))).toContain('BRIEF:Read ')
    expect(extractFirstText(await status({ action: 'list' }))).toContain(`${id} [completed] (poteto-agent)`)
    await expect(status({ action: 'get', taskId: 'nope' })).rejects.toThrow(/Task not found/)
  })
})

describe('pstack_task failure and abort handling', () => {
  it(
    '[CC-TOOL-TASK] reports failures, error stops, timeouts, and spawn errors as errors',
    async () => {
      await expect(run({ prompt: 'FAIL_ME' })).rejects.toThrow(/simulated failure/)
      await expect(run({ prompt: 'ERROR_STOP' })).rejects.toThrow(/provider exploded/)
      await expect(run({ prompt: 'SLEEP_ME', timeoutSeconds: 1 })).rejects.toThrow(/status: failed[\s\S]*Timed out/)
      vi.stubEnv('PI_PSTACK_PI_BIN', join(dir, 'missing-pi'))
      await expect(run({ prompt: 'hi' })).rejects.toThrow(/Failed to start the subagent/)
    },
    TIMEOUT_TEST_MS
  )

  it(
    '[CC-TOOL-TASK] stops on stop, on the tool abort signal, and on session shutdown',
    async () => {
      const bg = await run({ prompt: 'SLEEP_ME', background: true })
      const id = extractTaskId(bg)
      await expect(run({ prompt: 'x', resume: id })).rejects.toThrow(/still running/)
      const waitAbort = new AbortController()
      waitAbort.abort()
      expect(extractFirstText(await status({ action: 'wait', taskId: id }, waitAbort.signal))).toContain(
        'status: running'
      )
      expect(extractFirstText(await status({ action: 'stop', taskId: id }))).toContain('status: aborted')
      const pre = new AbortController()
      pre.abort()
      expect(extractFirstText(await run({ prompt: 'SLEEP_ME' }, {}, pre.signal))).toContain('status: aborted')
      const pending = await run({ prompt: 'SLEEP_ME', background: true })
      await h.emit('session_shutdown', {}, h.makeCtx())
      expect(extractFirstText(await status({ action: 'get', taskId: extractTaskId(pending) }))).toContain(
        'status: aborted'
      )
      await expect(run({ prompt: 'late' })).rejects.toThrow(/shutting down/)
    },
    TIMEOUT_TEST_MS
  )

  it('[CC-SUB-CLOUD] removes a pristine worktree with its branch and rejects unsafe base refs', async () => {
    const first = await run({ prompt: 'wt', isolation: 'worktree' })
    expect(extractFirstText(first)).toContain('worktree: removed (no changes)')
    const branches = execFileSync('git', ['branch', '--list', 'pstack/*'], { cwd: dir, encoding: 'utf8' })
    expect(branches.trim()).toBe('')
    await expect(run({ prompt: 'x', isolation: 'worktree', baseBranch: '--evil' })).rejects.toThrow(/Invalid git ref/)
    expect((await readdir(dir)).sort()).toEqual(['.git', 'fake-pi.cjs'])
  })
})

describe('pstack_task concurrency and ownership', () => {
  it('[CC-TOOL-TASK] admits at most eight running tasks even when calls arrive together', async () => {
    const calls = Array.from({ length: MAX_RUNNING + 1 }, () => run({ prompt: 'SLEEP_ME', background: true }))
    const outcomes = await Promise.allSettled(calls)
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(MAX_RUNNING)
    const rejected = outcomes.find((o) => o.status === 'rejected')
    expect(rejected?.status === 'rejected' ? String(rejected.reason) : '').toMatch(/8 tasks are already running/)
  })

  it('[CC-SUB-CLOUD] runs parallel worktree tasks on separate branches', async () => {
    const [a, b] = await Promise.all([
      run({ prompt: 'a', isolation: 'worktree' }),
      run({ prompt: 'b', isolation: 'worktree' })
    ])
    expect(extractFirstText(a)).toContain('worktree: removed (no changes)')
    expect(extractFirstText(b)).toContain('worktree: removed (no changes)')
    expect(extractTaskId(a)).not.toBe(extractTaskId(b))
  })

  it('[CC-SUB-RESUME] refuses a second live task in a kept worktree', async () => {
    const first = extractFirstText(await run({ prompt: 'TOUCH', isolation: 'worktree' }))
    expect(first).toMatch(/branch: pstack\/[0-9a-f]{12}/)
    const id = first.match(/taskId: (\w+)/)?.[1] ?? ''
    await run({ prompt: 'SLEEP_ME', resume: id, background: true })
    await expect(run({ prompt: 'again', resume: id })).rejects.toThrow(/is already working in/)
  })

  it('[CC-TOOL-TASK] fails a clean exit with no final message, and a task whose result cannot be recorded', async () => {
    await expect(run({ prompt: 'NO_END' })).rejects.toThrow(/exited without a final message/)
    const id = extractTaskId(await run({ prompt: 'SLEEP_ME', background: true }))
    Object.freeze(h.entries)
    expect(extractFirstText(await status({ action: 'stop', taskId: id }))).toContain('Failed while finishing the task')
  })
})

describe('pstack_task resume defaults', () => {
  it('[CC-SUB-RESUME][CC-SUB-READONLY] a resumed task keeps read-only mode and isolation unless overridden', async () => {
    const readonlyTask = extractTaskId(await run({ prompt: 'ro', readonly: true }))
    const resumed = extractFirstText(await run({ prompt: 'again', resume: readonlyTask }))
    expect(resumed).toContain('"--tools","read,grep,find,ls,bash"')
    const writable = extractFirstText(await run({ prompt: 'again', resume: readonlyTask, readonly: false }))
    expect(writable).not.toContain('"--tools"')
    const isolatedTask = extractTaskId(await run({ prompt: 'iso', isolation: 'worktree' }))
    const again = extractFirstText(await run({ prompt: 'again', resume: isolatedTask }))
    expect(again).toContain('worktree: removed (no changes)')
  })

  it('[CC-SUB-RESUME] lets only one of two simultaneous resumes into a kept worktree', async () => {
    const first = extractFirstText(await run({ prompt: 'TOUCH', isolation: 'worktree' }))
    const id = first.match(/taskId: (\w+)/)?.[1] ?? ''
    const outcomes = await Promise.allSettled([
      run({ prompt: 'SLEEP_ME', resume: id, background: true }),
      run({ prompt: 'SLEEP_ME', resume: id, background: true })
    ])
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1)
    const rejected = outcomes.find((o) => o.status === 'rejected')
    expect(rejected?.status === 'rejected' ? String(rejected.reason) : '').toMatch(/already working in/)
  })
})
