import { spawn, type SpawnOptions } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isRecord, parseJson } from '../lib/validation.ts'
import { atomicWrite, hasErrorCode } from '../support.ts'
import { readJob, slackTrigger, type SlackTrigger } from './job-input.ts'

/** Slack's own field names: they arrive in the conversations.history payload verbatim. */
export type SlackMessage = { readonly ts: string } & Partial<Record<'thread_ts' | 'subtype', string>>
export interface Watched {
  path: string
  channel: string
}
/** The part of a spawned runner the watcher drives. */
export type RunnerChild = EventEmitter & {
  readonly connected: boolean
  disconnect: () => void
  unref: () => void
}
export interface WatchIo {
  history: (channel: string, oldest: string) => Promise<SlackMessage[]>
  dispatch: (job: string, trigger: SlackTrigger) => Promise<void>
  now: () => number
}

const privateDirectoryMode = 0o700
const privateFileMode = 0o600
const millisecondsPerSecond = 1000
const slackTimestampPrecision = 6
const admissionTimeoutMs = 10_000
const claimPortBase = 49152
const claimPortRange = 16384
const ignoreError = () => undefined

const isMessage = (value: unknown): value is SlackMessage =>
  isRecord(value) &&
  typeof value.ts === 'string' &&
  ['thread_ts', 'subtype'].every((key) => value[key] === undefined || typeof value[key] === 'string')
// Slack gives a person's post no subtype and a file upload `file_share`; joins, edits and bot posts have others.
const isReport = (m: SlackMessage) =>
  (m.thread_ts === undefined || m.thread_ts === m.ts) && (m.subtype === undefined || m.subtype === 'file_share')
const oldestFirst = (a: SlackMessage, b: SlackMessage) => a.ts.localeCompare(b.ts, undefined, { numeric: true })

export function slackHistory(token: string, fetcher: typeof fetch = fetch): WatchIo['history'] {
  return async (channel, oldest) => {
    const messages: SlackMessage[] = []
    let cursor = ''
    do {
      const query = new URLSearchParams({ channel, oldest, limit: '200', cursor })
      // Slack pagination requires the cursor returned by the previous page.
      const response = await fetcher(`https://slack.com/api/conversations.history?${query.toString()}`, {
        headers: { authorization: `Bearer ${token}` }
      })
      const page = parseJson(await response.text(), 'Slack response')
      if (!isRecord(page) || page.ok !== true || !Array.isArray(page.messages))
        throw Error(`Slack conversations.history failed: ${isRecord(page) ? String(page.error) : response.status}`)
      messages.push(...page.messages.filter(isMessage))
      const meta = page.response_metadata
      cursor = isRecord(meta) && typeof meta.next_cursor === 'string' ? meta.next_cursor : ''
    } while (cursor)
    return messages
  }
}

const slackTimestamp = (milliseconds: number) => (milliseconds / millisecondsPerSecond).toFixed(slackTimestampPrecision)

type State = Record<string, string>
const isCursors = (value: unknown): value is State =>
  isRecord(value) && Object.values(value).every((ts) => typeof ts === 'string' && /^\d+\.\d+$/.test(ts))
async function readState(path: string): Promise<State> {
  try {
    const saved = parseJson(await readFile(path, 'utf8'), path)
    const channels = isRecord(saved) ? saved.channels : undefined
    if (!isCursors(channels)) throw Error(`Invalid watcher state in ${path}; fix or delete it`)
    return channels
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return {}
    throw error
  }
}

async function pollChannel(
  channel: string,
  jobs: readonly Watched[],
  cursor: string,
  io: WatchIo,
  advance: (cursor: string) => Promise<void>
) {
  const started: { job: string; ts: string }[] = []
  const history = await io.history(channel, cursor)
  const reports = history.filter((m) => isReport(m) && oldestFirst({ ts: cursor }, m) < 0).toSorted(oldestFirst)
  const watched = jobs.filter((job) => job.channel === channel)
  for (const message of reports) {
    const trigger = slackTrigger(channel, message.ts)
    for (const job of watched) {
      // Dispatch before advancing the cursor so a failed dispatch can be retried.
      await io.dispatch(job.path, trigger)
      started.push({ job: job.path, ts: message.ts })
    }
    await advance(message.ts)
  }
  const newest = history.toSorted(oldestFirst).at(-1)
  if (newest && oldestFirst({ ts: cursor }, newest) < 0) await advance(newest.ts)
  return started
}

