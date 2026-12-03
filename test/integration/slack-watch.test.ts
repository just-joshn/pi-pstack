import { spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { link, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { Server } from 'node:net'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'
import type { SlackTrigger } from '../../src/jobs/job-input.ts'
import { readEvent, readJob } from '../../src/jobs/job-input.ts'
import {
  claimState,
  FatalWatchError,
  pollOnce,
  type SlackMessage,
  slackHistory,
  startRun,
  type WatchIo,
  watchedJobs,
  writeTriggerEvent
} from '../../src/jobs/slack-watch.ts'
import { watchSlack } from '../../src/jobs/watch-slack.ts'
import * as fsLib from '../../src/lib/fs.ts'
import { sandbox } from './host.ts'

const watchModule = new URL('../../src/jobs/slack-watch.ts', import.meta.url).href

const nowMs = 1_700_000_000_000
const badGateway = 502
const claimRounds = 20
const sourceChannelKey = 'source_channel_id'
const messageTsKey = 'message_ts'
const threadTsKey = 'thread_ts'
const responseMetadataKey = 'response_metadata'
const nextCursorKey = 'next_cursor'

const fakeRunner = (unref: () => void = () => undefined) =>
  Object.assign(new EventEmitter(), { connected: false, disconnect: () => undefined, unref })

const folder = () => mkdtemp(join(sandbox, 'slack-watch-'))
const slackTrigger = (channel: string, messageTs: string): SlackTrigger => ({
  [sourceChannelKey]: channel,
  [messageTsKey]: messageTs,
  ts: messageTs,
  [threadTsKey]: ''
})
const channelHistory = (...entries: Array<[string, SlackMessage[]]>): Record<string, SlackMessage[]> =>
  Object.fromEntries(entries)
const cursors = (...entries: Array<[string, string]>) => ({ channels: Object.fromEntries(entries) })
const benny = (channel: string) => ({
  version: 1,
  enabled: true,
  kind: 'benny-triage',
  cwd: '/tmp',
  tools: ['read', 'mcp__slack__*'],
  instructions: 'triage',
  config: { sourceChannel: channel, defaultBranch: 'main' }
})

function fakeIo(history: Record<string, SlackMessage[]>) {
  const asked: [string, string][] = []
  const started: [string, SlackTrigger][] = []
  const io: WatchIo = {
    history: async (channel, oldest) => {
      asked.push([channel, oldest])
      return history[channel] ?? []
    },
    dispatch: async (job, trigger) => {
      started.push([job, trigger])
    },
    now: () => nowMs
  }
  return { io, asked, started }
}

test('a channel seen for the first time starts from now and replays nothing', async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  const { io, asked, started } = fakeIo(channelHistory(['C1', [{ ts: '1.000001' }]]))
  expect(await pollOnce([{ path: 'a.json', channel: 'C1' }], state, io)).toStrictEqual([])
  expect(asked).toStrictEqual([])
  expect(started).toStrictEqual([])
  expect(JSON.parse(await readFile(state, 'utf8'))).toStrictEqual(cursors(['C1', '1700000000.000000']))
})

test('each new top-level report starts every job on its channel once, oldest first', async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  await writeFile(state, JSON.stringify(cursors(['C1', '100.000001'], ['C2', '5.0'])))
  const { io, asked, started } = fakeIo(
    channelHistory([
      'C1',
      [
        { ts: '100.000300' },
        { ts: '100.000250', [threadTsKey]: '100.000200' },
        { ts: '100.000200', subtype: 'channel_join' },
        { ts: '100.000150', subtype: 'file_share' },
        { ts: '100.000120', [threadTsKey]: '100.000120' },
        { ts: '100.000001' }
      ]
    ])
  )
  const jobs = [
    { path: 'triage.json', channel: 'C1' },
    { path: 'repro.json', channel: 'C1' },
    { path: 'other.json', channel: 'C2' }
  ]
  const result = await pollOnce(jobs, state, io)
  expect(asked).toStrictEqual([
    ['C1', '100.000001'],
    ['C2', '5.0']
  ])
  const order = ['100.000120', '100.000150', '100.000300']
  expect(result).toStrictEqual(
    order.flatMap((ts) => [
      { job: 'triage.json', ts },
      { job: 'repro.json', ts }
    ])
  )
  expect(started[0]).toStrictEqual(['triage.json', slackTrigger('C1', '100.000120')])
  expect(JSON.parse(await readFile(state, 'utf8'))).toStrictEqual(cursors(['C1', '100.000300'], ['C2', '5.0']))
})

