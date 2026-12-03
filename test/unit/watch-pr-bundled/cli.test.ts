import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  armDeadlineWatch,
  type CliRuntime,
  finishOnDeadline,
  main,
  parseArgs,
  realRuntime,
  timeoutVerdict,
  type WatchDeadline,
  watchDeadline
} from '../../../skills/poteto-mode/scripts/watch-pr/cli.ts'
import { GhGitHubReader, WatcherQueryError } from '../../../skills/poteto-mode/scripts/watch-pr/github.ts'
import { verdictFactory, type WatchClock } from '../../../skills/poteto-mode/scripts/watch-pr/policy.ts'
import { fakeReader, passingCheck } from './fakes.test-helper.ts'
import { renderJson, renderPretty } from '../../../skills/poteto-mode/scripts/watch-pr/render.ts'
import type { GitHubReader, Repository, WatcherVerdict } from '../../../skills/poteto-mode/scripts/watch-pr/types.ts'
import { parsePrNumber } from '../../../skills/poteto-mode/scripts/watch-pr/types.ts'

const silentIo = { stdout: () => undefined, stderr: () => undefined }
const defaultIntervalSeconds = 60
const defaultSweepIntervalSeconds = 300
const defaultMaxQueryErrors = 5
const stackPrBottom = 10
const stackPrMiddle = 11
const stackPrTop = 12
const stackNumbers = [stackPrBottom, stackPrMiddle, stackPrTop]
const queuedIntervalSeconds = 2.5
const queuedSweepSeconds = 30
const queuedMaxQueryErrors = 3
const usageExitCode = 64
const deadlineExitCode = 5
const hiddenRefusalExitCode = 4
const runnerTimeoutMilliseconds = 4500
const expiredDeadlineSeconds = 5
const pastDeadlineSecond = 10
const scheduledDeadlineSeconds = 60
const oneMinuteMilliseconds = 60_000
const statusQueryExitCode = 7
const overMaxTimerSeconds = 2_200_000
const overflowProbeMilliseconds = 20

interface ChildEvent {
  readonly kind?: string
  readonly sequence?: number
  readonly exitCode?: number
  readonly mode?: string
  readonly reason?: { readonly kind?: string }
}

function errorCode(error: unknown): string | null {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : null
}

function isChildEvent(value: unknown): value is ChildEvent {
  return typeof value === 'object' && value !== null
}

function parseChildEvent(line: string): ChildEvent {
  const value: unknown = JSON.parse(line)
  if (!isChildEvent(value)) throw new Error(`child event was not an object: ${line}`)
  return value
}

function fixedClock(now: number): WatchClock {
  return {
    now: () => now,
    observedAt: () => '2026-07-26T00:00:00.000Z',
    sleep: async () => undefined
  }
}

function mutableClock(): { readonly clock: WatchClock; set(now: number): void } {
  let now = 0
  return {
    clock: {
      now: () => now,
      observedAt: () => '2026-07-26T00:00:00.000Z',
      sleep: async () => undefined
    },
    set: (value) => {
      now = value
    }
  }
}

function testRuntime(reader: GitHubReader): {
  readonly runtime: CliRuntime
  readonly stdout: string[]
  readonly stderr: string[]
} {
  const stdout: string[] = []
  const stderr: string[] = []
  return {
    stdout,
    stderr,
    runtime: {
      reader,
      clock: {
        now: () => 0,
        observedAt: () => '2026-07-26T00:00:00.000Z',
        async sleep() {
          throw new Error('test unexpectedly slept')
        }
      },
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value)
    }
  }
}

describe('parseArgs', () => {
  it('uses the specified defaults', () => {
    expect(parseArgs([], silentIo)).toMatchObject({
      owner: null,
      repo: null,
      pr: null,
      mode: 'single',
      stackPrs: [],
      statusOnly: false,
      pretty: false,
      polling: {
        interval: defaultIntervalSeconds,
        sweepInterval: defaultSweepIntervalSeconds,
        timeout: 0,
        maxQueryErrors: defaultMaxQueryErrors,
        allowDraft: false
      }
    })
  })

  it('parses a frozen queued stack bottom-to-top', () => {
    const parsed = parseArgs(
      [
        '--queued-stack',
        '--stack-prs',
        '#10, 11,#12',
        '--interval',
        '2.5',
        '--sweep-interval',
        '30',
        '--timeout',
        '0',
        '--max-query-errors',
        '3',
        '--allow-draft',
        '--pretty'
      ],
      silentIo
    )
    expect(parsed.mode).toBe('queued-stack')
    expect(parsed.stackPrs.map(Number)).toEqual(stackNumbers)
    expect(parsed.polling).toEqual({
      interval: queuedIntervalSeconds,
      sweepInterval: queuedSweepSeconds,
      timeout: 0,
      maxQueryErrors: queuedMaxQueryErrors,
      allowDraft: true
    })
    expect(parsed.pretty).toBe(true)
  })
})