export async function pollOnce(jobs: readonly Watched[], statePath: string, io: WatchIo) {
  const state = await readState(statePath)
  const save = () => atomicWrite(statePath, `${JSON.stringify({ channels: state }, null, 2)}\n`)
  const channels = [...new Set(jobs.map((j) => j.channel))]
  const known = channels.filter((channel) => state[channel] !== undefined)
  for (const channel of channels) state[channel] ??= slackTimestamp(io.now())
  await save()
  const started: { job: string; ts: string }[] = []
  for (const channel of known) {
    // Poll channels serially to limit requests to Slack.
    const advance = async (cursor: string) => {
      state[channel] = cursor
      await save()
    }
    started.push(...(await pollChannel(channel, jobs, state[channel] ?? '', io, advance)))
  }
  return started
}

const runner = fileURLToPath(new URL('run-job.mjs', import.meta.url))

/** Writes the signed trigger the runner reads, and returns its path. */
export async function writeTriggerEvent(secret: string, job: string, trigger: SlackTrigger) {
  const payload = JSON.stringify(trigger)
  const signature = createHmac('sha256', secret).update(payload).digest('hex')
  const events = join(dirname(job), 'events')
  await mkdir(events, { recursive: true, mode: privateDirectoryMode })
  const event = join(events, `${basename(job, '.json')}-${trigger.message_ts}.json`)
  await writeFile(event, JSON.stringify({ payload, signature }), { mode: privateFileMode })
  return event
}

/** Resolves once the runner claims the run, and rejects if it never does. */
export async function awaitAdmission(
  child: RunnerChild,
  timeoutMs = admissionTimeoutMs,
  report: (text: string) => void = (text) => void process.stderr.write(text)
) {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => finish(Error('Runner admission timed out')), timeoutMs)
    const finish = (error?: Error) => {
      clearTimeout(timer)
      child.off('message', message)
      child.off('exit', exited)
      child.off('disconnect', disconnected)
      child.off('error', failed)
      error ? reject(error) : resolve()
    }
    const message = (value: unknown) => {
      if (!isRecord(value) || value.type !== 'admitted') return
      if (value.incomplete === true && typeof value.runDir === 'string')
        report(`Existing run may be interrupted or unconfirmed; inspect ${value.runDir}\n`)
      finish()
    }
    const exited = () => finish(Error('Runner exited before admission'))
    const disconnected = () => finish(Error('Runner disconnected before admission'))
    const failed = (error: Error) => finish(error)
    child.on('message', message)
    child.once('exit', exited)
    child.once('disconnect', disconnected)
    child.once('error', failed)
  })
}

type LaunchRunner = (file: string, args: readonly string[], options: SpawnOptions) => RunnerChild

export function startRun(secret: string, launch: LaunchRunner = spawn): WatchIo['dispatch'] {
  return async (job, trigger) => {
    const event = await writeTriggerEvent(secret, job, trigger)
    const child = launch(process.execPath, [runner, '--run', job, event], {
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    })
    // A late child-process error must not crash the watcher after a timeout.
    child.on('error', ignoreError)
    try {
      await awaitAdmission(child)
    } finally {
      if (child.connected) child.disconnect()
      child.unref()
    }
  }
}

export async function watchedJobs(paths: readonly string[]): Promise<Watched[]> {
  return Promise.all(
    paths.map(async (path) => {
      const job = await readJob(path)
      if (job.kind === 'custom') throw Error(`${path} is not a Benny job`)
      return { path, channel: job.config.sourceChannel }
    })
  )
}

export async function claimState(statePath: string) {
  const canonical = join(await realpath(dirname(statePath)), basename(statePath))
  const hash = createHash('sha256').update(canonical).digest()
  // Windows can reserve TCP port ranges. A named pipe also releases its claim on process exit.
  const address =
    process.platform === 'win32'
      ? { path: String.raw`\\.\pipe\pstack-slack-${hash.toString('hex')}` }
      : { port: claimPortBase + (hash.readUInt16BE(0) % claimPortRange), host: '127.0.0.1' }
  const server = createServer((socket) => socket.end())
  try {
    await new Promise<void>((done, reject) => {
      server.once('error', reject)
      server.listen(address, done)
    })
  } catch (error) {
    if (!hasErrorCode(error, 'EADDRINUSE')) throw error
    const resource = address.path ? 'named pipe' : `port ${address.port}`
    throw Error(`Another watcher uses ${statePath} (${resource} is taken); run one watcher for its jobs`, {
      cause: error
    })
  }
  server.unref()
  return () => new Promise<void>((done) => server.close(() => done()))
}