test('an unreadable state file stops the watcher instead of replaying history', async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  await writeFile(state, '{')
  await expect(pollOnce([], state, fakeIo({}).io)).rejects.toMatchObject({
    fatal: true,
    message: expect.stringMatching(/Invalid JSON/)
  })
  for (const saved of ['[]', '{"channels":{"C1":123}}', '{"channels":[]}']) {
    await writeFile(state, saved)
    await expect(pollOnce([{ path: 'a.json', channel: 'C1' }], state, fakeIo({}).io)).rejects.toThrow(
      /Invalid watcher state/
    )
  }
})

test('history reads every page of conversations.history with the token', async () => {
  const urls: URL[] = []
  const pages = [
    {
      ok: true,
      messages: [{ ts: '2.000000' }],
      [responseMetadataKey]: { [nextCursorKey]: 'n' }
    },
    { ok: true, messages: [{ ts: '1.000000', subtype: 'file_share' }] }
  ]
  const fetcher: typeof fetch = async (url, init) => {
    urls.push(new URL(url instanceof Request ? url.url : url))
    expect(init?.headers).toStrictEqual({ authorization: 'Bearer xoxb-t' })
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    return new Response(JSON.stringify(pages[urls.length - 1]))
  }
  const messages = await slackHistory('xoxb-t', fetcher)('C1', '0.5')
  expect(messages).toStrictEqual([{ ts: '2.000000' }, { ts: '1.000000', subtype: 'file_share' }])
  expect(urls[0]?.pathname).toBe('/api/conversations.history')
  expect(urls[0]?.searchParams.get('oldest')).toBe('0.5')
  expect(urls[1]?.searchParams.get('cursor')).toBe('n')
})

test('a paginated backlog larger than one poll catches up oldest first across restarts', async () => {
  const state = join(await folder(), 'watch-state.json')
  await writeFile(state, JSON.stringify(cursors(['C1', '100.000000'])))
  const count = 105
  const firstMessage = 101
  const pageBudget = 50
  const messages = Array.from({ length: count }, (_, index) => ({ ts: `${firstMessage + index}.000000` }))
  const { io, started } = fakeIo({})
  let requests = 0
  const fetcher: typeof fetch = async (input) => {
    requests += 1
    const query = new URL(input instanceof Request ? input.url : input).searchParams
    const oldest = Number(query.get('oldest'))
    const latest = Number(query.get('latest') ?? Infinity)
    const inclusive = query.get('inclusive') === 'true'
    const available = messages
      .filter(({ ts }) => {
        const time = Number(ts)
        return inclusive ? time >= oldest && time <= latest : time > oldest && time < latest
      })
      .toReversed()
    const offset = Number(query.get('cursor'))
    return Response.json({
      ok: true,
      messages: available.slice(offset, offset + 1),
      [responseMetadataKey]: { [nextCursorKey]: offset + 1 < available.length ? String(offset + 1) : '' }
    })
  }
  const jobs = [{ path: 'triage.json', channel: 'C1' }]
  const polls = 10
  for (let attempt = 0; attempt < polls && started.length < messages.length; attempt += 1) {
    requests = 0
    await pollOnce(jobs, state, { ...io, history: slackHistory('test', fetcher) })
    expect(requests).toBeLessThanOrEqual(pageBudget)
  }
  expect(started.map(([, trigger]) => trigger[messageTsKey])).toStrictEqual(messages.map(({ ts }) => ts))
  expect(JSON.parse(await readFile(state, 'utf8'))).toStrictEqual(cursors(['C1', '205.000000']))
})

test('history follows the time boundary when Slack reports more data without a cursor', async () => {
  const history = slackHistory('test', async (input) => {
    const query = new URL(input instanceof Request ? input.url : input).searchParams
    const before = query.get('latest')
    const hasMore = 'has_more'
    return before === '3.000000'
      ? Response.json({ ok: true, messages: [{ ts: '2.000000' }], [hasMore]: false })
      : Response.json({ ok: true, messages: [{ ts: '3.000000' }], [hasMore]: true })
  })
  await expect(history('C1', '1.000000')).resolves.toStrictEqual([{ ts: '3.000000' }, { ts: '2.000000' }])
})

