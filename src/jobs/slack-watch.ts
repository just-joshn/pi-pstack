import { spawn, type SpawnOptions } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import { lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import { createConnection, createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { atomicWrite } from '../lib/fs.ts'
import { hasErrorCode, isRecord, parseJson } from '../lib/validation.ts'
import { isSlackTs, readJob, slackTrigger, type SlackTrigger } from './job-input.ts'

export type SlackMessage = { readonly ts: string } & Partial<Record<'thread_ts' | 'subtype', string>>
export interface Watched {
  path: string
  channel: string
}
export type RunnerChild = EventEmitter & {
  readonly connected: boolean
  disconnect: () => void
  unref: () => void
}
export interface WatchIo {
  history: (channel: string, oldest: string, signal?: AbortSignal) => Promise<SlackMessage[]>
  dispatch: (job: string, trigger: SlackTrigger) => Promise<void>
  now: () => number
}

export class FatalWatchError extends Error {
  readonly fatal = true
}

const privateDirectoryMode = 0o700
const privateFileMode = 0o600
const millisecondsPerSecond = 1000
const slackTimestampPrecision = 6
const admissionTimeoutMs = 10_000
const slackRequestTimeoutMs = 30_000
const maxHistoryPages = 50
const maxHistoryMessages = 10_000
const unixClaimHashHexLength = 24
const httpUnauthorized = 401
const httpForbidden = 403
const fatalHttpStatuses = new Set([httpUnauthorized, httpForbidden])
const fatalSlackErrors = new Set([
  'not_authed',
  'invalid_auth',
  'account_inactive',
  'token_revoked',
  'token_expired',
  'no_permission',
  'missing_scope',
  'channel_not_found',
  'not_in_channel',
  'is_archived',
  'invalid_arguments'
])
const ignoreError = () => undefined

const isMessage = (value: unknown): value is SlackMessage =>
  isRecord(value) &&
  isSlackTs(value.ts) &&
  (value.thread_ts === undefined || isSlackTs(value.thread_ts)) &&
  (value.subtype === undefined || typeof value.subtype === 'string')
// Slack gives a person's post no subtype and a file upload `file_share`; joins, edits and bot posts have others.
const isReport = (m: SlackMessage) =>
  (m.thread_ts === undefined || m.thread_ts === m.ts) && (m.subtype === undefined || m.subtype === 'file_share')
const oldestFirst = (a: SlackMessage, b: SlackMessage) => a.ts.localeCompare(b.ts, undefined, { numeric: true })

export function slackHistory(
  token: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = slackRequestTimeoutMs
): WatchIo['history'] {
  return async (channel, oldest, signal) => {
    const messages: SlackMessage[] = []
    const seenCursors = new Set<string>()
    let cursor = ''
    let pages = 0
    do {
      signal?.throwIfAborted()
      if (pages >= maxHistoryPages) throw Error(`Slack conversations.history exceeded ${maxHistoryPages} pages`)
      pages += 1
      const query = new URLSearchParams({ channel, oldest, limit: '200', cursor })
      const requestSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs)
      const response = await fetcher(`https://slack.com/api/conversations.history?${query.toString()}`, {
        headers: { authorization: `Bearer ${token}` },
        signal: requestSignal
      })
      if (!response.ok) {
        const message = `Slack conversations.history failed: ${response.status}`
        if (fatalHttpStatuses.has(response.status)) throw new FatalWatchError(message)
        throw Error(message)
      }
      const page = parseJson(await response.text(), 'Slack response')
      if (!isRecord(page) || page.ok !== true || !Array.isArray(page.messages)) {
        const reason = isRecord(page) ? String(page.error) : String(response.status)
        const message = `Slack conversations.history failed: ${reason}`
        if (fatalSlackErrors.has(reason)) throw new FatalWatchError(message)
        throw Error(message)
      }
      if (messages.length + page.messages.length > maxHistoryMessages)
        throw Error(`Slack conversations.history exceeded ${maxHistoryMessages} messages`)
      for (const entry of page.messages) {
        if (!isMessage(entry)) throw Error('Slack conversations.history returned a malformed message')
        messages.push(entry)
      }
      const meta = page.response_metadata
      cursor = isRecord(meta) && typeof meta.next_cursor === 'string' ? meta.next_cursor : ''
      if (cursor) {
        if (seenCursors.has(cursor)) throw Error('Slack conversations.history returned a repeated cursor')
        seenCursors.add(cursor)
      }
    } while (cursor)
    return messages
  }
}

const slackTimestamp = (milliseconds: number) => (milliseconds / millisecondsPerSecond).toFixed(slackTimestampPrecision)

type State = Record<string, string>
const isCursors = (value: unknown): value is State => isRecord(value) && Object.values(value).every(isSlackTs)
async function readState(path: string): Promise<State> {
  try {
    const saved = parseJson(await readFile(path, 'utf8'), path)
    const channels = isRecord(saved) ? saved.channels : undefined
    if (!isCursors(channels)) throw new FatalWatchError(`Invalid watcher state in ${path}; fix or delete it`)
    return channels
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return {}
    if (error instanceof FatalWatchError) throw error
    if (error instanceof Error && error.message.startsWith('Invalid JSON in '))
      throw new FatalWatchError(error.message, { cause: error })
    throw error
  }
}

export async function pollOnce(jobs: readonly Watched[], statePath: string, io: WatchIo, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const state = await readState(statePath)
  const save = () => atomicWrite(statePath, `${JSON.stringify({ channels: state }, null, 2)}\n`)
  const channels = [...new Set(jobs.map((j) => j.channel))]
  const known = channels.filter((channel) => state[channel] !== undefined)
  for (const channel of channels) state[channel] ??= slackTimestamp(io.now())
  await save()
  const started: { job: string; ts: string }[] = []
  for (const channel of known) {
    signal?.throwIfAborted()
    const oldest = state[channel] ?? ''
    const history = await io.history(channel, oldest, signal)
    signal?.throwIfAborted()
    const sorted = history.filter((m) => oldestFirst({ ts: oldest }, m) < 0).toSorted(oldestFirst)
    const watched = jobs.filter((job) => job.channel === channel)
    for (const message of sorted) {
      signal?.throwIfAborted()
      if (!isReport(message)) continue
      const trigger = slackTrigger(channel, message.ts)
      for (const job of watched) {
        await io.dispatch(job.path, trigger)
        started.push({ job: job.path, ts: message.ts })
      }
      state[channel] = message.ts
      await save()
    }
    const newest = sorted.at(-1)
    if (newest && oldestFirst({ ts: state[channel] ?? oldest }, newest) < 0) {
      state[channel] = newest.ts
      await save()
    }
  }
  return started
}

const runner = fileURLToPath(new URL('run-job.mjs', import.meta.url))

export async function writeTriggerEvent(secret: string, job: string, trigger: SlackTrigger) {
  if (!isSlackTs(trigger.message_ts)) throw new FatalWatchError('Invalid Slack message timestamp')
  const payload = JSON.stringify(trigger)
  const signature = createHmac('sha256', secret).update(payload).digest('hex')
  const events = join(dirname(job), 'events')
  await mkdir(events, { recursive: true, mode: privateDirectoryMode })
  const event = join(events, `${basename(job, '.json')}-${trigger.message_ts}.json`)
  await writeFile(event, JSON.stringify({ payload, signature }), { mode: privateFileMode })
  return event
}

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

function listenOnPath(path: string): Promise<Server> {
  const server = createServer((socket) => socket.end())
  return new Promise<Server>((done, reject) => {
    const onError = (error: Error) => reject(error)
    server.once('error', onError)
    server.listen({ path }, () => {
      server.off('error', onError)
      done(server)
    })
  })
}

function probeUnixSocket(sockPath: string): Promise<'live' | 'stale' | 'missing'> {
  return new Promise((resolve, reject) => {
    const client = createConnection(sockPath)
    client.once('connect', () => {
      client.destroy()
      resolve('live')
    })
    client.once('error', (error) => {
      client.destroy()
      if (hasErrorCode(error, 'ECONNREFUSED')) resolve('stale')
      else if (hasErrorCode(error, 'ENOENT')) resolve('missing')
      else reject(error)
    })
  })
}

async function unixClaimDir() {
  const uid = process.getuid?.()
  const dir = join(tmpdir(), `pstack-w-${uid ?? 'u'}`)
  await mkdir(dir, { recursive: true, mode: privateDirectoryMode })
  const info = await lstat(dir)
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0)
    throw Error(`Unsafe watcher claim directory: ${dir}`)
  return dir
}

