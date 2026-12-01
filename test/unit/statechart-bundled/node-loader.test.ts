import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, test } from 'vitest'

import { statechartLoader } from '../../../src/skills/statechart/scripts/node-loader.mjs'

const load = createRequire(import.meta.url)
afterAll(() => statechartLoader.deregister())

test('loads the bundled TypeScript as ESM', () => {
  expect(load('../../../src/skills/statechart/scripts/kill.ts')).toHaveProperty('killGroup', expect.any(Function))
})

test('leaves bundled JSON to the ordinary loader', () => {
  expect(load('../../../src/skills/statechart/scripts/lean/lean-pin.json')).toHaveProperty('version', 'v4.34.1')
})

test('does not strip types from another npm package', () => {
  const dir = mkdtempSync(join(tmpdir(), 'statechart-loader-'))
  try {
    const entry = join(dir, 'node_modules', 'other', 'index.ts')
    mkdirSync(join(dir, 'node_modules', 'other'), { recursive: true })
    writeFileSync(entry, 'export const value: number = 1\n')
    expect(() => load(entry)).toThrow(expect.objectContaining({ code: 'ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING' }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
