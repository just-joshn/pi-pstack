import { spawn, type SpawnOptions } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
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
type History = SlackMessage[] | { newest: string }

export interface WatchIo {
  history: (channel: string, oldest: string, signal?: AbortSignal, latest?: string) => Promise<History>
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
const claimPortBase = 49152
const claimPortRange = 16384
const microsPerSecond = 1_000_000n
const maxWindowDepth = 64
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
const timestampOrder = (a: string, b: string) => {
  const [aSecond = '', aFraction = ''] = a.split('.')
  const [bSecond = '', bFraction = ''] = b.split('.')
  const fractionalDigits = Math.max(aFraction.length, bFraction.length)
  return (
    aSecond.localeCompare(bSecond, undefined, { numeric: true }) ||
    aFraction.padEnd(fractionalDigits, '0').localeCompare(bFraction.padEnd(fractionalDigits, '0'))
  )
}
const oldestFirst = (a: SlackMessage, b: SlackMessage) => timestampOrder(a.ts, b.ts)

function midpoint(oldest: string, latest: string) {
  const micros = (timestamp: string) => {
    const [seconds = '', fraction = ''] = timestamp.split('.')
    return (
      BigInt(seconds) * microsPerSecond +
      BigInt(fraction.padEnd(slackTimestampPrecision, '0').slice(0, slackTimestampPrecision))
    )
  }
  const middle = (micros(oldest) + micros(latest)) / 2n
  const pivot = `${middle / microsPerSecond}.${String(middle % microsPerSecond).padStart(slackTimestampPrecision, '0')}`
  if (timestampOrder(oldest, pivot) >= 0 || timestampOrder(pivot, latest) >= 0)
    throw new FatalWatchError('Slack history exceeded its limit in an indivisible time range')
  return pivot
}

export function slackHistory(
  token: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = slackRequestTimeoutMs
): WatchIo['history'] {
  return async (channel, oldest, signal, latest) => {
    const messages: SlackMessage[] = []
    const seenCursors = new Set<string>()
    let cursor = ''
    let before = latest
    let inclusive = latest !== undefined
    let newest: string | undefined
    for (let pageIndex = 0; pageIndex < maxHistoryPages; pageIndex += 1) {
      signal?.throwIfAborted()
      const query = new URLSearchParams({ channel, oldest, limit: '200', cursor })
      if (before !== undefined) query.set('latest', before)
      if (inclusive) query.set('inclusive', 'true')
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
      let last: string | undefined
      for (const entry of page.messages) {
        if (!isMessage(entry)) throw Error('Slack conversations.history returned a malformed message')
        last = entry.ts
        if (timestampOrder(entry.ts, oldest) <= 0 || (latest !== undefined && timestampOrder(entry.ts, latest) > 0))
          continue
        if (newest === undefined || timestampOrder(newest, entry.ts) < 0) newest = entry.ts
        if (messages.length === maxHistoryMessages) return { newest }
        messages.push(entry)
      }
      const meta = page.response_metadata
      cursor = isRecord(meta) && typeof meta.next_cursor === 'string' ? meta.next_cursor : ''
      if (cursor) {
        if (seenCursors.has(cursor)) throw Error('Slack conversations.history returned a repeated cursor')
        seenCursors.add(cursor)
      } else if (page.has_more === true) {
        if (!last || (before !== undefined && timestampOrder(last, before) >= 0))
          throw Error('Slack conversations.history did not advance the time boundary')
        before = last
        inclusive = false
        seenCursors.clear()
      } else return messages
    }
    if (!newest) throw Error('Slack conversations.history exceeded its page limit without any new messages')
    return { newest }
  }
}

const slackTimestamp = (milliseconds: number) => (milliseconds / millisecondsPerSecond).toFixed(slackTimestampPrecision)

interface State {
  channels: Record<string, string>
  windows: Record<string, string[]>
}

const isCursors = (value: unknown): value is State['channels'] =>
  isRecord(value) && Object.values(value).every(isSlackTs)

function validWindows(value: unknown, channels: State['channels']): value is State['windows'] {
  return (
    isRecord(value) &&
    Object.entries(value).every(([channel, edges]) => {
      const oldest = channels[channel]
      return (
        oldest !== undefined &&
        Array.isArray(edges) &&
        edges.length <= maxWindowDepth &&
        edges.every(
          (edge, index) =>
            isSlackTs(edge) &&
            timestampOrder(oldest, edge) < 0 &&
            (index === 0 || timestampOrder(edge, edges[index - 1]) < 0)
        )
      )
    })
  )
}

async function readState(path: string): Promise<State> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (hasErrorCode(error, 'ENOENT')) return { channels: {}, windows: {} }
    throw error
  }
  let saved: unknown
  try {
    saved = JSON.parse(text)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    // Do not expose source contents from the parser error.
    throw new FatalWatchError(`Invalid JSON in ${path}`)
  }
  if (!isRecord(saved) || !isCursors(saved.channels))
    throw new FatalWatchError(`Invalid watcher state in ${path}; fix or delete it`)
  const { channels } = saved
  const windows = saved.windows === undefined ? {} : saved.windows
  if (!validWindows(windows, channels))
    throw new FatalWatchError(`Invalid watcher catch-up windows in ${path}; fix or delete it`)
  return { channels, windows }
}

