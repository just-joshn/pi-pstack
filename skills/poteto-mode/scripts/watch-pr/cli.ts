import { setTimeout as delay } from 'node:timers/promises'
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander'
import { discoverStack, GhGitHubReader, resolveContext, WatcherQueryError } from './github.ts'
import {
  runQueued,
  runSimple,
  type RunDependencies,
  statusQueryVerdict,
  verdictFactory,
  type VerdictStamp,
  type WatchClock
} from './policy.ts'
import { renderJson, renderPretty } from './render.ts'
import type * as T from './types.ts'
import { exitCodeTimedOut, nonEmpty, parsePrNumber } from './types.ts'
const defaultIntervalSeconds = 60
const defaultSweepIntervalSeconds = 300
const defaultMaxQueryErrors = 5
const millisecondsPerSecond = 1_000
const maxTimerDelayMilliseconds = 2_147_483_647
const usageErrorExitCode = 64
const githubIdentifierPattern = /^[A-Za-z0-9._-]+$/
export interface CliOptions {
  readonly owner: string | null
  readonly repo: string | null
  readonly pr: T.PrNumber | null
  readonly mode: T.WatchMode
  readonly stackPrs: readonly T.PrNumber[]
  readonly statusOnly: boolean
  readonly pretty: boolean
  readonly polling: T.PollingOptions
}
function positiveNumber(value: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed <= 0) throw new InvalidArgumentError('must be greater than zero')
  return parsed
}
function nonNegativeNumber(value: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new InvalidArgumentError('must be zero or greater')
  return parsed
}
function positiveInteger(value: string): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) throw new InvalidArgumentError('must be a positive integer')
  return parsed
}
function githubIdentifier(value: string): string {
  if (!githubIdentifierPattern.test(value) || value === '.' || value === '..')
    throw new InvalidArgumentError('must contain only letters, digits, ".", "_", or "-"')
  return value
}
function prNumber(value: string): T.PrNumber {
  try {
    return parsePrNumber(Number(value.replace(/^#/, '')))
  } catch {
    throw new InvalidArgumentError('must be a positive integer')
  }
}
function stackPrList(value: string): T.NonEmpty<T.PrNumber> {
  const numbers = value.split(',').map((part) => prNumber(part.trim()))
  if (new Set(numbers).size !== numbers.length) throw new InvalidArgumentError('contains a duplicate PR')
  const parsed = nonEmpty(numbers)
  if (parsed === null) throw new InvalidArgumentError('cannot be empty')
  return parsed
}
interface RawOptions {
  readonly owner?: string
  readonly repo?: string
  readonly pr?: T.PrNumber
  readonly stack: boolean
  readonly queuedStack: boolean
  readonly stackPrs?: T.NonEmpty<T.PrNumber>
  readonly interval: number
  readonly sweepInterval: number
  readonly timeout: number
  readonly maxQueryErrors: number
  readonly statusOnly: boolean
  readonly allowDraft: boolean
  readonly pretty: boolean
}
export function parseArgs(argv: readonly string[], io: Pick<CliRuntime, 'stdout' | 'stderr'>): CliOptions {
  const program = new Command('watch-pr')
    .description(
      'Watch one pull request, a connected stack, or an immutable queued stack.\nJSON (NDJSON while polling) is the default; --pretty renders human text.'
    )
    .configureOutput({ writeOut: io.stdout, writeErr: io.stderr })
    .exitOverride()
    .option('--owner <owner>', 'GitHub repository owner', githubIdentifier)
    .option('--repo <repo>', 'GitHub repository name', githubIdentifier)
    .option('--pr <number>', 'pull request number', prNumber)
    .addOption(new Option('--stack', 'watch the connected open stack').default(false).conflicts('queuedStack'))
    .option('--queued-stack', 'watch the captured stack until all PRs merge', false)
    .option('--stack-prs <n,...>', 'frozen bottom-to-top queue (queued mode only)', stackPrList)
    .option('--interval <seconds>', 'poll interval', positiveNumber, defaultIntervalSeconds)
    .option('--sweep-interval <seconds>', 'whole-stack sweep interval', positiveNumber, defaultSweepIntervalSeconds)
    .option('--timeout <seconds>', 'deadline; 0 disables it', nonNegativeNumber, 0)
    .option('--max-query-errors <count>', 'consecutive query-error budget', positiveInteger, defaultMaxQueryErrors)
    .option('--status-only', 'print one status table and exit 0', false)
    .option('--allow-draft', 'do not treat a draft as a merge gate', false)
    .option('--pretty', 'render human text instead of JSON', false)
  program.parse(argv, { from: 'user' })
  const raw = program.opts<RawOptions>()
  if (raw.stackPrs !== undefined && !raw.queuedStack) program.error('error: --stack-prs requires --queued-stack')
  return {
    owner: raw.owner ?? null,
    repo: raw.repo ?? null,
    pr: raw.pr ?? null,
    mode: raw.queuedStack ? 'queued-stack' : raw.stack ? 'stack' : 'single',
    stackPrs: raw.stackPrs ?? [],
    statusOnly: raw.statusOnly,
    pretty: raw.pretty,
    polling: {
      interval: raw.interval,
      sweepInterval: raw.sweepInterval,
      timeout: raw.timeout,
      maxQueryErrors: raw.maxQueryErrors,
      allowDraft: raw.allowDraft
    }
  }
}
export interface CliRuntime {
  readonly reader: T.GitHubReader
  readonly clock: WatchClock
  readonly stdout: (value: string) => void
  readonly stderr: (value: string) => void
}
export function realRuntime(signal?: AbortSignal): CliRuntime {
  return {
    reader: new GhGitHubReader(signal),
    clock: {
      now: () => performance.now() / millisecondsPerSecond,
      observedAt: () => new Date().toISOString(),
      sleep: async (seconds) => {
        const delayOptions = signal === undefined ? undefined : { signal }
        let remainingMs = seconds * millisecondsPerSecond
        try {
          if (remainingMs <= 0) {
            await delay(0, undefined, delayOptions)
            return
          }
          while (remainingMs > 0) {
            const stepMs = Math.min(remainingMs, maxTimerDelayMilliseconds)
            await delay(stepMs, undefined, delayOptions)
            remainingMs -= stepMs
          }
        } catch (error) {
          throw signal?.aborted ? signal.reason : error
        }
      }
    },
    stdout: (value) => process.stdout.write(value),
    stderr: (value) => process.stderr.write(value)
  }
}
export interface WatchDeadline {
  arm(): void
  stop(): void
}
export function watchDeadline(args: {
  readonly clock: WatchClock
  readonly timeoutSeconds: number
  readonly startedAt: number
  readonly expire: () => void
}): WatchDeadline {
  let timer: ReturnType<typeof setTimeout> | undefined
  const arm = (): void => {
    const remaining = (args.timeoutSeconds - (args.clock.now() - args.startedAt)) * millisecondsPerSecond
    if (remaining <= 0) args.expire()
    else timer = setTimeout(arm, Math.min(remaining, maxTimerDelayMilliseconds))
  }
  return {
    arm,
    stop: () => {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
}
export function armDeadlineWatch(
  suppliedRuntime: CliRuntime | undefined,
  timeoutSeconds: number,
  timer: WatchDeadline
): void {
  if (suppliedRuntime === undefined && timeoutSeconds > 0) timer.arm()
}
export function finishOnDeadline(
  error: unknown,
  deadline: Error,
  stamp: VerdictStamp,
  emit: (verdict: T.WatcherVerdict) => void
): number {
  if (error !== deadline) throw error
  const verdict = timeoutVerdict(stamp)
  emit(verdict)
  return verdict.exitCode
}
export function timeoutVerdict(stamp: VerdictStamp): T.TimeoutVerdict {
  return stamp({
    kind: 'TIMEOUT',
    terminal: true,
    exitCode: exitCodeTimedOut,
    reason: {
      kind: 'status-unavailable',
      failure: {
        kind: 'command-exit',
        retryable: true,
        code: -1,
        detail: 'watch deadline expired'
      }
    }
  })
}
async function resolveWatchContexts(reader: T.GitHubReader, options: CliOptions): Promise<T.NonEmpty<T.PrContext>> {
  const seed = await resolveContext({
    reader,
    owner: options.owner,
    repo: options.repo,
    pr: options.pr ?? options.stackPrs[0] ?? null
  })
  return (
    nonEmpty(options.stackPrs.map((number) => ({ ...seed, number }))) ??
    (options.mode === 'single' ? [seed] : await discoverStack(reader, seed))
  )
}
function runWatch(args: {
  readonly dependencies: RunDependencies
  readonly contexts: T.NonEmpty<T.PrContext>
  readonly options: CliOptions
}): Promise<T.TerminalVerdict> {
  return args.options.mode === 'queued-stack' && !args.options.statusOnly
    ? runQueued({
        dependencies: args.dependencies,
        contexts: args.contexts,
        options: args.options.polling
      })
    : runSimple({
        dependencies: args.dependencies,
        contexts: args.contexts,
        mode: args.options.mode,
        statusOnly: args.options.statusOnly,
        options: args.options.polling
      })
}
export async function main(argv: readonly string[], suppliedRuntime?: CliRuntime): Promise<number> {
  const controller = new AbortController()
  const runtime = suppliedRuntime ?? realRuntime(controller.signal)
  const deadline = new Error('watch deadline expired')
  let options: CliOptions
  try {
    options = parseArgs(argv, runtime)
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error
    return error.exitCode === 0 ? 0 : usageErrorExitCode
  }
  const startedAt = runtime.clock.now()
  const stamp = verdictFactory(runtime.clock, options.mode)
  const render = options.pretty ? renderPretty : renderJson
  const timer = watchDeadline({
    clock: runtime.clock,
    timeoutSeconds: options.polling.timeout,
    startedAt,
    expire: () => controller.abort(deadline)
  })
  armDeadlineWatch(suppliedRuntime, options.polling.timeout, timer)
  try {
    let contexts: T.NonEmpty<T.PrContext>
    try {
      contexts = await resolveWatchContexts(runtime.reader, options)
    } catch (error) {
      if (!(error instanceof WatcherQueryError)) throw error
      const verdict = statusQueryVerdict(stamp, 1, error.failure)
      runtime.stdout(render(verdict))
      return verdict.exitCode
    }
    const dependencies = {
      reader: runtime.reader,
      clock: runtime.clock,
      emit: (verdict: T.ProgressVerdict): void => {
        runtime.stdout(render(verdict))
      },
      startedAt,
      stamp
    }
    const verdict = await runWatch({ dependencies, contexts, options })
    runtime.stdout(render(verdict))
    return verdict.exitCode
  } catch (error) {
    return finishOnDeadline(error, deadline, stamp, (verdict) => runtime.stdout(render(verdict)))
  } finally {
    timer.stop()
  }
}
