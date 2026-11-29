import { dirname, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

import { errorMessage } from '../lib/validation.ts'
import { claimState, pollOnce, slackHistory, startRun, type WatchIo, type Watched, watchedJobs } from './slack-watch.ts'

const millisecondsPerSecond = 1000

export interface WatchRequest {
  readonly once: boolean
  readonly intervalSeconds: number
  readonly paths: readonly [string, ...string[]]
}

export interface WatchDeps {
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly io?: WatchIo | undefined
  readonly claim?: ((statePath: string) => Promise<() => Promise<void>>) | undefined
  readonly wait?: ((milliseconds: number) => Promise<void>) | undefined
  readonly log?: ((value: Record<string, unknown>) => void) | undefined
}

export interface WatchReport {
  at: string
  started?: { job: string; ts: string }[]
  error?: string
}

async function watch(jobs: readonly Watched[], statePath: string, request: WatchRequest, io: WatchIo, deps: WatchDeps) {
  const log = deps.log ?? ((value: WatchReport) => void process.stdout.write(`${JSON.stringify(value)}\n`))
  for (;;) {
    try {
      const started = await pollOnce(jobs, statePath, io)
      if (started.length) log({ at: new Date().toISOString(), started })
    } catch (error) {
      log({ at: new Date().toISOString(), error: errorMessage(error) })
      if (request.once) return 1
    }
    if (request.once) return 0
    await (deps.wait ?? wait)(request.intervalSeconds * millisecondsPerSecond)
  }
}

async function liveIo(env: NodeJS.ProcessEnv): Promise<WatchIo> {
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
  const io = deps.io ?? (await liveIo(deps.env ?? process.env))
  const [first] = request.paths
  const paths = request.paths.map((path) => resolve(path))
  const jobs = await watchedJobs(paths)
  const statePath = join(dirname(resolve(first)), 'watch-state.json')
  const release = await (deps.claim ?? claimState)(statePath)
  try {
    return await watch(jobs, statePath, request, io, deps)
  } finally {
    await release()
  }
}
