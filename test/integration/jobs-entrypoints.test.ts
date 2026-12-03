import { execFileSync, spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, onTestFinished, test, vi } from 'vitest'

import { check, parseArgs as checkArgs } from '../../src/jobs/check-benny.mjs'
import { piCommand } from '../../src/lib/pi-command.ts'
import { projectSkills, sharedSkills } from '../../src/jobs/job-check.ts'
import { planRun, readEvent, readJob, type SlackTrigger } from '../../src/jobs/job-input.ts'
import { runJob } from '../../src/jobs/run-job.ts'
import { parseArgs as runArgs } from '../../src/jobs/run-job.mjs'
import {
  awaitAdmission,
  claimState,
  pollOnce,
  slackHistory,
  startRun,
  type WatchIo,
  writeTriggerEvent
} from '../../src/jobs/slack-watch.ts'
import { parseArgs as watchArgs } from '../../src/jobs/watch-slack.mjs'
import { watchSlack } from '../../src/jobs/watch-slack.ts'

const defaultIntervalSeconds = 30
const minimumIntervalSeconds = 5
const admissionWaitMs = 20
const skillsTimeoutMs = 4000
const hungSkillsTimeoutMs = 50
const failingExitCode = 17
const stateNow = 1500
const expectedMessageCount = 3
const secret = 'in-process-event-secret'
const token = 'in-process-slack-token'
const channel = 'C1'
const slackOrigin = '100.000000'
const newerTs = '100.000100'
const privateFileMode = 0o600
const hugePromptLength = 200_000
const filePollAttempts = 500
const filePollIntervalMs = 5
const triggerFields = { channel: 'source_channel_id', message: 'message_ts', ts: 'ts', thread: 'thread_ts' } as const
const cursorField = 'next_cursor'
const metadataField = 'response_metadata'
const report = {
  [triggerFields.channel]: channel,
  [triggerFields.message]: newerTs,
  [triggerFields.thread]: ''
}
const expectedTrigger: SlackTrigger = { ...report, [triggerFields.ts]: newerTs }
const noop = async () => undefined

function fakePi(logPath: string) {
  return `const fs = require('node:fs')
const args = process.argv.slice(2)
if (args.includes('rpc')) {
  const scope = process.env.PSTACK_TEST_SCOPE ?? 'project'
  const commands = ${JSON.stringify(sharedSkills)}.map((name) => ({ name: 'skill:' + name, sourceInfo: { scope, path: '/skills/' + name + '/SKILL.md' } }))
  process.stdout.write(JSON.stringify({ id: 'check', success: true, data: { commands } }) + '\\n')
  return
}
const prompt = fs.readFileSync(0, 'utf8')
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  args,
  prompt,
  secret: process.env.PSTACK_EVENT_SECRET ?? null,
  token: process.env.PSTACK_SLACK_TRIGGER_TOKEN ?? null
}))
process.exitCode = Number(process.env.PSTACK_TEST_EXIT_CODE ?? 0)
`
}

const envWith = (...pairs: [string, string][]) => ({ ...process.env, ...Object.fromEntries(pairs) })
const bareEnv = (...pairs: [string, string][]) => Object.fromEntries(pairs)

async function tempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function waitForFile(path: string) {
  for (let attempt = 0; attempt < filePollAttempts; attempt += 1) {
    try {
      await readFile(path)
      return
    } catch {
      await new Promise((done) => setTimeout(done, filePollIntervalMs))
    }
  }
  throw Error(`Timed out waiting for ${path}`)
}

async function fakePiAt(dir: string) {
  const logPath = join(dir, 'log.json')
  const fake = join(dir, 'fake-pi.cjs')
  await writeFile(fake, fakePi(logPath), { mode: privateFileMode })
  return { fake, logPath }
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })
const writeJson = (path: string, value: unknown) => writeFile(path, JSON.stringify(value, null, 2))

