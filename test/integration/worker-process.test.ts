import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'

import { runWorkerProcess, type WorkerRunOutcome } from '../../src/internal/worker-process.ts'

const reportLimitBytes = 65536
const diagnosticsLimitBytes = 16384
const unicodeReport = ['résumé ', '🍠', '\u2028next'].join('')
const ansiClearScreen = '\u001b'

function stopped(outcome: WorkerRunOutcome) {
  if (outcome.status !== 'stopped') throw new Error(`the worker ended ${outcome.status} instead of stopping`)
  return outcome
}

function failed(outcome: WorkerRunOutcome) {
  if (outcome.status !== 'failed') throw new Error(`the worker ended ${outcome.status} instead of failing`)
  return outcome
}

const event = (value: object) => `${JSON.stringify(value)}\n`
const final = (text: string, stopReason = 'stop') =>
  event({
    type: 'message_end',
    message: { role: 'assistant', stopReason, content: [{ type: 'text', text }] }
  })
const settled = event({ type: 'agent_settled', aborted: false })
const run = (script: string, options: Partial<Parameters<typeof runWorkerProcess>[0]> = {}) =>
  runWorkerProcess({
    bin: process.execPath,
    args: ['-e', script],
    cwd: process.cwd(),
    ...options
  })

test('coalesces safe tool and text activity before completion and decodes split UTF-8', async ({ signal }) => {
  const dir = await mkdtemp(join(tmpdir(), 'pstack-worker-probe-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const release = join(dir, 'release')
  const activity = Promise.withResolvers<{ tool: string | null; preview: string }>()
  const first = event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'café' } })
  const call = event({
    type: 'tool_execution_start',
    toolName: `read${ansiClearScreen}[2J`,
    args: { secret: 'hidden' }
  })
  const output = final(unicodeReport) + settled
  const promise = run(
    `const { existsSync } = require("node:fs");
		process.stdout.write(${JSON.stringify(first + call)});
		const wait = setInterval(() => {
			if (!existsSync(${JSON.stringify(release)})) return;
			clearInterval(wait);
			const bytes = Buffer.from(${JSON.stringify(output)});
			const split = bytes.indexOf(Buffer.from("🍠")) + 1;
			process.stdout.write(bytes.subarray(0, split));
			setTimeout(() => process.stdout.end(bytes.subarray(split)), 20);
		}, 10);`,
    {
      signal,
      onActivity: (value) => {
        if (value.tool) activity.resolve(value)
      }
    }
  )
  try {
    expect(await activity.promise).toStrictEqual({ tool: 'read', preview: 'café' })
  } finally {
    await writeFile(release, '')
  }
  const result = await promise
  expect(result.status).toBe('success')
  expect(result.report).toBe(unicodeReport)
})

test('a Benny delegate process does not inherit Slack or admission credentials', async () => {
  vi.stubEnv('PSTACK_BENNY_RUN', '1')
  vi.stubEnv('BENNY_SLACK_BOT_TOKEN', 'fixture')
  vi.stubEnv('SLACK_SIGNING_SECRET', 'fixture')
  vi.stubEnv('PSTACK_EVENT_SECRET', 'fixture')
  vi.stubEnv('PSTACK_TEST_PROVIDER_TOKEN', 'keep')
  const output = await run(`
    const names = ['BENNY_SLACK_BOT_TOKEN', 'SLACK_SIGNING_SECRET', 'PSTACK_EVENT_SECRET', 'PSTACK_TEST_PROVIDER_TOKEN'];
    const text = JSON.stringify(names.map((name) => name in process.env));
    process.stdout.write(JSON.stringify({ type: 'message_end', message: {
      role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }]
    } }) + '\\n');
    process.stdout.write(${JSON.stringify(settled)});
  `)
  expect(output.status).toBe('success')
  expect(JSON.parse(output.report)).toStrictEqual([false, false, false, true])
})