const alreadyClaimed = (statePath: string, resource: string, cause: unknown) =>
  Error(`Another watcher uses ${statePath} (${resource} is taken); run one watcher for its jobs`, { cause })

async function claimUnixSocket(statePath: string, sockPath: string): Promise<Server> {
  try {
    return await listenOnPath(sockPath)
  } catch (error) {
    if (!hasErrorCode(error, 'EADDRINUSE')) throw error
    const state = await probeUnixSocket(sockPath)
    if (state === 'live') throw alreadyClaimed(statePath, 'socket', error)
    if (state === 'stale') {
      await unlink(sockPath).catch((unlinkError) => {
        if (!hasErrorCode(unlinkError, 'ENOENT')) throw unlinkError
      })
    }
    try {
      return await listenOnPath(sockPath)
    } catch (retryError) {
      if (hasErrorCode(retryError, 'EADDRINUSE')) throw alreadyClaimed(statePath, 'socket', retryError)
      throw retryError
    }
  }
}

export async function claimState(statePath: string) {
  const canonical = join(await realpath(dirname(statePath)), basename(statePath))
  const hash = createHash('sha256').update(canonical).digest('hex')
  const server =
    process.platform === 'win32'
      ? await listenOnPath(String.raw`\\.\pipe\pstack-slack-${hash}`).catch((error) => {
          if (!hasErrorCode(error, 'EADDRINUSE')) throw error
          throw alreadyClaimed(statePath, 'named pipe', error)
        })
      : await claimUnixSocket(statePath, join(await unixClaimDir(), `${hash.slice(0, unixClaimHashHexLength)}.sock`))
  server.unref()
  return async () => {
    await new Promise<void>((done) => server.close(() => done()))
  }
}
