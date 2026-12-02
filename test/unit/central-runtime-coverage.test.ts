import { Buffer } from 'node:buffer'

import { DEFAULT_MAX_BYTES } from '@earendil-works/pi-coding-agent'
import { expect, test } from 'vitest'

import { backgroundWorkers } from '../../src/internal/background.ts'
import { verifiedPrefix } from '../../src/internal/forge.ts'
import { fail, result, text, tsvRow } from '../../src/internal/support.ts'
import { hasErrorCode } from '../../src/lib/validation.ts'
import { runWorkerProcess } from '../../src/internal/worker-process.ts'

const HEAD_LENGTH = 40
const SHA = 'a'.repeat(HEAD_LENGTH)
const SPLIT_AT = 8
const WRITE_DELAY_MS = 10
const TRUNCATION_MARKER = 'Output truncated'

const LATER_PR = 10

const proof = (number: number) => ({ number, head: SHA, evidence: `logs/pr-${number}.log`, independent: true })
const status = (number: number) => ({
  number,
  url: `https://github.com/owner/repo/pull/${number}`,
  headRefOid: SHA,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  baseRefName: 'main',
  statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }]
})
const streamEvent = (value: object) => `${JSON.stringify(value)}\r\n`

test('result bounds oversized output, keeps a marker, and leaves small output intact', () => {
  const [bounded] = result('x'.repeat(DEFAULT_MAX_BYTES + 1)).content
  const truncated = bounded?.type === 'text' ? bounded.text : ''
  expect(Buffer.byteLength(truncated)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES)
  expect(truncated).toContain(TRUNCATION_MARKER)

  const [small] = result({ ok: true }).content
  expect(small?.type === 'text' ? small.text : '').toBe('{\n  "ok": true\n}')
})

test('text and tsvRow keep machine-readable output on one line per field', () => {
  expect(text('plain')).toBe('plain')
  expect(text({ route: 'shipping' })).toBe('{\n  "route": "shipping"\n}')
  expect(tsvRow(['a\tb', 'c\nd', 1])).toBe('a b\tc d\t1\n')
})

test('hasErrorCode and fail report the failure they were given', () => {
  expect(hasErrorCode({ code: 'ENOENT' }, 'ENOENT')).toBe(true)
  expect(hasErrorCode(new Error('enoent'), 'ENOENT')).toBe(false)
  expect(() => fail('stopped')).toThrow('stopped')
})

test('verifiedPrefix stops at the first unverifiable pull request', () => {
  const prefix = verifiedPrefix([proof(1), proof(2), proof(LATER_PR)], [status(1), status(LATER_PR)], 'main')
  expect(prefix.map((entry) => entry.number)).toEqual([1])
  expect(prefix[0]?.url).toBe(status(1).url)
  expect(verifiedPrefix([proof(1)], [{ ...status(1), isDraft: true }], 'main')).toEqual([])
})

test('background registry refuses unknown workers and shuts down when idle', async () => {
  const workers = backgroundWorkers()
  expect(workers.state('worker-1')).toBeUndefined()
  await expect(workers.stop('worker-1')).rejects.toThrow('No queued or running worker worker-1')
  await expect(workers.stopAll()).resolves.toBeUndefined()
})

test('runWorkerProcess decodes newline-delimited records split across writes', async () => {
  const output =
    streamEvent({
      type: 'message_end',
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] }
    }) + streamEvent({ type: 'agent_settled', aborted: false })
  const script = [
    `const out = ${JSON.stringify(output)};`,
    `process.stdout.write(out.slice(0, ${SPLIT_AT}));`,
    `setTimeout(() => process.stdout.write(out.slice(${SPLIT_AT})), ${WRITE_DELAY_MS});`
  ].join('\n')
  const outcome = await runWorkerProcess({ bin: process.execPath, args: ['-e', script], cwd: process.cwd() })
  expect(outcome.status).toBe('success')
  expect(outcome.report).toBe('done')
})
