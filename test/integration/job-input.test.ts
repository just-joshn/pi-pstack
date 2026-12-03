import { createHmac } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { expect, test } from 'vitest'

import { type Job, planRun, readEvent, readJob } from '../../src/jobs/job-input.ts'
import { sandbox } from './host.ts'

const secret = 'test-secret'
const sourceChannelKey = 'source_channel_id'
const messageTsKey = 'message_ts'
const threadTsKey = 'thread_ts'
const signatureLength = 64
const config = { sourceChannel: 'C1', defaultBranch: 'main' }
const custom = {
  version: 1,
  enabled: true,
  kind: 'custom',
  cwd: '/tmp',
  tools: ['read'],
  instructions: 'check'
}
const triage = { ...custom, kind: 'benny-triage', tools: ['read', 'mcp__slack__*'], config }
const report = { [sourceChannelKey]: 'C1', [messageTsKey]: '1700000000.000100', [threadTsKey]: '' }
const trigger = { ...report, ts: report.message_ts }

async function saved(value: unknown) {
  const dir = await mkdtemp(join(sandbox, 'job-input-'))
  const path = join(dir, 'file.json')
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value))
  return path
}
const job = async (value: unknown) => readJob(await saved(value))
const signed = (payload: unknown, key = secret) => {
  const text = JSON.stringify(payload)
  return { payload: text, signature: createHmac('sha256', key).update(text).digest('hex') }
}
const event = async (forJob: Job, envelope: unknown) => readEvent(forJob, await saved(envelope), secret)

test('a reviewed custom job is read with its explicit tools and model options', async () => {
  const read = await job({ ...custom, model: 'openai/gpt', thinking: 'max' })
  expect(read.kind).toBe('custom')
  expect(read.tools).toStrictEqual(['read'])
  expect(read.thinking).toBe('max')
  expect(read.model).toBe('openai/gpt')
})

test('a job without review, absolute cwd, instructions, tools or valid options is refused', async () => {
  const invalid = [
    null,
    [],
    { ...custom, version: 2 },
    { ...custom, enabled: false },
    { ...custom, cwd: 'relative' },
    { ...custom, cwd: 1 },
    { ...custom, kind: 'unknown' },
    { ...custom, instructions: '  ' },
    { ...custom, tools: [] },
    { ...custom, tools: ['-bad'] },
    { ...custom, tools: 'read' },
    { ...custom, model: '--flag' },
    { ...custom, model: '' },
    { ...custom, thinking: 'extreme' },
    { ...custom, thinking: 1 }
  ]
  await Promise.all(
    invalid.map((value) => expect(job(value), JSON.stringify(value)).rejects.toThrow(/Job must be reviewed/))
  )
  await expect(job('{')).rejects.toThrow(/Invalid JSON in job file/)
  expect((await readJob(await saved({ ...custom, enabled: false }), { draft: true })).kind).toBe('custom')
})

test('a Benny job names its source channel, default branch and Slack MCP tools', async () => {
  const incomplete = [
    undefined,
    { ...config, sourceChannel: '' },
    { ...config, defaultBranch: '' },
    { ...config, defaultBranch: '-x' },
    { ...config, defaultBranch: 'a..b' },
    { ...config, defaultBranch: 1 }
  ]
  await Promise.all(
    incomplete.map((value) =>
      expect(job({ ...triage, config: value })).rejects.toThrow(/source Slack channel and the repository/)
    )
  )
  await expect(job({ ...triage, tools: ['read', 'bash'] })).rejects.toThrow(/Slack MCP tools/)
  const read = await job({
    ...triage,
    kind: 'benny-repro',
    tools: ['bash', 'edit', 'mcp__slack__*']
  })
  expect(read.kind === 'custom' ? null : read.config).toStrictEqual(config)
})

test('a custom job needs no event, and a Benny job needs a path and a secret', async () => {
  expect(await readEvent(await job(custom), undefined, undefined)).toBe(null)
  const benny = await job(triage)
  await expect(readEvent(benny, undefined, secret)).rejects.toThrow(/authenticated event/)
  await expect(readEvent(benny, await saved(signed(report)), '')).rejects.toThrow(/authenticated event/)
})