const reply = (body: string, status = 200) => slackHistory('t', async () => new Response(body, { status }))
test("a Slack error names Slack's reason or the HTTP status", async () => {
  await expect(reply('{"ok":false,"error":"not_in_channel"}')('C1', '0.0')).rejects.toThrow(/not_in_channel/)
  await expect(reply('<html>502</html>', badGateway)('C1', '0.0')).rejects.toThrow(/failed: 502/)
})

test('history rejects malformed messages, non-timestamp ts, repeated cursors, and path-traversal triggers', async () => {
  for (const messages of [['noise'], [{ ts: 3 }], [{ ts: '../escape' }], [{ ts: '1.0', [threadTsKey]: '../x' }]]) {
    await expect(reply(JSON.stringify({ ok: true, messages }))('C1', '0.0')).rejects.toThrow(/malformed message/)
  }
  const looping = slackHistory(
    't',
    async () =>
      new Response(JSON.stringify({ ok: true, messages: [], [responseMetadataKey]: { [nextCursorKey]: 'same' } }))
  )
  await expect(looping('C1', '0.0')).rejects.toThrow(/repeated cursor/)
  const dir = await folder()
  await expect(writeTriggerEvent('secret', join(dir, 'job.json'), slackTrigger('C1', '../../escape'))).rejects.toThrow(
    /Invalid Slack message timestamp/
  )
})

test('a real runner rejected before admission leaves the report cursor unchanged', async () => {
  const dir = await folder()
  const job = join(dir, 'job.json')
  const state = join(dir, 'watch-state.json')
  await writeFile(job, '{}')
  await writeFile(state, JSON.stringify(cursors(['C1', '1.0'])))
  const { io } = fakeIo(channelHistory(['C1', [{ ts: '2.0' }]]))
  await expect(
    pollOnce([{ path: job, channel: 'C1' }], state, { ...io, dispatch: startRun('secret') })
  ).rejects.toThrow(/admission/)
  expect(JSON.parse(await readFile(state, 'utf8'))).toStrictEqual(cursors(['C1', '1.0']))
})

test('a spawned runner that exits before admission fails dispatch', async () => {
  const dir = await folder()
  const job = join(dir, 'job.json')
  const launch = () => {
    const child = fakeRunner()
    setImmediate(() => {
      child.emit('spawn')
      child.emit('exit', 1, null)
    })
    return child
  }
  const trigger = slackTrigger('C1', '9.1')
  await expect(startRun('secret', launch)(job, trigger)).rejects.toThrow(/admission/i)
})

test('a started run gets a signed trigger its job accepts, in the background', async () => {
  const dir = await folder()
  const job = join(dir, 'benny-triage.job.json')
  await writeFile(job, JSON.stringify(benny('C1')))
  const launched: { args: readonly string[]; options: object; unref: boolean }[] = []
  const launch = (_bin: string, args: readonly string[], options: object) => {
    const entry = { args, options, unref: false }
    launched.push(entry)
    const child = fakeRunner(() => {
      entry.unref = true
    })
    setImmediate(() => {
      child.emit('spawn')
      child.emit('message', { type: 'admitted' })
    })
    return child
  }
  const trigger = slackTrigger('C1', '9.1')
  await startRun('secret', launch)(job, trigger)
  const [run] = launched
  expect(run?.options).toStrictEqual({ detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  expect(run?.unref).toBeTruthy()
  const [script, flag, path, event] = run?.args ?? []
  expect(script?.endsWith('run-job.mjs')).toBeTruthy()
  expect([flag, path]).toStrictEqual(['--run', job])
  expect(event).toBe(join(dir, 'events', 'benny-triage.job-9.1.json'))
  expect(await readEvent(await readJob(job), event, 'secret')).toStrictEqual(trigger)
})

test('only Benny jobs can be watched', async () => {
  const dir = await folder()
  const triage = join(dir, 'triage.json')
  const custom = join(dir, 'custom.json')
  await writeFile(triage, JSON.stringify(benny('C9')))
  await writeFile(custom, JSON.stringify({ ...benny('C9'), kind: 'custom' }))
  expect(await watchedJobs([triage])).toStrictEqual([{ path: triage, channel: 'C9' }])
  await expect(watchedJobs([custom])).rejects.toThrow(/is not a Benny job/)
})

test("a channel's first cursor is saved even when another channel's poll fails", async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  await writeFile(state, JSON.stringify(cursors(['C2', '5.0'])))
  const { io } = fakeIo(channelHistory())
  const failing = { ...io, history: async () => Promise.reject(Error('ratelimited')) }
  const jobs = [
    { path: 'new.json', channel: 'C1' },
    { path: 'old.json', channel: 'C2' }
  ]
  await expect(pollOnce(jobs, state, failing)).rejects.toThrow(/ratelimited/)
  expect(JSON.parse(await readFile(state, 'utf8'))).toStrictEqual(cursors(['C2', '5.0'], ['C1', '1700000000.000000']))
})

test('the cursor file is replaced whole, never rewritten in place', async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  const original = JSON.stringify(cursors(['C1', '1.0']))
  await writeFile(state, original)
  const kept = join(dir, 'original-state.json')
  await link(state, kept)
  await pollOnce([{ path: 'a.json', channel: 'C1' }], state, fakeIo(channelHistory(['C1', [{ ts: '2.0' }]])).io)
  expect(await readFile(kept, 'utf8'), 'the original file was never written to').toBe(original)
  expect(JSON.parse(await readFile(state, 'utf8'))).toStrictEqual(cursors(['C1', '2.0']))
  expect((await readdir(dir)).toSorted(), 'no temporary file is left').toStrictEqual([
    'original-state.json',
    'watch-state.json'
  ])
})

