import type * as childProcess from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { workerMain } from '../../../src/skills/statechart/scripts/worker.ts'

const fixtures = fileURLToPath(new URL('../../../tests/fixtures/statechart-check/', import.meta.url))

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof childProcess>()
  return {
    ...actual,
    spawn: (command: string, args: string[], options: Parameters<typeof actual.spawn>[2]) => {
      if (command !== 'fixture-java') throw new Error(`unexpected command ${command}`)
      return actual.spawn(process.execPath, [path.join(fixtures, 'fake-java.mjs'), ...args], options)
    }
  }
})

const dirs: string[] = []
let stage: string
let stderr: string

const tempDir = (name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `statechart-worker-${name}-`))
  dirs.push(dir)
  return dir
}

beforeEach(() => {
  stage = tempDir('stage')
  stderr = ''
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  })
  vi.stubEnv('JAVA', 'fixture-java')
  vi.stubEnv('TLA2TOOLS', path.join(fixtures, 'unused.jar'))
})

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('workerMain', () => {
  test('writes the report, chart, and transcript of a finished check', async () => {
    const exit = await workerMain([
      'tla',
      stage,
      path.join(fixtures, 'Counter.tla'),
      path.join(fixtures, 'Counter.cfg')
    ])
    expect(exit).toBe(1)
    expect(stderr).toBe('')
    expect(fs.readdirSync(path.join(stage, 'done')).sort()).toStrictEqual(['chart.mmd', 'report.md', 'tlc.out'])
    expect(fs.existsSync(path.join(stage, 'draft'))).toBe(false)
    const report = fs.readFileSync(path.join(stage, 'done', 'report.md'), 'utf8')
    expect(report).toMatch(/^# Counter/)
  })

  test('uses the view module the caller names', async () => {
    const view = path.join(stage, 'view.mjs')
    fs.writeFileSync(view, 'export const state = (vars) => "x is " + vars.x\n')
    const exit = await workerMain([
      'tla',
      stage,
      path.join(fixtures, 'Counter.tla'),
      path.join(fixtures, 'Counter.cfg'),
      view
    ])
    expect(exit).toBe(1)
    const chart = fs.readFileSync(path.join(stage, 'done', 'chart.mmd'), 'utf8')
    expect(chart).toContain('x is 0')
  })

  test('reports a staged check that cannot run and writes nothing', async () => {
    const exit = await workerMain(['tla', stage, path.join(stage, 'Missing.tla'), path.join(stage, 'Missing.cfg')])
    expect(exit).toBe(2)
    expect(stderr).toMatch(/ENOENT|Cannot find/)
    expect(fs.existsSync(path.join(stage, 'done'))).toBe(false)
  })

  test('refuses a call without staging, spec, and config paths', async () => {
    await expect(workerMain(['tla', stage])).resolves.toBe(2)
    expect(stderr).toBe('Expected staging, spec, and config paths.\n')
  })
})