test('a settled worker cannot claim success when Pi reported a different model', async () => {
  const response = event({
    type: 'message_end',
    message: { role: 'assistant', provider: 'fixture', model: 'other', stopReason: 'stop', content: [] }
  })
  const script = `process.stdout.write(${JSON.stringify(response + settled)})`
  const wrong = await run(script, { expectedModel: 'fixture/selected' })
  expect(failed(wrong).reason).toMatch(/different model/)
  expect((await run(script, { expectedModel: 'fixture/other' })).status).toBe('success')
})

test('uses the latest final assistant message after retry', async () => {
  const stream = `${final('failed attempt', 'error')}${event({ type: 'agent_end', willRetry: true })}${event({ type: 'agent_start' })}${final('recovered')}${settled}`
  const result = await run(`process.stdout.write(${JSON.stringify(stream)});`)
  expect(result.status).toBe('success')
  expect(result.report).toBe('recovered')
})

test('preserves the report on a zero-exit terminal failure', async () => {
  for (const reason of ['error', 'length', 'aborted']) {
    const result = await run(`process.stdout.write(${JSON.stringify(final('partial', reason) + settled)});`)
    expect(result.status).toBe('failed')
    expect(result.report).toBe('partial')
  }
})

test('rejects missing settle, malformed, incomplete and oversized records', async () => {
  const startedAgain = event({ type: 'agent_start' })
  for (const stream of [final('partial'), final('stale') + startedAgain + settled, 'not json\n', '{"type":']) {
    const result = await run(`process.stdout.write(${JSON.stringify(stream)});`)
    expect(result.status).toBe('failed')
  }
  const oversized = await run("process.stdout.write('🍠'.repeat(1024 * 1024 + 1) + '\\n');")
  expect(oversized.status).toBe('failed')
  expect(failed(oversized).reason).toBe('oversized JSON record')
})

test('cancels a child', async () => {
  const controller = new AbortController()
  const ready = Promise.withResolvers<void>()
  const progress = event({ type: 'tool_execution_start', toolName: 'read' })
  const pending = run(`process.stdout.write(${JSON.stringify(progress)}); setInterval(() => {}, 1000);`, {
    signal: controller.signal,
    onActivity: () => ready.resolve()
  })
  await ready.promise
  controller.abort()
  const result = await pending
  expect(result.status).toBe('stopped')
  expect(stopped(result).reason).toBe('cancelled')
})

// Windows cannot ignore SIGTERM, so the escalation only exists on POSIX hosts.
if (process.platform !== 'win32')
  test('escalates cancellation when the child ignores TERM', async () => {
    const controller = new AbortController()
    const ready = Promise.withResolvers<void>()
    const progress = event({ type: 'tool_execution_start', toolName: 'read' })
    const pending = run(
      `process.on('SIGTERM', () => {}); process.stdout.write(${JSON.stringify(progress)}); setInterval(() => {}, 1000);`,
      {
        signal: controller.signal,
        onActivity: () => ready.resolve()
      }
    )
    await ready.promise
    controller.abort()
    expect((await pending).status).toBe('stopped')
  })

test('drains inherited pipes when the worker has exited', async () => {
  const stream = final('done') + settled
  const script = `const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit' }).unref(); process.stdout.write(${JSON.stringify(stream)});`
  const result = await run(script)
  expect(result.status).toBe('success')
  expect(result.report).toBe('done')
})

test('keeps draining an active inherited pipe after launcher exit', async () => {
  const stream = final('late report') + settled
  const writer = `process.send('ready', () => process.disconnect()); let n = 0; const timer = setInterval(() => { process.stderr.write('activity\\n'); if (++n === 15) { clearInterval(timer); process.stdout.write(${JSON.stringify(stream)}); } }, 100);`
  const launcher = `const { spawn } = require('node:child_process'); const child = spawn(process.execPath, ['-e', ${JSON.stringify(writer)}], { detached: process.platform === 'win32', stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }); child.once('message', () => process.exit(0));`
  const outcome = await run(launcher, { timeoutMs: 4000 })
  expect(outcome.status, JSON.stringify(outcome)).toBe('success')
  expect(outcome.report).toBe('late report')
})

