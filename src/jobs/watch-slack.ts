import { dirname, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

import { errorMessage } from '../lib/validation.ts'
import {
  claimState,
  FatalWatchError,
  pollOnce,
  slackHistory,
  startRun,
  type WatchIo,
  type Watched,
  watchedJobs
} from './slack-watch.ts'

const millisecondsPerSecond = 1000
const maxBackoffSeconds = 300
const maxBackoffShift = 6

export interface WatchRequest {
  readonly once: boolean
  readonly intervalSeconds: number
  readonly paths: readonly [string, ...string[]]
}

export interface WatchDeps {
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly io?: WatchIo | undefined
  readonly claim?: ((statePath: string) => Promise<() => Promise<void>>) | undefined
  readonly wait?: ((milliseconds: number, signal?: AbortSignal) => Promise<void>) | undefined
  readonly log?: ((value: Record<string, unknown>) => void) | undefined
  readonly signal?: AbortSignal | undefined
}

export interface WatchReport {
  at: string
  started?: { job: string; ts: string }[]
  error?: string
}

async function watch(
  jobs: readonly Watched[],
  statePath: string,
  request: WatchRequest,
  io: WatchIo,
  deps: WatchDeps,
  signal: AbortSignal
) {
  const log = deps.log ?? ((value: WatchReport) => void process.stdout.write(`${JSON.stringify(value)}\n`))
  const sleep =
    deps.wait ?? ((milliseconds: number, abort?: AbortSignal) => wait(milliseconds, undefined, { signal: abort }))
  const baseDelayMs = request.intervalSeconds * millisecondsPerSecond
  const maxDelayMs = Math.max(baseDelayMs, maxBackoffSeconds * millisecondsPerSecond)
  let consecutiveFailures = 0
  for (;;) {
    if (signal.aborted) return 0
    try {
      const started = await pollOnce(jobs, statePath, io, signal)
      consecutiveFailures = 0
      if (started.length) log({ at: new Date().toISOString(), started })
    } catch (error) {
      if (signal.aborted) return 0
      log({ at: new Date().toISOString(), error: errorMessage(error) })
      if (request.once || error instanceof FatalWatchError) return 1
      consecutiveFailures += 1
    }
    if (request.once || signal.aborted) return 0
    const delayMs =
      consecutiveFailures === 0
        ? baseDelayMs
        : Math.min(baseDelayMs * 2 ** Math.min(consecutiveFailures, maxBackoffShift), maxDelayMs)
    try {
      await sleep(delayMs, signal)
    } catch (error) {
      if (signal.aborted) return 0
      throw error
    }
  }
}

function liveIo(env: NodeJS.ProcessEnv): WatchIo {
  const token = env.PSTACK_SLACK_TRIGGER_TOKEN
  const secret = env.PSTACK_EVENT_SECRET
  if (!token || !secret) throw Error('Set PSTACK_SLACK_TRIGGER_TOKEN and PSTACK_EVENT_SECRET')
  return { history: slackHistory(token), dispatch: startRun(secret), now: Date.now }
}

/**
 * Polls every watched job once, or until stopped, and returns the exit code the CLI reports.
 *
 * @param request what to watch and how often
 * @param deps replaced in tests so no request leaves the process
 */
export async function watchSlack(request: WatchRequest, deps: WatchDeps = {}): Promise<number> {
  const controller = new AbortController()
  const stop = () => controller.abort()
  const external = deps.signal
  if (external?.aborted) stop()
  else external?.addEventListener('abort', stop, { once: true })
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    const io = deps.io ?? liveIo(deps.env ?? process.env)
    const [first] = request.paths
    const paths = request.paths.map((path) => resolve(path))
    const jobs = await watchedJobs(paths)
    const statePath = join(dirname(resolve(first)), 'watch-state.json')
    const release = await (deps.claim ?? claimState)(statePath)
    try {
      return await watch(jobs, statePath, request, io, deps, controller.signal)
    } finally {
      await release()
    }
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    external?.removeEventListener('abort', stop)
  }
}