describe('usage errors', () => {
  it('rejects every invalid mode and numeric shape as usage', async () => {
    const invalid = [
      ['--unknown'],
      ['--interval', '0'],
      ['--sweep-interval', '-1'],
      ['--timeout', '-1'],
      ['--max-query-errors', '1.5'],
      ['--stack', '--queued-stack'],
      ['--pr', 'abc'],
      ['--stack-prs', '1,2'],
      ['--queued-stack', '--stack-prs', '1,1'],
      ['--owner', 'owner/repo'],
      ['--owner', '../evil'],
      ['--owner', 'bad name'],
      ['--owner', '.'],
      ['--owner', '..'],
      ['--repo', 'a/b'],
      ['--repo', 'bad@repo']
    ]
    for (const argv of invalid) {
      const harness = testRuntime(fakeReader())
      expect(await main(argv, harness.runtime)).toBe(usageExitCode)
      expect(harness.stdout).toEqual([])
      expect(harness.stderr.join('')).toContain('error:')
    }
  })
})

describe('rendering', () => {
  const context = {
    owner: 'owner',
    repo: 'repo',
    number: parsePrNumber(1)
  }
  const status = {
    schemaVersion: 1,
    sequence: 1,
    observedAt: '2026-07-26T00:00:00.000Z',
    mode: 'single',
    kind: 'STATUS',
    terminal: true,
    exitCode: 0,
    reason: 'status-only',
    rows: [
      {
        kind: 'merged',
        context,
        facts: {
          context,
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          reviewDecision: 'APPROVED',
          headRefOid: 'head',
          headRefName: 'feature',
          baseRefName: 'main',
          state: 'MERGED',
          mergedAt: 'now',
          isDraft: false
        }
      }
    ]
  } satisfies WatcherVerdict

  it('emits compact valid JSON by default', () => {
    const rendered = renderJson(status)
    expect(rendered.endsWith('\n')).toBe(true)
    expect(JSON.parse(rendered)).toEqual(status)
  })

  it('renders the Markdown table from the same verdict only', () => {
    const rendered = renderPretty(status)
    expect(rendered).toContain('| PR | CI | Review | Merge |')
    expect(rendered).toContain('| [#1](https://github.com/owner/repo/pull/1) | \u2014 | \u2014 | ✅ merged |')
  })
})

describe('CLI deadline', () => {
  for (const [mode, flags, kinds] of [
    ['single', [], ['TIMEOUT']],
    ['discovery', ['--stack'], ['TIMEOUT']],
    ['queued-stack', ['--queued-stack', '--stack-prs', '1'], ['QUEUE', 'TIMEOUT']]
  ] as const) {
    it(`stops an in-flight ${mode} query`, () => {
      const directory = mkdtempSync(join(tmpdir(), 'watch-deadline-'))
      const pidFile = join(directory, 'pid')
      try {
        if (process.platform === 'win32') copyFileSync(process.execPath, join(directory, 'gh.exe'))
        else symlinkSync(process.execPath, join(directory, 'gh'))
        writeFileSync(join(directory, 'package.json'), '{"type":"commonjs"}')
        writeFileSync(join(directory, 'pr'), 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 30_000);')
        const args = ['--owner', 'owner', '--repo', 'repo', '--pr', '1', '--timeout', '1.5', ...flags]
        const cliModuleUrl = new URL('../../../skills/poteto-mode/scripts/watch-pr/cli.ts', import.meta.url).href
        writeFileSync(
          join(directory, 'runner.mjs'),
          `import { ChildProcess } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { main } from ${JSON.stringify(cliModuleUrl)}
const emit = ChildProcess.prototype.emit
ChildProcess.prototype.emit = function (event, ...args) {
  if (event === 'spawn') writeFileSync('pid', String(this.pid))
  return emit.call(this, event, ...args)
}
process.exitCode = await main(${JSON.stringify(args)})
`
        )
        const child = spawnSync(process.execPath, [join(directory, 'runner.mjs')], {
          cwd: directory,
          encoding: 'utf8',
          timeout: runnerTimeoutMilliseconds,
          env: Object.fromEntries([
            ['PATH', directory],
            ['SystemRoot', process.env.SystemRoot]
          ])
        })
        expect(child.error).toBeUndefined()
        expect(child.status).toBe(deadlineExitCode)
        const events = child.stdout.trim().split('\n').map(parseChildEvent)
        expect(events.map((event) => event.kind)).toEqual([...kinds])
        expect(events.map((event) => event.sequence)).toEqual(kinds.map((_, i) => i + 1))
        expect(events.at(-1)).toMatchObject({ exitCode: deadlineExitCode, reason: { kind: 'status-unavailable' } })
        const pid = Number(readFileSync(pidFile, 'utf8'))
        expect(() => process.kill(pid, 0)).toThrow()
      } finally {
        let killFailure: unknown = null
        if (existsSync(pidFile)) {
          const pid = Number(readFileSync(pidFile, 'utf8'))
          try {
            process.kill(pid, 'SIGKILL')
          } catch (error) {
            killFailure = error
          }
        }
        expect(errorCode(killFailure) ?? 'ESRCH').toBe('ESRCH')
        rmSync(directory, { recursive: true, force: true })
      }
    })
  }
})