test('preserves a cancelled child’s TERM cleanup output on POSIX', async () => {
  const controller = new AbortController()
  const ready = Promise.withResolvers<void>()
  const progress = event({ type: 'tool_execution_start', toolName: 'ready' })
  const script = `process.on('SIGTERM', () => setTimeout(() => { require('node:fs').writeSync(2, 'flushed'); process.exit(0) }, 1400)); process.stdout.write(${JSON.stringify(progress)}); setInterval(() => {}, 1000);`
  const pending = run(script, { signal: controller.signal, onActivity: () => ready.resolve() })
  await ready.promise
  controller.abort()
  const outcome = await pending
  expect(outcome.status).toBe('stopped')
  expect(outcome.diagnostics).toBe(process.platform === 'win32' ? '' : 'flushed')
})

test('does not start a worker with a pre-aborted signal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pstack-worker-probe-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const marker = join(dir, 'started')
  const result = await run(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started");`, {
    signal: AbortSignal.abort()
  })
  expect(result.status).toBe('stopped')
  await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' })
})

test('bounds retained reports and diagnostics', async () => {
  const output = final('data__') + settled
  const result = await run(`process.stderr.write("x".repeat(150000));
		process.stdout.write(${JSON.stringify(output)}.replace("data__", "y".repeat(150000)));`)
  expect(result.status).toBe('success')
  expect(result.report).toMatch(/Report truncated.+saved Pi session/)
  expect(result.report.length <= reportLimitBytes).toBeTruthy()
  expect(result.diagnostics.length > 0 && result.diagnostics.length <= diagnosticsLimitBytes).toBeTruthy()
})

test('reports startup failure and deadline', async () => {
  expect((await run('', { bin: '/no/such/worker' })).status).toBe('failed')
  const result = await run('setInterval(() => {}, 1000)', { timeoutMs: 30 })
  expect(result.status).toBe('stopped')
  expect(stopped(result).reason).toBe('timeout')
})

const assistantTurns = 2

const assistant = (text: string, usage?: object, stopReason = 'stop') =>
  event({
    type: 'message_end',
    message: { role: 'assistant', stopReason, content: [{ type: 'text', text }], ...(usage && { usage }) }
  })

test('sums each turn’s native usage and reports the latest context size', async () => {
  const stream =
    assistant('first', {
      input: 100,
      output: 10,
      cacheRead: 5,
      cacheWrite: 2,
      totalTokens: 117,
      cost: { input: 0.004, output: 0.006, cacheRead: 0, cacheWrite: 0, total: 0.01 }
    }) +
    assistant('second', {
      input: 50,
      output: 20,
      cacheRead: 7,
      cacheWrite: 0,
      totalTokens: 70,
      cost: { total: 0.02 }
    }) +
    settled
  const result = await run(`process.stdout.write(${JSON.stringify(stream)});`)
  expect(result.status).toBe('success')
  expect(result.usage).toStrictEqual({
    turns: 2,
    input: 150,
    output: 30,
    cacheRead: 12,
    cacheWrite: 2,
    cost: 0.03,
    missingCost: false,
    contextTokens: 70
  })
})

test('reports a zero cost the provider sent and keeps unknown usage unknown', async () => {
  const reported = { input: 3, totalTokens: 3, cost: { total: 0 } }
  const zero = await run(`process.stdout.write(${JSON.stringify(assistant('free', reported) + settled)});`)
  expect(zero.usage.cost).toBe(reported.cost.total)
  expect(zero.usage.contextTokens).toBe(reported.totalTokens)

  const absent = await run(`process.stdout.write(${JSON.stringify(assistant('no usage') + settled)});`)
  expect(absent.status).toBe('success')
  expect(absent.usage).toStrictEqual({
    missingCost: true,
    turns: 1,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: null,
    contextTokens: null
  })
})