export async function pollOnce(jobs: readonly Watched[], statePath: string, io: WatchIo, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const { channels: state, windows } = await readState(statePath)
  const save = () => {
    const saved = { channels: state, ...(Object.keys(windows).length > 0 && { windows }) }
    return atomicWrite(statePath, `${JSON.stringify(saved, null, 2)}\n`)
  }
  const channels = [...new Set(jobs.map((j) => j.channel))]
  const known = channels.filter((channel) => state[channel] !== undefined)
  for (const channel of channels) state[channel] ??= slackTimestamp(io.now())
  await save()
  const started: { job: string; ts: string }[] = []
  for (const channel of known) {
    signal?.throwIfAborted()
    const oldest = state[channel] ?? ''
    const edges = windows[channel] ?? []
    const latest = edges.at(-1)
    const history = await io.history(channel, oldest, signal, latest)
    signal?.throwIfAborted()
    if (!Array.isArray(history)) {
      // Slack returns newer messages first. Split the window without advancing the dispatch cursor.
      const end = latest ?? history.newest
      if (latest === undefined) edges.push(end)
      if (edges.length >= maxWindowDepth) throw new FatalWatchError('Slack history exceeded its catch-up window limit')
      edges.push(midpoint(oldest, end))
      windows[channel] = edges
      await save()
      continue
    }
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
      if (latest !== undefined && timestampOrder(message.ts, latest) === 0) break
      await save()
    }
    if (latest !== undefined) {
      state[channel] = latest
      edges.pop()
      if (edges.length === 0) delete windows[channel]
      await save()
    } else {
      const newest = sorted.at(-1)
      if (newest && oldestFirst({ ts: state[channel] ?? oldest }, newest) < 0) {
        state[channel] = newest.ts
        await save()
      }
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

export async function claimState(statePath: string) {
  const canonical = join(await realpath(dirname(statePath)), basename(statePath))
  const hash = createHash('sha256').update(canonical).digest()
  // The kernel releases both claims on exit. Keep the POSIX port mapping used before filesystem sockets.
  const address =
    process.platform === 'win32'
      ? { path: String.raw`\\.\pipe\pstack-slack-${hash.toString('hex')}` }
      : { port: claimPortBase + (hash.readUInt16BE(0) % claimPortRange), host: '127.0.0.1' }
  const server = createServer((socket) => socket.end())
  try {
    await new Promise<void>((done, reject) => {
      const onError = (error: Error) => reject(error)
      server.once('error', onError)
      server.listen(address, () => {
        server.off('error', onError)
        done()
      })
    })
  } catch (error) {
    if (!hasErrorCode(error, 'EADDRINUSE')) throw error
    const resource = address.path ? 'named pipe' : `port ${address.port}`
    throw Error(`Another watcher uses ${statePath} (${resource} is taken); run one watcher for its jobs`, {
      cause: error
    })
  }
  server.unref()
  return () => new Promise<void>((done, reject) => server.close((error) => (error ? reject(error) : done())))
}