describe('main', () => {
  it('returns EX_USAGE 64 and writes usage errors only to stderr', async () => {
    const harness = testRuntime(fakeReader())
    expect(await main(['--interval', '0'], harness.runtime)).toBe(usageExitCode)
    expect(harness.stdout).toEqual([])
    expect(harness.stderr.join('')).toContain("option '--interval <seconds>' argument '0' is invalid")
  })

  it('bypasses the queue machine for queued-stack status-only', async () => {
    const reader = fakeReader()
    const harness = testRuntime(reader)
    const code = await main(
      ['--owner', 'owner', '--repo', 'repo', '--queued-stack', '--stack-prs', '1', '--status-only'],
      harness.runtime
    )
    expect(code).toBe(0)
    expect(harness.stdout).toHaveLength(1)
    const verdict: unknown = JSON.parse(harness.stdout.join(''))
    expect(verdict).toMatchObject({
      kind: 'STATUS',
      terminal: true,
      exitCode: 0,
      mode: 'queued-stack'
    })
    expect(harness.stdout[0]).not.toContain('"kind":"QUEUE"')
  })

  it('returns exit 4 for a hidden GitHub-side CI refusal', async () => {
    const reader = fakeReader({
      facts: { mergeStateStatus: 'BLOCKED' },
      fastPath: { kind: 'checks', checks: [passingCheck()] },
      commitRollups: [{ oid: 'head', state: 'FAILURE' }]
    })
    const harness = testRuntime(reader)
    const code = await main(['--owner', 'owner', '--repo', 'repo', '--pr', '1'], harness.runtime)
    expect(code).toBe(hiddenRefusalExitCode)
    expect(harness.stdout).toHaveLength(1)
    expect(JSON.parse(harness.stdout.join(''))).toMatchObject({
      kind: 'BLOCKER',
      exitCode: hiddenRefusalExitCode,
      blocker: {
        kind: 'failing-checks',
        ci: { kind: 'ci-github-rejected' }
      }
    })
  })
})

describe('watch modes', () => {
  it('renders a pretty status table for a state-only run', async () => {
    const harness = testRuntime(fakeReader())
    const code = await main(
      ['--owner', 'owner', '--repo', 'repo', '--pr', '1', '--status-only', '--pretty'],
      harness.runtime
    )
    expect(code).toBe(0)
    expect(harness.stdout.join('')).toContain('| PR | CI | Review | Merge |')
  })

  it('discovers and watches the connected stack', async () => {
    const harness = testRuntime(fakeReader())
    const code = await main(['--owner', 'owner', '--repo', 'repo', '--pr', '1', '--stack'], harness.runtime)
    expect(code).toBe(0)
    const events = harness.stdout.map(parseChildEvent)
    expect(events[0]).toMatchObject({ kind: 'STATUS', mode: 'stack' })
    expect(events.at(-1)).toMatchObject({ kind: 'READY', mode: 'stack' })
  })
})