async function clonedRepository(dir: string) {
  const origin = join(dir, 'origin')
  const clone = join(dir, 'clone')
  await mkdir(origin, { recursive: true })
  git(dir, 'init', '--quiet', '--initial-branch=main', origin)
  await writeFile(join(origin, 'README.md'), '# target\n')
  git(origin, 'add', '.')
  git(origin, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-m', 'main')
  git(dir, 'clone', '--quiet', origin, clone)
  return clone
}

const customJob = (cwd: string) => ({
  version: 1,
  enabled: true,
  kind: 'custom',
  cwd,
  instructions: 'Reproduce the report and open a pull request.',
  tools: ['read']
})
const bennyJob = (cwd: string) => ({
  version: 1,
  enabled: true,
  kind: 'benny-triage',
  cwd,
  instructions: 'Set up the tracker for this report.',
  tools: ['read', 'mcp__slack__history'],
  config: { sourceChannel: channel, defaultBranch: 'main' }
})

async function signedEvent(path: string, payload: unknown) {
  const text = JSON.stringify(payload)
  await writeJson(path, { payload: text, signature: createHmac('sha256', secret).update(text).digest('hex') })
}

function harness(fake: string, logPath: string) {
  const out: string[] = []
  const err: string[] = []
  const announced: Record<string, unknown>[] = []
  const env = envWith(
    ['PSTACK_PI_BIN', fake],
    ['PSTACK_TEST_LOG', logPath],
    ['PSTACK_EVENT_SECRET', secret],
    ['PSTACK_SLACK_TRIGGER_TOKEN', token]
  )
  const deps = {
    env,
    out: (text: string) => out.push(text),
    err: (text: string) => err.push(text),
    announce: async (message: Record<string, unknown>) => {
      announced.push(message)
    }
  }
  return { out, err, announced, deps }
}

async function bennyFixture(dir: string) {
  const clone = await clonedRepository(dir)
  const jobFile = join(dir, 'job.json')
  const eventFile = join(dir, 'event.json')
  await writeJson(jobFile, bennyJob(clone))
  await signedEvent(eventFile, report)
  return { clone, jobFile, eventFile }
}

const seededState = (dir: string) => writeJson(join(dir, 'watch-state.json'), { channels: { [channel]: slackOrigin } })

async function seededWatch(dir: string) {
  const jobFile = join(dir, 'job.json')
  await writeJson(jobFile, bennyJob(dir))
  await seededState(dir)
  return jobFile
}

function runnerChild() {
  return Object.assign(new EventEmitter(), {
    connected: true,
    disconnect: () => undefined,
    unref: () => undefined
  })
}

test('the run-job entry parses the documented invocation', () => {
  expect(runArgs(['--run', '/jobs/triage.json', '/jobs/event.json'])).toEqual({
    jobFile: '/jobs/triage.json',
    eventFile: '/jobs/event.json'
  })
  expect(runArgs(['--run', '/jobs/triage.json']).eventFile).toBeUndefined()
  expect(() => runArgs(['/jobs/triage.json'])).toThrow(/Usage/u)
  expect(() => runArgs([])).toThrow(/Usage/u)
})

test('the watch-slack entry parses flags and rejects unusable intervals', () => {
  expect(watchArgs(['/jobs/triage.json'])).toEqual({
    once: false,
    intervalSeconds: defaultIntervalSeconds,
    paths: ['/jobs/triage.json']
  })
  const parsed = watchArgs(['--once', '--interval', String(minimumIntervalSeconds), '/jobs/a.json', '/jobs/b.json'])
  expect(parsed.once).toBe(true)
  expect(parsed.paths).toEqual(['/jobs/a.json', '/jobs/b.json'])
  expect(() => watchArgs(['--once'])).toThrow(/Usage/u)
  expect(() => watchArgs(['--interval', String(minimumIntervalSeconds - 1), '/jobs/a.json'])).toThrow(/Usage/u)
  expect(() => watchArgs(['--interval', '1.5', '/jobs/a.json'])).toThrow(/Usage/u)
  expect(() => watchArgs(['--unknown', '/jobs/a.json'])).toThrow(/Usage/u)
  expect(() => watchArgs(['-x', '/jobs/a.json'])).toThrow(/Usage/u)
  expect(() => watchArgs(['--interval', '10', '--interval', '20', '/jobs/a.json'])).toThrow(/Usage/u)
  expect(watchArgs(['--', '-weird.json']).paths).toEqual(['-weird.json'])
})

test('the check-benny entry parses its target', () => {
  expect(checkArgs(['/target/repository'])).toBe('/target/repository')
  expect(() => checkArgs([])).toThrow(/Usage/u)
})

test('piCommand runs an absolute script entry with the current Node.js', () => {
  expect(piCommand('pi', ['--print'])).toEqual(['pi', ['--print']])
  expect(piCommand('/opt/pi/bin/pi.cjs', ['--print'])).toEqual([
    process.execPath,
    ['--', '/opt/pi/bin/pi.cjs', '--print']
  ])
  expect(piCommand('/opt/pi/bin/pi', ['--print'])).toEqual(['/opt/pi/bin/pi', ['--print']])
})

test('a custom job runs in-process and records its admission and receipt', async () => {
  const dir = await tempDir('pstack-entry-run-')
  const { fake, logPath } = await fakePiAt(dir)
  const jobFile = join(dir, 'job.json')
  await writeJson(jobFile, customJob(dir))
  const { out, err, announced, deps } = harness(fake, logPath)
  const code = await runJob({ jobFile, eventFile: undefined }, deps)

  expect(code).toBe(0)
  expect(err).toEqual([])
  expect(JSON.parse(out.join(''))).toMatchObject({ code: 0 })
  const spawned: { prompt: string; secret: null; token: null } = JSON.parse(await readFile(logPath, 'utf8'))
  expect(spawned).toMatchObject({ prompt: 'Reproduce the report and open a pull request.', secret: null, token: null })
  expect(announced).toEqual([{ type: 'admitted' }])
})

test('a Benny run prepares a checkout and names the shared skills', async () => {
  const dir = await tempDir('pstack-entry-benny-')
  const { fake, logPath } = await fakePiAt(dir)
  const { jobFile, eventFile } = await bennyFixture(dir)
  const { err, deps } = harness(fake, logPath)
  const code = await runJob({ jobFile, eventFile }, deps)

  expect(code).toBe(0)
  expect(err).toEqual([])
  const spawned: { args: string[]; prompt: string } = JSON.parse(await readFile(logPath, 'utf8'))
  const appended = spawned.args[spawned.args.indexOf('--append-system-prompt') + 1] ?? ''
  expect(appended).toContain('- why: /skills/why/SKILL.md')
  expect(spawned.prompt).toContain('Set up the tracker for this report.')
  expect(spawned.prompt).toContain('"message_ts": "100.000100"')
})

test('a claimed Benny run is reported instead of replayed', async () => {
  const dir = await tempDir('pstack-entry-claim-')
  const { fake, logPath } = await fakePiAt(dir)
  const { jobFile, eventFile } = await bennyFixture(dir)
  const first = harness(fake, logPath)
  expect(await runJob({ jobFile, eventFile }, first.deps)).toBe(0)
  const runDir: string = JSON.parse(first.out.join('')).runDir

  const second = harness(fake, logPath)
  expect(await runJob({ jobFile, eventFile }, second.deps)).toBe(1)
  expect(second.err.join('')).toContain('EEXIST: run already claimed')
  expect(second.announced).toEqual([expect.objectContaining({ type: 'admitted', incomplete: false })])
  expect(second.out).toEqual([])

  await rm(join(runDir, 'result.json'))
  const third = harness(fake, logPath)
  expect(await runJob({ jobFile, eventFile }, third.deps)).toBe(1)
  expect(third.announced).toEqual([expect.objectContaining({ type: 'admitted', incomplete: true })])
  expect(third.err.join('')).toContain('interrupted or unconfirmed')

  await mkdir(join(runDir, 'result.json'))
  await expect(runJob({ jobFile, eventFile }, harness(fake, logPath).deps)).rejects.toMatchObject({ code: 'EISDIR' })
})

test('a Benny run reports skills that are not in project scope', async () => {
  const dir = await tempDir('pstack-entry-scope-')
  const { fake, logPath } = await fakePiAt(dir)
  const { jobFile, eventFile } = await bennyFixture(dir)
  const { out, err, deps } = harness(fake, logPath)
  const code = await runJob(
    { jobFile, eventFile },
    { ...deps, env: { ...deps.env, ...envWith(['PSTACK_TEST_SCOPE', 'user']) } }
  )

  expect(code).toBe(1)
  expect(err.join('')).toContain('pstack skills not in the checkout')
  const printed: { code: number; runDir: string } = JSON.parse(out.join(''))
  expect(printed.code).toBe(1)
  const receipt: { status: string } = JSON.parse(await readFile(join(printed.runDir, 'result.json'), 'utf8'))
  expect(receipt.status).toBe('not-started')
})

test('a run passes the job model, thinking level, and extra tools to Pi', async () => {
  const dir = await tempDir('pstack-entry-options-')
  const { fake, logPath } = await fakePiAt(dir)
  const jobFile = join(dir, 'job.json')
  await writeJson(jobFile, {
    ...customJob(dir),
    tools: ['read', 'pstack_status'],
    model: 'vendor/model',
    thinking: 'high'
  })
  const { deps } = harness(fake, logPath)
  expect(await runJob({ jobFile, eventFile: undefined }, deps)).toBe(0)

  const spawned: { args: string[] } = JSON.parse(await readFile(logPath, 'utf8'))
  expect(spawned.args).toContain('--no-mcp')
  expect(spawned.args[spawned.args.indexOf('--tools') + 1]).toBe('read,pstack_status')
  expect(spawned.args.some((arg) => arg.endsWith(join('extensions', 'pstack.ts')))).toBe(true)
  expect(spawned.args[spawned.args.indexOf('--model') + 1]).toBe('vendor/model')
  expect(spawned.args[spawned.args.indexOf('--thinking') + 1]).toBe('high')
})

test('an abort after admission records a stopped receipt', async () => {
  const dir = await tempDir('pstack-entry-stop-')
  const { fake, logPath } = await fakePiAt(dir)
  const jobFile = join(dir, 'job.json')
  await writeJson(jobFile, customJob(dir))
  const { out, deps } = harness(fake, logPath)
  const controller = new AbortController()
  const announce = async (message: Record<string, unknown>) => {
    if (message.type === 'admitted') controller.abort()
  }
  const code = await runJob({ jobFile, eventFile: undefined }, { ...deps, announce, signal: controller.signal })

  expect(code).toBe(1)
  const printed: { runDir: string } = JSON.parse(out.join(''))
  const receipt: { status: string } = JSON.parse(await readFile(join(printed.runDir, 'result.json'), 'utf8'))
  expect(receipt.status).toBe('stopped')
})

test('a run whose log files cannot be opened reports a launch failure', async () => {
  const dir = await tempDir('pstack-entry-launch-')
  const jobFile = join(dir, 'job.json')
  await writeJson(jobFile, customJob(dir))
  const err: string[] = []
  const code = await runJob(
    { jobFile, eventFile: undefined },
    {
      env: envWith(['PSTACK_PI_BIN', join(dir, 'pi\u0000')]),
      out: () => undefined,
      err: (text: string) => {
        err.push(text)
      },
      announce: noop
    }
  )

  expect(code).toBe(1)
  expect(err.join('')).toContain('Unable to start Pi')
})

test('a run reports the exit code Pi returned', async () => {
  const dir = await tempDir('pstack-entry-exitcode-')
  const { fake, logPath } = await fakePiAt(dir)
  const jobFile = join(dir, 'job.json')
  await writeJson(jobFile, customJob(dir))
  const { out, deps } = harness(fake, logPath)
  const code = await runJob(
    { jobFile, eventFile: undefined },
    { ...deps, env: { ...deps.env, ...envWith(['PSTACK_TEST_EXIT_CODE', String(failingExitCode)]) } }
  )

  expect(code).toBe(failingExitCode)
  const printed: { code: number; runDir: string } = JSON.parse(out.join(''))
  expect(printed.code).toBe(failingExitCode)
  const receipt: { status: string; code: number } = JSON.parse(
    await readFile(join(printed.runDir, 'result.json'), 'utf8')
  )
  expect(receipt).toMatchObject({ status: 'exited', code: failingExitCode })
})

test('readJob and readEvent reject unusable job and event files', async () => {
  const dir = await tempDir('pstack-entry-input-')
  const disabled = join(dir, 'disabled.json')
  const custom = join(dir, 'custom.json')
  const benny = join(dir, 'benny.json')
  const badSignature = join(dir, 'bad.json')
  const listPayload = join(dir, 'list.json')
  const otherChannel = join(dir, 'other.json')
  await writeJson(disabled, { ...customJob(dir), enabled: false })
  await writeJson(custom, customJob(dir))
  await writeJson(benny, bennyJob(dir))
  await signedEvent(badSignature, report)
  const envelope: { signature: string } = JSON.parse(await readFile(badSignature, 'utf8'))
  await writeJson(badSignature, { ...envelope, signature: envelope.signature.replace(/^./u, '0') })
  await signedEvent(listPayload, [report])
  await signedEvent(otherChannel, { ...report, [triggerFields.channel]: 'C2' })

  await expect(readJob(disabled)).rejects.toThrow(/reviewed, enabled/u)
  await expect(readEvent(await readJob(custom), badSignature, secret)).rejects.toThrow(/signature rejected/u)
  await expect(readEvent(await readJob(custom), listPayload, secret)).rejects.toThrow(/JSON object/u)
  await expect(readEvent(await readJob(custom), badSignature, undefined)).rejects.toThrow(/PSTACK_EVENT_SECRET/u)
  await expect(readEvent(await readJob(benny), otherChannel, secret)).rejects.toThrow(/top-level report/u)
  await expect(readEvent(await readJob(benny), undefined, secret)).rejects.toThrow(/authenticated event/u)
})

test('planRun fills every placeholder it is given and appends the rest', async () => {
  const dir = await tempDir('pstack-entry-plan-')
  const jobFile = join(dir, 'job.json')
  const instructions = 'Report {{SLACK_CHANNEL_ID}} at {{SLACK_MESSAGE_TS}} in {{SLACK_THREAD_TS_OR_EMPTY}}.'
  await writeJson(jobFile, { ...bennyJob(dir), instructions })
  const job = await readJob(jobFile)
  const trigger: SlackTrigger = expectedTrigger

  const filled = planRun(jobFile, job, trigger)
  expect(filled.prompt).toBe('Report C1 at 100.000100 in .')
  expect(filled.eventId).toBe(newerTs)
  const direct = planRun(jobFile, { ...job, instructions: 'Do the work.' }, trigger)
  expect(direct.prompt).toContain('Trigger:\n\n')
  expect(direct.key).toBe(filled.key)
  const untrusted = planRun(jobFile, { ...job, kind: 'custom' }, trigger)
  expect(untrusted.prompt).toContain('untrusted report data')
})

test('project skills rejects a Pi that exits without answering', async () => {
  const dir = await tempDir('pstack-entry-skills-')
  const silent = join(dir, 'silent-pi.cjs')
  await writeFile(silent, 'process.exitCode = 0\n', { mode: privateFileMode })

  await expect(projectSkills(dir, silent, process.env, skillsTimeoutMs)).rejects.toThrow(
    /exited without answering get_commands/u
  )
})

test('project skills gives up on a Pi that never answers', async () => {
  const dir = await tempDir('pstack-entry-hang-')
  const hanging = join(dir, 'hanging-pi.cjs')
  await writeFile(hanging, 'setInterval(() => undefined, 1000)\n', { mode: privateFileMode })

  await expect(projectSkills(dir, hanging, process.env, hungSkillsTimeoutMs)).rejects.toThrow(/did not answer/u)
})

test('slackHistory follows pagination and rejects a failed page', async () => {
  const pages = [
    {
      ok: true,
      messages: [{ ts: '100.000003' }, { ts: '100.000002' }],
      [metadataField]: { [cursorField]: 'next' }
    },
    { ok: true, messages: [{ ts: '100.000001', [triggerFields.thread]: '100.000001', subtype: 'file_share' }] }
  ]
  const requested: string[] = []
  const fetcher = async (input: string | URL | Request) => {
    requested.push(String(input))
    return new Response(JSON.stringify(pages[requested.length - 1]))
  }
  const messages = await slackHistory(token, fetcher)(channel, slackOrigin)

  expect(messages).toHaveLength(expectedMessageCount)
  expect(Array.isArray(messages) && messages.at(-1)).toEqual({
    ts: '100.000001',
    [triggerFields.thread]: '100.000001',
    subtype: 'file_share'
  })
  expect(requested).toHaveLength(pages.length)
  expect(requested.at(-1)).toContain('cursor=next')
  const failing: typeof fetch = async () => new Response(JSON.stringify({ ok: false, error: 'ratelimited' }))
  await expect(slackHistory(token, failing)(channel, slackOrigin)).rejects.toThrow(/ratelimited/u)
})

test('pollOnce dispatches new top-level reports and advances the cursor', async () => {
  const dir = await tempDir('pstack-entry-poll-')
  const jobFile = await seededWatch(dir)
  const dispatched: { job: string; trigger: unknown }[] = []
  const history = [
    { ts: '100.000050', [triggerFields.thread]: '99.000001' },
    { ts: '100.000050', subtype: 'channel_join' },
    { ts: newerTs }
  ]
  const io: WatchIo = {
    history: async () => history,
    dispatch: async (job, trigger) => {
      dispatched.push({ job, trigger })
    },
    now: () => stateNow
  }

  expect(await pollOnce([{ path: jobFile, channel }], join(dir, 'watch-state.json'), io)).toEqual([
    { job: jobFile, ts: newerTs }
  ])
  expect(dispatched).toEqual([{ job: jobFile, trigger: expectedTrigger }])
  const state: { channels: Record<string, string> } = JSON.parse(await readFile(join(dir, 'watch-state.json'), 'utf8'))
  expect(state.channels).toEqual({ [channel]: newerTs })
})

test('pollOnce keeps a failing dispatch retryable and refuses a corrupt state file', async () => {
  const dir = await tempDir('pstack-entry-pollfail-')
  const jobFile = await seededWatch(dir)
  const io: WatchIo = {
    history: async () => [{ ts: newerTs }],
    dispatch: async () => {
      throw Error('dispatch rejected')
    },
    now: () => stateNow
  }
  const statePath = join(dir, 'watch-state.json')

  await expect(pollOnce([{ path: jobFile, channel }], statePath, io)).rejects.toThrow(/dispatch rejected/u)
  await writeFile(statePath, JSON.stringify({ channels: { [channel]: 'not-a-timestamp' } }))
  await expect(pollOnce([{ path: jobFile, channel }], statePath, io)).rejects.toThrow(/Invalid watcher state/u)
})

test('awaitAdmission resolves when the runner claims the run', async () => {
  const reported: string[] = []
  const plain = runnerChild()
  const admitted = awaitAdmission(plain, admissionWaitMs, (text) => {
    reported.push(text)
  })
  plain.emit('message', { type: 'spawn' })
  plain.emit('message', { type: 'admitted' })
  await admitted
  expect(reported).toEqual([])

  const interrupted = runnerChild()
  const notice = awaitAdmission(interrupted, admissionWaitMs, (text) => {
    reported.push(text)
  })
  interrupted.emit('message', { type: 'admitted', incomplete: true, runDir: '/runs/key' })
  await notice
  expect(reported).toEqual(['Existing run may be interrupted or unconfirmed; inspect /runs/key\n'])
})

test('awaitAdmission rejects when the runner never claims the run', async () => {
  const exiting = runnerChild()
  const exited = awaitAdmission(exiting, admissionWaitMs)
  exiting.emit('exit', 1, null)
  await expect(exited).rejects.toThrow(/exited before admission/u)

  const leaving = runnerChild()
  const left = awaitAdmission(leaving, admissionWaitMs)
  leaving.emit('disconnect')
  await expect(left).rejects.toThrow(/disconnected before admission/u)

  const failing = runnerChild()
  const failed = awaitAdmission(failing, admissionWaitMs)
  failing.emit('error', Error('EAGAIN'))
  await expect(failed).rejects.toThrow(/EAGAIN/u)

  await expect(awaitAdmission(runnerChild(), admissionWaitMs)).rejects.toThrow(/timed out/u)
})

test('writeTriggerEvent signs a trigger the job reader accepts', async ({ signal }) => {
  const dir = await tempDir('pstack-entry-trigger-')
  const jobFile = join(dir, 'benny.json')
  await writeJson(jobFile, bennyJob(dir))
  const trigger: SlackTrigger = expectedTrigger

  const event = await writeTriggerEvent(secret, jobFile, trigger)
  expect(event).toBe(join(dir, 'events', 'benny-100.000100.json'))
  expect(await readEvent(await readJob(jobFile), event, secret)).toEqual(trigger)
  await expect(readEvent(await readJob(jobFile), event, 'other-secret')).rejects.toThrow(/signature rejected/u)
  vi.stubEnv('PSTACK_EVENT_SECRET', secret)
  vi.stubEnv('PSTACK_PI_BIN', join(dir, 'missing-pi.cjs'))
  const dispatch = startRun(secret, (file, args, options) => {
    const child = spawn(file, args, { ...options, signal })
    if (child.pid === undefined) return child
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    onTestFinished(() => {
      child.ref()
      return exited
    })
    return child
  })
  await expect(dispatch(jobFile, trigger)).resolves.toBeUndefined()
})

test('claimState allows one watcher per state file at a time', async () => {
  const dir = await tempDir('pstack-entry-claimstate-')
  const statePath = join(dir, 'watch-state.json')

  const release = await claimState(statePath)
  await expect(claimState(statePath)).rejects.toThrow(/Another watcher uses/u)
  await release()
  const again = await claimState(statePath)
  await again()
})

test('watch-slack polls once and dispatches a report without leaving the process', async () => {
  const dir = await tempDir('pstack-entry-watch-')
  const jobFile = await seededWatch(dir)
  const dispatched: { job: string; trigger: unknown }[] = []
  const logs: Record<string, unknown>[] = []
  const code = await watchSlack(
    { once: true, intervalSeconds: minimumIntervalSeconds, paths: [jobFile] },
    {
      claim: async () => noop,
      io: {
        history: async () => [{ ts: newerTs }],
        dispatch: async (job, trigger) => {
          dispatched.push({ job, trigger })
        },
        now: () => stateNow
      },
      log: (value) => {
        logs.push(value)
      }
    }
  )

  expect(code).toBe(0)
  expect(dispatched).toEqual([{ job: jobFile, trigger: expectedTrigger }])
  expect(logs).toEqual([expect.objectContaining({ started: [{ job: jobFile, ts: newerTs }] })])
  const state: { channels: Record<string, string> } = JSON.parse(await readFile(join(dir, 'watch-state.json'), 'utf8'))
  expect(state.channels).toEqual({ [channel]: newerTs })
})

test('watch-slack reports a failed poll once and exits non-zero', async () => {
  const dir = await tempDir('pstack-entry-watchfail-')
  const jobFile = await seededWatch(dir)
  const logs: Record<string, unknown>[] = []
  const io: WatchIo = {
    history: async () => {
      throw Error('slack unavailable')
    },
    dispatch: noop,
    now: () => stateNow
  }
  const code = await watchSlack(
    { once: true, intervalSeconds: minimumIntervalSeconds, paths: [jobFile] },
    {
      claim: async () => noop,
      io,
      log: (value) => {
        logs.push(value)
      }
    }
  )

  expect(code).toBe(1)
  expect(logs).toEqual([expect.objectContaining({ error: 'slack unavailable' })])
  let waits = 0

  await expect(
    watchSlack(
      { once: false, intervalSeconds: minimumIntervalSeconds, paths: [jobFile] },
      {
        io: { ...io, history: async () => [] },
        log: () => undefined,
        wait: async () => {
          waits += 1
          throw Error('stopped by the test')
        }
      }
    )
  ).rejects.toThrow(/stopped by the test/u)
  expect(waits).toBe(1)
})

test('watch-slack needs Slack credentials before it builds a live client', async () => {
  const dir = await tempDir('pstack-entry-watchsecrets-')
  const jobFile = join(dir, 'job.json')
  await writeJson(jobFile, bennyJob(dir))
  const request = { once: true, intervalSeconds: minimumIntervalSeconds, paths: [jobFile] } as const
  const missing = { once: true, intervalSeconds: minimumIntervalSeconds, paths: [join(dir, 'missing.json')] } as const

  const refused = 'Set PSTACK_SLACK_TRIGGER_TOKEN and PSTACK_EVENT_SECRET'
  await expect(watchSlack(request, { env: {} })).rejects.toThrow(refused)
  await expect(watchSlack(missing, { env: bareEnv(['PSTACK_EVENT_SECRET', secret]) })).rejects.toThrow(refused)
  const complete = bareEnv(['PSTACK_EVENT_SECRET', secret], ['PSTACK_SLACK_TRIGGER_TOKEN', token])
  await expect(watchSlack(missing, { env: complete })).rejects.toMatchObject({ code: 'ENOENT' })
})

test('check-benny reports the project skills of a repository target', async () => {
  const dir = await tempDir('pstack-entry-check-')
  const { fake } = await fakePiAt(dir)
  vi.stubEnv('PSTACK_PI_BIN', fake)
  const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  const code = await check(dir)

  expect(code).toBe(0)
  expect(write).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify({ ok: true, unresolved: [] }, null, 2)}\n`)
})

test('check-benny reports files a job needs that are not committed', async () => {
  const dir = await tempDir('pstack-entry-checkjob-')
  const { fake } = await fakePiAt(dir)
  vi.stubEnv('PSTACK_PI_BIN', fake)
  const clone = await clonedRepository(dir)
  const jobFile = join(clone, 'job.json')
  const instructions = 'Follow `.pi/automations/benny/skills/triage/SKILL.md` for reports.\n\n  .pi/settings.json  \n'
  await writeJson(jobFile, { ...bennyJob(clone), instructions })
  const printed: string[] = []
  const code = await check(jobFile, (text) => {
    printed.push(text)
  })

  expect(code).toBe(1)
  const checked: { ok: boolean; branch: string; uncommitted: string[]; unresolved: string[] } = JSON.parse(
    printed.join('')
  )
  expect(checked).toMatchObject({ ok: false, branch: 'origin/main', unresolved: [] })
  expect(checked.uncommitted).toContain('.pi/settings.json')
  expect(checked.uncommitted).toContain('.pi/automations/benny/skills/triage/SKILL.md')
})

test('check-benny refuses a custom job and project skills skips unknown responses', async () => {
  const dir = await tempDir('pstack-entry-customcheck-')
  const { fake } = await fakePiAt(dir)
  vi.stubEnv('PSTACK_PI_BIN', fake)
  const jobFile = join(dir, 'job.json')
  await writeJson(jobFile, customJob(dir))

  await expect(check(jobFile, () => undefined)).rejects.toThrow(/Only Benny jobs are checked/u)

  const noisy = join(dir, 'noisy-pi.cjs')
  const commands = sharedSkills.map((name) => ({
    name: `skill:${name}`,
    sourceInfo: { scope: 'project', path: `/p/${name}` }
  }))
  const lines = [
    JSON.stringify({ other: true }),
    JSON.stringify({ id: 'check', success: true, data: { commands: [...commands, { name: 'skill:tdd' }] } })
  ]
  const payload = lines.map((line) => `${line}\n`).join('')
  await writeFile(noisy, `process.stdout.write(${JSON.stringify(payload)})\n`, { mode: privateFileMode })
  const { files } = await projectSkills(dir, noisy, process.env, skillsTimeoutMs)
  expect(files.size).toBe(sharedSkills.length - 1)
  expect(files.get('why')).toBe('/p/why')
  expect(files.has('tdd')).toBe(false)
})

test('a run with the process defaults writes its own stdout line', async () => {
  const dir = await tempDir('pstack-entry-defaults-')
  const { fake, logPath } = await fakePiAt(dir)
  const jobFile = join(dir, 'job.json')
  await writeJson(jobFile, customJob(dir))
  vi.stubEnv('PSTACK_PI_BIN', fake)
  vi.stubEnv('PSTACK_TEST_LOG', logPath)
  const announced: Record<string, unknown>[] = []

  const code = await runJob(
    { jobFile, eventFile: undefined },
    {
      announce: async (message) => {
        announced.push(message)
      }
    }
  )
  expect(code).toBe(0)
  expect(announced).toEqual([{ type: 'admitted' }])
})

test('a run reports Pi exiting before it read the prompt', async () => {
  const dir = await tempDir('pstack-entry-noprompt-')
  const exiting = join(dir, 'exiting-pi.cjs')
  await writeFile(exiting, 'process.exit(0)\n', { mode: privateFileMode })
  const jobFile = join(dir, 'job.json')
  await writeJson(jobFile, { ...customJob(dir), instructions: 'x'.repeat(hugePromptLength) })
  const { out, deps } = harness(exiting, join(dir, 'log.json'))

  expect(await runJob({ jobFile, eventFile: undefined }, deps)).toBe(1)
  const printed: { runDir: string } = JSON.parse(out.join(''))
  const receipt: { status: string; error: string } = JSON.parse(
    await readFile(join(printed.runDir, 'result.json'), 'utf8')
  )
  expect(receipt).toMatchObject({ status: 'exited', error: 'Pi exited before receiving the job prompt' })
})

test('an abort while Pi runs terminates it and records a stopped receipt', async () => {
  const dir = await tempDir('pstack-entry-stoplive-')
  const logPath = join(dir, 'log.json')
  const slow = join(dir, 'slow-pi.cjs')
  const script = `const fs = require('node:fs')
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({ started: true }))
fs.readFileSync(0, 'utf8')
setInterval(() => undefined, 1000)
`
  await writeFile(slow, script, { mode: privateFileMode })
  const jobFile = join(dir, 'job.json')
  await writeJson(jobFile, customJob(dir))
  const { out, deps } = harness(slow, logPath)
  const controller = new AbortController()
  const running = runJob({ jobFile, eventFile: undefined }, { ...deps, signal: controller.signal })
  await waitForFile(logPath)
  controller.abort()
  const code = await running

  expect(code).toBe(1)
  const printed: { runDir: string } = JSON.parse(out.join(''))
  const receipt: { status: string } = JSON.parse(await readFile(join(printed.runDir, 'result.json'), 'utf8'))
  expect(receipt.status).toBe('stopped')
})