test('a final report does not cause a duplicate cursor write', async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  await writeFile(state, JSON.stringify(cursors(['C1', '1.0'])))
  const writes = vi.spyOn(fsLib, 'atomicWrite')
  const { io, started } = fakeIo(channelHistory(['C1', [{ ts: '2.0' }]]))
  await pollOnce([{ path: 'a.json', channel: 'C1' }], state, io)
  expect(started).toHaveLength(1)
  expect(writes.mock.calls.map(([, value]) => String(value))).toStrictEqual([
    `${JSON.stringify(cursors(['C1', '1.0']), null, 2)}\n`,
    `${JSON.stringify(cursors(['C1', '2.0']), null, 2)}\n`
  ])
  expect(JSON.parse(await readFile(state, 'utf8'))).toStrictEqual(cursors(['C1', '2.0']))
})

test('a failed dispatch leaves the last fully admitted report as the durable cursor', async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  await writeFile(state, JSON.stringify(cursors(['C1', '1.0'])))
  const seen: string[] = []
  const io: WatchIo = {
    history: async () => [{ ts: '3.0' }, { ts: '2.0' }],
    dispatch: async (job, trigger) => {
      seen.push(`${job}:${trigger.message_ts}`)
      if (job === 'b.json' && trigger.message_ts === '3.0') throw Error('dispatch failed')
    },
    now: () => nowMs
  }
  const jobs = [
    { path: 'a.json', channel: 'C1' },
    { path: 'b.json', channel: 'C1' }
  ]
  await expect(pollOnce(jobs, state, io)).rejects.toThrow('dispatch failed')
  expect(seen).toStrictEqual(['a.json:2.0', 'b.json:2.0', 'a.json:3.0', 'b.json:3.0'])
  expect(JSON.parse(await readFile(state, 'utf8'))).toStrictEqual(cursors(['C1', '2.0']))
})

test('the cursor moves past messages that are not reports', async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  await writeFile(state, JSON.stringify(cursors(['C1', '1.0'])))
  const { io, started } = fakeIo(channelHistory(['C1', [{ ts: '3.0', subtype: 'channel_join' }, { ts: '2.0' }]]))
  await pollOnce([{ path: 'a.json', channel: 'C1' }], state, io)
  expect(started.length).toBe(1)
  expect(JSON.parse(await readFile(state, 'utf8'))).toStrictEqual(cursors(['C1', '3.0']))
})

test("a cursor moved past non-reports is saved even when a later channel's poll fails", async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  await writeFile(state, JSON.stringify(cursors(['C1', '1.0'], ['C2', '1.0'])))
  const io: WatchIo = {
    ...fakeIo(channelHistory()).io,
    history: async (channel) =>
      channel === 'C1' ? [{ ts: '2.0', subtype: 'channel_join' }] : Promise.reject(Error('down'))
  }
  const jobs = [
    { path: 'a.json', channel: 'C1' },
    { path: 'b.json', channel: 'C2' }
  ]
  await expect(pollOnce(jobs, state, io)).rejects.toThrow(/down/)
  expect(JSON.parse(await readFile(state, 'utf8'))).toStrictEqual(cursors(['C1', '2.0'], ['C2', '1.0']))
})