describe('help and usage', () => {
  it('builds the real runtime when none is supplied', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    expect(await main(['--help'])).toBe(0)
    expect(stdout).toHaveBeenCalled()
  })

  it('shows help without touching the reader', async () => {
    const reader = fakeReader()
    const harness = testRuntime(reader)
    expect(await main(['--help'], harness.runtime)).toBe(0)
    expect(harness.stdout.join('')).toContain('JSON (NDJSON while polling)')
    expect(reader.calls).toEqual([])
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('runtime helpers', () => {
  it('wires the process streams and clock into the real runtime', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const runtime = realRuntime()
    expect(runtime.reader).toBeInstanceOf(GhGitHubReader)
    expect(Number.isFinite(runtime.clock.now())).toBe(true)
    expect(runtime.clock.observedAt()).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    runtime.stdout('out')
    runtime.stderr('err')
    await runtime.clock.sleep(0)
    expect(stdout).toHaveBeenCalledWith('out')
    expect(stderr).toHaveBeenCalledWith('err')
  })

  it('aborts realRuntime sleep with the signal reason and avoids 32-bit timer overflow', async () => {
    const controller = new AbortController()
    const deadline = new Error('watch deadline expired')
    const abortRuntime = realRuntime(controller.signal)
    const pendingAbort = abortRuntime.clock.sleep(scheduledDeadlineSeconds)
    controller.abort(deadline)
    await expect(pendingAbort).rejects.toBe(deadline)

    const longController = new AbortController()
    const longDeadline = new Error('long sleep aborted')
    const longRuntime = realRuntime(longController.signal)
    const warning = vi.spyOn(process, 'emitWarning')
    const longSleep = longRuntime.clock.sleep(overMaxTimerSeconds)
    await new Promise((resolve) => setTimeout(resolve, overflowProbeMilliseconds))
    longController.abort(longDeadline)
    await expect(longSleep).rejects.toBe(longDeadline)
    expect(warning).not.toHaveBeenCalled()
  })
})

describe('deadline expiry', () => {
  it('expires a deadline that already passed', () => {
    let expiries = 0
    const deadline = watchDeadline({
      clock: fixedClock(pastDeadlineSecond),
      timeoutSeconds: expiredDeadlineSeconds,
      startedAt: 0,
      expire: () => {
        expiries += 1
      }
    })
    deadline.arm()
    expect(expiries).toBe(1)
  })
})

describe('deadline scheduling', () => {
  it('arms the remaining deadline and stops a pending timer', () => {
    vi.useFakeTimers()
    const clock = mutableClock()
    let expiries = 0
    const deadline = watchDeadline({
      clock: clock.clock,
      timeoutSeconds: scheduledDeadlineSeconds,
      startedAt: 0,
      expire: () => {
        expiries += 1
      }
    })
    deadline.arm()
    clock.set(scheduledDeadlineSeconds)
    vi.advanceTimersByTime(oneMinuteMilliseconds)
    expect(expiries).toBe(1)

    const stopped = watchDeadline({
      clock: clock.clock,
      timeoutSeconds: scheduledDeadlineSeconds,
      startedAt: scheduledDeadlineSeconds,
      expire: () => {
        expiries += 1
      }
    })
    stopped.arm()
    stopped.stop()
    clock.set(scheduledDeadlineSeconds * 2)
    vi.advanceTimersByTime(oneMinuteMilliseconds)
    expect(expiries).toBe(1)
  })
})

describe('deadline verdicts', () => {
  it('renders a single deadline timeout verdict', () => {
    const stamp = verdictFactory(fixedClock(0), 'single')
    const verdict = timeoutVerdict(stamp)
    expect(verdict).toMatchObject({
      kind: 'TIMEOUT',
      terminal: true,
      exitCode: deadlineExitCode,
      reason: {
        kind: 'status-unavailable',
        failure: { kind: 'command-exit', detail: 'watch deadline expired' }
      }
    })
    expect(verdict.sequence).toBe(1)
  })
})

describe('unrecoverable context queries', () => {
  it('reports a status-query blocker instead of polling', async () => {
    const reader = {
      ...fakeReader(),
      async originRepo(): Promise<Repository | null> {
        throw new WatcherQueryError({
          kind: 'command-exit',
          retryable: true,
          code: 1,
          detail: 'gh missing'
        })
      }
    }
    const harness = testRuntime(reader)
    expect(await main(['--pr', '1'], harness.runtime)).toBe(statusQueryExitCode)
    expect(harness.stdout).toHaveLength(1)
    expect(JSON.parse(harness.stdout.join(''))).toMatchObject({
      kind: 'BLOCKER',
      exitCode: statusQueryExitCode,
      blocker: { kind: 'status-query', failures: 1 }
    })
  })
})

describe('deadline ownership', () => {
  it('arms only a positive timeout on the runtime main owns', () => {
    let armed = 0
    const timer: WatchDeadline = {
      arm: () => {
        armed += 1
      },
      stop: () => undefined
    }
    const runtime = testRuntime(fakeReader()).runtime
    armDeadlineWatch(runtime, 0, timer)
    armDeadlineWatch(runtime, scheduledDeadlineSeconds, timer)
    armDeadlineWatch(undefined, 0, timer)
    expect(armed).toBe(0)
    armDeadlineWatch(undefined, scheduledDeadlineSeconds, timer)
    expect(armed).toBe(1)
  })

  it('turns the owned deadline into a timeout verdict', () => {
    const stamp = verdictFactory(fixedClock(0), 'single')
    const deadline = new Error('watch deadline expired')
    const emitted: WatcherVerdict[] = []
    const exitCode = finishOnDeadline(deadline, deadline, stamp, (verdict) => {
      emitted.push(verdict)
    })
    expect(exitCode).toBe(deadlineExitCode)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({ kind: 'TIMEOUT', exitCode: deadlineExitCode })
    expect(() => finishOnDeadline(new Error('other'), deadline, stamp, () => undefined)).toThrow('other')
  })
})
