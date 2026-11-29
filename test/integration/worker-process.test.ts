import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test } from 'vitest'

import { runWorkerProcess, type WorkerRunOutcome } from '../../src/worker-process.ts'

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
