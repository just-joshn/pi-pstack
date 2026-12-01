import { Buffer } from 'node:buffer'
import { mkdir, readdir } from 'node:fs/promises'
import { join } from 'node:path'

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from '@earendil-works/pi-coding-agent'
import { expect, test } from 'vitest'

import { result } from '../../src/internal/support.ts'
import { atomicWrite } from '../../src/lib/fs.ts'
import { host, resultText } from './host.ts'

test('tool results preserve short records and stay within both Pi output limits', () => {
  expect(resultText(result({ ok: true }))).toBe('{\n  "ok": true\n}')
  const tooManyBytes = 'π'.repeat(DEFAULT_MAX_BYTES)
  const tooManyLines = 'entry\n'.repeat(DEFAULT_MAX_LINES + 1)
  for (const input of [tooManyBytes, tooManyLines]) {
    const output = resultText(result(input))
    expect(output).toMatch(/Output truncated/)
    expect(Buffer.byteLength(output) <= DEFAULT_MAX_BYTES).toBeTruthy()
    expect(output.split('\n').length <= DEFAULT_MAX_LINES).toBeTruthy()
  }
})

test('a failed atomic replacement leaves no temporary file behind', async () => {
  const parent = host().artifacts
  const destination = join(parent, 'existing-directory')
  await mkdir(destination, { recursive: true })
  await expect(() => atomicWrite(destination, 'private data')).rejects.toThrow()
  expect(await readdir(parent)).toStrictEqual(['existing-directory'])
})
