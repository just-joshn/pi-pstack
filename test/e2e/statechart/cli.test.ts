import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

const ENTRY = path.join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'src',
  'skills',
  'statechart',
  'scripts',
  'statechart.ts'
)

const run = (cwd: string, ...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [ENTRY, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000
  })
  return { status, stdout, stderr }
}

const envWithTmp = (tmp: string): NodeJS.ProcessEnv => ({
  ...process.env,
  ...Object.fromEntries([
    ['TMPDIR', tmp],
    ['TMP', tmp],
    ['TEMP', tmp]
  ])
})

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statechart-cli-test-'))
  fs.writeFileSync(path.join(dir, 'M.tla'), '---- MODULE M ----\n====\n')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('statechart CLI cleanup when the worker fails', () => {
  test('cleans staging and temporary directories when the worker cannot spawn', () => {
    fs.writeFileSync(path.join(dir, 'M.cfg'), 'INIT Init\nNEXT Next\n')
    const tmp = path.join(dir, 'tmp')
    fs.mkdirSync(tmp)
    const missing = path.join(dir, 'missing-node')
    const patch = path.join(dir, 'patch-exec-path.mjs')
    fs.writeFileSync(patch, `process.execPath = ${JSON.stringify(missing)};\n`)
    const { status, stderr } = spawnSync(process.execPath, ['--import', pathToFileURL(patch).href, ENTRY, 'M.tla'], {
      cwd: dir,
      env: envWithTmp(tmp),
      encoding: 'utf8',
      timeout: 30_000
    })
    expect(status, stderr).toBe(2)
    expect(stderr).toMatch(/spawn .*missing-node.*ENOENT/)
    expect(fs.readdirSync(tmp)).toStrictEqual([])
    expect(fs.readdirSync(dir).sort()).toStrictEqual(['M.cfg', 'M.tla', 'patch-exec-path.mjs', 'tmp'])
  })

  for (const [name, view, expected] of [
    ['throws', 'throw new Error("view failed");', /view failed/],
    [
      'is killed',
      'process.kill(process.pid, "SIGTERM"); await new Promise(() => {});',
      process.platform === 'win32'
        ? /^(?:SIGTERM killed the check, so the command wrote nothing\.\n)?$/
        : /SIGTERM killed the check/
    ]
  ] as const) {
    test(`cleans up when the worker ${name}`, () => {
      fs.writeFileSync(path.join(dir, 'M.cfg'), 'INIT Init\nNEXT Next\n')
      fs.writeFileSync(path.join(dir, 'view.mjs'), view)
      const tmp = path.join(dir, 'tmp')
      fs.mkdirSync(tmp)
      const { status, stdout, stderr } = spawnSync(process.execPath, [ENTRY, 'M.tla', '--view', 'view.mjs'], {
        cwd: dir,
        env: envWithTmp(tmp),
        encoding: 'utf8',
        timeout: 30_000
      })
      expect(status, stderr).toBe(2)
      expect(stdout).toBe('')
      expect(stderr).toMatch(expected)
      expect(fs.readdirSync(tmp)).toStrictEqual([])
      expect(fs.readdirSync(dir).sort()).toStrictEqual(['M.cfg', 'M.tla', 'tmp', 'view.mjs'])
    })
  }
})

test('importing the CLI does not register process signal handlers', () => {
  const script = `const before = ['SIGINT', 'SIGTERM'].map(name => process.listenerCount(name));
await import(${JSON.stringify(pathToFileURL(ENTRY).href)});
const after = ['SIGINT', 'SIGTERM'].map(name => process.listenerCount(name));
if (JSON.stringify(before) !== JSON.stringify(after)) process.exit(1);`
  const { status, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 30_000
  })
  expect(status, stderr).toBe(0)
})

describe('statechart CLI usage errors', () => {
  test('exits 2 with usage when no spec is given', () => {
    const { status, stdout, stderr } = run(dir)
    expect(status).toBe(2)
    expect(stdout).toBe('')
    expect(stderr).toMatch(/^Give one SPEC\.tla\.\n\nUsage: statechart SPEC\.tla/)
  })

  test('exits 2 with usage on an unknown flag', () => {
    const { status, stderr } = run(dir, 'M.tla', '--bogus')
    expect(status).toBe(2)
    expect(stderr).toMatch(/--bogus/)
    expect(stderr).toMatch(/Usage: statechart/)
  })

  test('exits 2 when the config beside the spec is missing', () => {
    const { status, stderr } = run(dir, 'M.tla')
    expect(status).toBe(2)
    expect(stderr).toBe('Cannot find the TLC config M.cfg. Pass --config FILE.\n')
  })
})

describe('statechart CLI output folder checks', () => {
  test('exits 2 and leaves a non-empty output folder alone', () => {
    fs.writeFileSync(path.join(dir, 'M.cfg'), 'INIT Init\nNEXT Next\n')
    fs.mkdirSync(path.join(dir, 'out'))
    fs.writeFileSync(path.join(dir, 'out', 'keep.txt'), 'mine')
    const { status, stderr } = run(dir, 'M.tla', '--out', 'out')
    expect(status).toBe(2)
    expect(stderr).toMatch(/^out is not empty\. It has keep\.txt\./)
    expect(fs.readdirSync(path.join(dir, 'out'))).toStrictEqual(['keep.txt'])
  })

  test('exits 2 on a config TLC would refuse and writes nothing', () => {
    fs.writeFileSync(path.join(dir, 'M.cfg'), 'INIT Init\nINIT Again\n')
    const { status, stdout, stderr } = run(dir, 'M.tla')
    expect(status).toBe(2)
    expect(stdout).toBe('')
    expect(stderr).toBe('TLC refuses the config M.cfg at line 2. The keyword INIT appeared twice.\n')
    expect(fs.readdirSync(dir).sort()).toStrictEqual(['M.cfg', 'M.tla'])
  })
})