test('ignores invalid usage without changing the exit status', async () => {
  const invalid = { input: 'many', output: -5, cacheRead: null, totalTokens: 'lots', cost: { total: 'free' } }
  const result = await run(`process.stdout.write(${JSON.stringify(assistant('odd', invalid) + settled)});`)
  expect(result.status).toBe('success')
  expect(result.report).toBe('odd')
  expect(result.usage).toStrictEqual({
    missingCost: true,
    turns: 1,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: null,
    contextTokens: null
  })
})

test('keeps the usage a failed worker already spent', async () => {
  const working = { input: 40, output: 5, totalTokens: 45, cost: { total: 0.5 } }
  const gaveUp = { input: 10, output: 1, totalTokens: 11, cost: { total: 0.25 } }
  const stream = assistant('working', working) + assistant('gave up', gaveUp, 'error') + settled
  const result = await run(`process.stdout.write(${JSON.stringify(stream)});`)
  expect(result.status).toBe('failed')
  expect(result.usage.turns).toBe(assistantTurns)
  expect(result.usage.input).toBe(working.input + gaveUp.input)
  expect(result.usage.cost).toBe(working.cost.total + gaveUp.cost.total)
  expect(result.usage.contextTokens).toBe(gaveUp.totalTokens)
})

test('counts each attempt as a turn', async () => {
  const failedAttempt = { input: 100, totalTokens: 100 }
  const recovered = { input: 20, totalTokens: 120 }
  const stream =
    assistant('failed attempt', failedAttempt, 'error') +
    event({ type: 'agent_end', willRetry: true }) +
    event({ type: 'agent_start' }) +
    assistant('recovered', recovered) +
    settled
  const result = await run(`process.stdout.write(${JSON.stringify(stream)});`)
  expect(result.status).toBe('success')
  expect(result.usage.turns).toBe(assistantTurns)
  expect(result.usage.input).toBe(failedAttempt.input + recovered.input)
  expect(result.usage.contextTokens).toBe(recovered.totalTokens)
})

test('rejects a worker whose effective thinking level diverges from the selected policy', async () => {
  const wrongLive = event({ type: 'thinking_level_changed', level: 'low' }) + assistant('ok') + settled
  const live = await run(`process.stdout.write(${JSON.stringify(wrongLive)});`, { expectedThinking: 'high' })
  expect(live).toMatchObject({
    status: 'failed',
    reason: 'Pi reported a different thinking level than the worker selection'
  })

  const wrongEntry =
    event({ type: 'entry_appended', entry: { type: 'thinking_level_change', thinkingLevel: 'medium' } }) +
    assistant('ok') +
    settled
  const entry = await run(`process.stdout.write(${JSON.stringify(wrongEntry)});`, { expectedThinking: 'high' })
  expect(entry).toMatchObject({
    status: 'failed',
    reason: 'Pi reported a different thinking level than the worker selection'
  })

  const matching = event({ type: 'thinking_level_changed', level: 'high' }) + assistant('ok') + settled
  const ok = await run(`process.stdout.write(${JSON.stringify(matching)});`, { expectedThinking: 'high' })
  expect(ok.status).toBe('success')
})

if (process.platform !== 'win32')
  test('fails fast when stdin input is passed to a guarded worker', async () => {
    await expect(run('', { lease: { dir: tmpdir(), id: 'worker-1' }, input: 'stdin payload' })).rejects.toThrow(
      'guarded worker processes do not accept stdin input'
    )
  })

test('surfaces synchronous spawn errors in reason and diagnostics', async () => {
  const invalid = await run('', { cwd: `${process.cwd()}\0bad` })
  expect(failed(invalid).reason).toMatch(/^could not start worker: .+/)
  expect(invalid.diagnostics).not.toBe('')
})