test('a run that cannot be spawned fails its dispatch, so the report is not marked seen', async () => {
  const dir = await folder()
  const job = join(dir, 'benny-triage.job.json')
  await writeFile(job, JSON.stringify(benny('C1')))
  const launch = () => {
    const child = fakeRunner()
    setImmediate(() => child.emit('error', Object.assign(Error('spawn EAGAIN'), { code: 'EAGAIN' })))
    return child
  }
  const trigger = slackTrigger('C1', '9.1')
  await expect(startRun('secret', launch)(job, trigger)).rejects.toThrow(/EAGAIN/)
})

test("a new channel gets its starting cursor even when an earlier channel's poll fails", async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  await writeFile(state, JSON.stringify(cursors(['A', '1.0'])))
  const io: WatchIo = { ...fakeIo(channelHistory()).io, history: async () => Promise.reject(Error('down')) }
  const jobs = [
    { path: 'a.json', channel: 'A' },
    { path: 'b.json', channel: 'B' }
  ]
  await expect(pollOnce(jobs, state, io)).rejects.toThrow(/down/)
  expect(JSON.parse(await readFile(state, 'utf8'))).toStrictEqual(cursors(['A', '1.0'], ['B', '1700000000.000000']))
})

test('one watcher owns a state file at a time, and the claim ends with its process', async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  const release = await claimState(state)
  await expect(claimState(state)).rejects.toThrow(/Another watcher uses/)
  await expect(claimState(state)).rejects.toThrow(/Another watcher uses/)
  await release()
  const again = await claimState(state)
  await again()
  const holder = spawn(
    process.execPath,
    [
      '-e',
      `import(${JSON.stringify(watchModule)}).then(m => m.claimState(${JSON.stringify(state)})).then(() => { console.log("claimed"); setTimeout(() => {}, 60000); })`
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  )
  await once(holder.stdout, 'data')
  await expect(claimState(state)).rejects.toThrow(/Another watcher uses/)
  const exited = once(holder, 'exit')
  holder.kill('SIGKILL')
  await exited
  const afterCrash = await claimState(state)
  await afterCrash()
})

if (process.platform === 'win32')
  test('a Windows watcher can claim state without a TCP port', async () => {
    const state = join(await folder(), 'watch-state.json')
    const listen = Server.prototype.listen
    const listenSpy = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server,
      ...args: unknown[]
    ) {
      const [address] = args
      if (typeof address === 'number' || (address && typeof address === 'object' && 'port' in address)) {
        throw Object.assign(Error('TCP port is reserved'), { code: 'EACCES' })
      }
      Reflect.apply(listen, this, args)
      return this
    })
    try {
      const release = await claimState(state)
      expect(typeof release).toBe('function')
      await release()
    } finally {
      listenSpy.mockRestore()
    }
  })

test('two watchers claiming at once never both win', async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  for (let round = 0; round < claimRounds; round += 1) {
    const claims = await Promise.allSettled([claimState(state), claimState(state), claimState(state)])
    const won = claims.flatMap((c) => (c.status === 'fulfilled' ? [c.value] : []))
    expect(won.length, `round ${round}`).toBe(1)
    await Promise.all(won.map((release) => release()))
  }
})

test("a watcher's claim covers the state file under every path that reaches it", async () => {
  const dir = await folder()
  const alias = `${dir}-alias`
  await symlink(dir, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const release = await claimState(join(dir, 'watch-state.json'))
  await expect(claimState(join(alias, 'watch-state.json'))).rejects.toThrow(/Another watcher uses/)
  await release()
})

test('a watcher claim is shared across processes with different temporary directories', async ({ onTestFinished }) => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  const alternateTemp = process.platform === 'win32' ? await folder() : await mkdtemp('/tmp/pstack-lock-')
  onTestFinished(() => rm(alternateTemp, { recursive: true, force: true }))
  const release = await claimState(state)
  try {
    const contender = spawn(
      process.execPath,
      [
        '-e',
        `const {claimState} = await import(${JSON.stringify(watchModule)});\n       try { const release = await claimState(${JSON.stringify(state)}); await release(); }\n       catch (error) { console.error(error.message); process.exitCode = 1; }`
      ],
      { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, ['TMPDIR']: alternateTemp } }
    )
    let stderr = ''
    contender.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    const [code] = await once(contender, 'close')
    expect(code).toBe(1)
    expect(stderr).toContain('Another watcher uses')
  } finally {
    await release()
  }
})