test('an event must be a well-formed envelope signed with the shared secret', async () => {
  const benny = await job(triage)
  const malformed = [
    null,
    { payload: 1, signature: 'a'.repeat(signatureLength) },
    { payload: '{}', signature: 1 },
    { payload: '{}', signature: 'short' }
  ]
  await Promise.all(
    malformed.map((envelope) => expect(event(benny, envelope)).rejects.toThrow(/Invalid signed event envelope/))
  )
  await expect(event(benny, signed(report, 'other'))).rejects.toThrow(/signature rejected/)
  const signature = createHmac('sha256', secret).update('{').digest('hex')
  await expect(event(benny, { payload: '{', signature })).rejects.toThrow(/Invalid JSON in signed event/)
})

test("a Benny event is upstream's trigger for a new top-level report in the source channel", async () => {
  const benny = await job(triage)
  const refused = [
    [],
    { ...report, [sourceChannelKey]: 'C2' },
    { ...report, [messageTsKey]: '' },
    { ...report, [messageTsKey]: '../escape' },
    { ...report, [messageTsKey]: '1700000000' },
    { ...report, [threadTsKey]: '1699999999.000001' }
  ]
  await Promise.all(
    refused.map((payload) =>
      expect(event(benny, signed(payload)), JSON.stringify(payload)).rejects.toThrow(/new top-level report/)
    )
  )
  expect(await event(benny, signed(report))).toStrictEqual(trigger)
  const withoutThread = { [sourceChannelKey]: 'C1', [messageTsKey]: '1700000000.000100' }
  expect(await event(benny, signed(withoutThread))).toStrictEqual(trigger)
  expect(await event(benny, signed({ ...report, [threadTsKey]: report.message_ts, text: 'private' }))).toStrictEqual({
    ...trigger,
    [threadTsKey]: report.message_ts
  })
})

test('a custom event must be a signed JSON object', async () => {
  const own = await job(custom)
  await expect(readEvent(own, await saved(signed({})), undefined)).rejects.toThrow(/PSTACK_EVENT_SECRET/)
  await expect(event(own, signed([]))).rejects.toThrow(/must be a JSON object/)
  expect(await event(own, signed({ click: 1 }))).toStrictEqual({ click: 1 })
})

test("a run's prompt and folder follow its job kind", async () => {
  const benny = await job({
    ...triage,
    instructions: 'channel {{SLACK_CHANNEL_ID}} at {{SLACK_MESSAGE_TS}}'
  })
  const first = planRun('/jobs/a.json', benny, trigger)
  expect(first.prompt.startsWith('channel C1 at 1700000000.000100\n\nTrigger:')).toBeTruthy()
  expect(first.eventId).toBe(trigger.message_ts)
  expect(planRun('/jobs/a.json', benny, trigger).key, 'one run per report').toBe(first.key)
  expect(planRun('/jobs/b.json', benny, trigger).key, 'and per job').not.toBe(first.key)
  expect(planRun('/jobs/a.json', benny, { ...trigger, [messageTsKey]: '2' }).key).not.toBe(first.key)
  const own = await job(custom)
  const click = planRun('/jobs/a.json', own, { eventId: 'E1', note: 'x' })
  expect(click.prompt).toMatch(/^check\n\nAuthenticated event .*"note":"x"/)
  expect(click.eventId).toBe('E1')
  expect(planRun('/jobs/a.json', own, { eventId: 'E1' }).key, 'each event gets its own run').not.toBe(click.key)
  const plain = planRun('/jobs/a.json', own, null)
  expect(plain.prompt).toBe('check')
  expect(plain.eventId).toBe(undefined)
})

test('instructions that use only some trigger placeholders still get the whole trigger', async () => {
  const benny = await job({ ...triage, instructions: 'Inspect reports in {{SLACK_CHANNEL_ID}}.' })
  const { prompt } = planRun('/jobs/a.json', benny, trigger)
  expect(prompt.startsWith('Inspect reports in C1.')).toBeTruthy()
  expect(prompt.includes(`"message_ts": "${trigger.message_ts}"`)).toBeTruthy()
})