test('an empty or malformed saved cursor stops the watcher instead of replaying history', async () => {
  const dir = await folder()
  const state = join(dir, 'watch-state.json')
  for (const cursor of ['', 'yesterday']) {
    await writeFile(state, JSON.stringify(cursors(['C1', cursor])))
    const { io, started } = fakeIo(channelHistory(['C1', [{ ts: '1.000001' }]]))
    await expect(pollOnce([{ path: 'a.json', channel: 'C1' }], state, io)).rejects.toThrow(/Invalid watcher state/)
    expect(started.length).toBe(0)
  }
})

test('watch-slack exits on fatal errors, backs off on transient errors, and releases on abort', async () => {
  const dir = await folder()
  const jobFile = join(dir, 'benny.json')
  const statePath = join(dir, 'watch-state.json')
  await writeFile(jobFile, JSON.stringify(benny('C1')))
  await writeFile(statePath, JSON.stringify(cursors(['C1', '100.000000'])))
  const intervalSeconds = 5
  const baseDelayMs = 5000
  const firstBackoffMs = 10_000
  const secondBackoffMs = 20_000
  const stopAfterWaits = 3
  let released = 0
  const fatalCode = await watchSlack(
    { once: false, intervalSeconds, paths: [jobFile] },
    {
      claim: async () => async () => {
        released += 1
      },
      io: {
        history: async () => {
          throw new FatalWatchError('Slack conversations.history failed: invalid_auth')
        },
        dispatch: async () => undefined,
        now: () => nowMs
      },
      log: () => undefined
    }
  )
  expect(fatalCode).toBe(1)
  expect(released).toBe(1)

  const delays: number[] = []
  const controller = new AbortController()
  let polls = 0
  const stoppedCode = await watchSlack(
    { once: false, intervalSeconds, paths: [jobFile] },
    {
      claim: async () => async () => {
        released += 1
      },
      signal: controller.signal,
      io: {
        history: async () => {
          polls += 1
          if (polls <= 2) throw Error('transient outage')
          return []
        },
        dispatch: async () => undefined,
        now: () => nowMs
      },
      log: () => undefined,
      wait: async (ms, signal) => {
        delays.push(ms)
        if (delays.length >= stopAfterWaits) {
          controller.abort()
          signal?.throwIfAborted()
        }
      }
    }
  )
  expect(stoppedCode).toBe(0)
  expect(released).toBe(2)
  expect(delays).toEqual([firstBackoffMs, secondBackoffMs, baseDelayMs])
})

test('watchSlack uses default stdout logging and real abortable sleep when deps omit them', async () => {
  const dir = await folder()
  const jobPath = join(dir, 'job.json')
  const statePath = join(dir, 'watch-state.json')
  await writeFile(jobPath, JSON.stringify(benny('C1')))
  await writeFile(statePath, JSON.stringify(cursors(['C1', '100.000000'])))
  const controller = new AbortController()
  const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  const pollIntervalSeconds = 0.01
  let polls = 0
  const io = {
    history: vi.fn(async () => {
      polls += 1
      if (polls === 1) return [{ ts: '1700000001.000000' }]
      controller.abort()
      return []
    }),
    dispatch: vi.fn(async () => undefined),
    now: () => nowMs
  }
  try {
    const code = await watchSlack(
      { once: false, intervalSeconds: pollIntervalSeconds, paths: [jobPath] },
      { io, signal: controller.signal }
    )
    expect(code).toBe(0)
    expect(polls).toBe(2)
    expect(stdoutSpy).toHaveBeenCalled()
  } finally {
    stdoutSpy.mockRestore()
  }
})

test('slackHistory rejects malformed thread timestamps and distinguishes unauthorized HTTP errors', async () => {
  const okStatus = 200
  const unauthorizedStatus = 401
  const serverErrorStatus = 500
  const history = slackHistory(
    'xoxb-test',
    async () =>
      new Response(JSON.stringify({ ok: true, messages: [{ ts: '1700000001.000000', [threadTsKey]: '../bad' }] }), {
        status: okStatus
      })
  )
  await expect(history('C123', '0.0')).rejects.toThrow(/malformed message/)
  const unauthorized = slackHistory('xoxb-test', async () => new Response('denied', { status: unauthorizedStatus }))
  await expect(unauthorized('C123', '0.0')).rejects.toBeInstanceOf(FatalWatchError)
  const serverError = slackHistory('xoxb-test', async () => new Response('down', { status: serverErrorStatus }))
  await expect(serverError('C123', '0.0')).rejects.toThrow(/failed: 500/)
})
