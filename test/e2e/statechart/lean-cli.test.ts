import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { parseFacts } from '../../../skills/statechart/scripts/lean/frontends/facts.ts'
import { alive } from '../../integration/process-fixtures.ts'
import { corpusDir, corpusNames, readFixture } from '../../unit/statechart-lean/lean-fixtures.ts'

const ENTRY = path.join(import.meta.dirname, '..', '..', '..', 'skills', 'statechart', 'scripts', 'statechart.ts')
const LAUNCHER = path.join(path.dirname(ENTRY), 'statechart')
const TIMEOUT_MS = 30_000
const POLL_MS = 50
const POLL_TIMEOUT_MS = 5000
const SIGINT_EXIT = 130
const SIGTERM_EXIT = 143

let dir: string

const envOf = (entries: [string, string][]): NodeJS.ProcessEnv => Object.fromEntries(entries)

const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [ENTRY, ...args], {
    cwd: dir,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    env: { ...process.env, ...envOf([['STATECHART_LEAN_REPLAY', '']]), ...env }
  })

const replay = (name: string) => envOf([['STATECHART_LEAN_REPLAY', corpusDir(name)]])
const readOut = (out: string, file: string) => fs.readFileSync(path.join(out, file), 'utf8')

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statechart-lean-cli-'))
  fs.writeFileSync(path.join(dir, 'Clean.lean'), '')
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('statechart CLI on recorded Lean runs', () => {
  test.each(corpusNames)('%s matches its recorded report, charts, and exit code', (name) => {
    const out = path.join(dir, 'out')
    const source = path.join(corpusDir(name), `${name}.lean`)
    const result = run([source, 'main', '--out', out], replay(name))
    expect(result.stderr).toBe('')
    expect(result.status).toBe(Number(readFixture(name, 'expected.exit').trim()))
    expect(readOut(out, 'report.md')).toBe(readFixture(name, 'report.md'))
    expect(readOut(out, 'lemmas.mmd')).toBe(readFixture(name, 'lemmas.mmd'))
    const recorded = parseFacts(readFixture(name, 'facts.json'))
    expect(parseFacts(readOut(out, 'facts.json'))).toStrictEqual({
      ...recorded,
      file: path.relative(fs.realpathSync(out), fs.realpathSync(source))
    })
    expect(result.stdout).toContain(`Wrote ${out}`)
  })

  test('writes <short-name>-proof beside the Lean file by default', () => {
    fs.copyFileSync(path.join(corpusDir('Clean'), 'facts.json'), path.join(dir, 'facts.json'))
    const result = run(['Clean.lean', 'Clean.main'], envOf([['STATECHART_LEAN_REPLAY', dir]]))
    expect(result.status, result.stderr).toBe(0)
    expect(fs.readdirSync(path.join(dir, 'main-proof')).sort()).toStrictEqual([
      'facts.json',
      'lemmas.mmd',
      'proof.mmd',
      'report.md'
    ])
  })

  test('refuses recorded facts for another file or theorem', () => {
    const result = run([path.join(dir, 'Other.lean'), 'wrong', '--out', path.join(dir, 'bad')], replay('Clean'))
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/do not match requested/)
    expect(fs.existsSync(path.join(dir, 'bad'))).toBe(false)
  })
})

test('applies --tactics and --view and rejects a view that hides a sorry', () => {
  const viewFile = path.join(dir, 'view.mjs')
  fs.writeFileSync(viewFile, 'export const title = { lemmas: "Doubling", proof: "Induction" }\n')
  const out = path.join(dir, 'viewed')
  const viewed = run(
    [path.join(corpusDir('Clean'), 'Clean.lean'), 'main', '--tactics', '--view', viewFile, '--out', out],
    replay('Clean')
  )
  expect(viewed.status, viewed.stderr).toBe(0)
  expect(readOut(out, 'proof.mmd')).toMatch(/induction n with/)
  expect(readOut(out, 'lemmas.mmd')).toMatch(/title: "Doubling"/)

  const badView = path.join(dir, 'bad-view.mjs')
  fs.writeFileSync(badView, 'export const lemma = (info) => (info.shortName === "bad_helper" ? null : undefined)\n')
  const bad = run(
    [
      path.join(corpusDir('WithSorry'), 'WithSorry.lean'),
      'main',
      '--view',
      badView,
      '--out',
      path.join(dir, 'rejected')
    ],
    replay('WithSorry')
  )
  expect(bad.status).toBe(2)
  expect(bad.stderr).toMatch(/tried to hide .*bad_helper.*unproven gap \(sorry\)/)
  expect(fs.existsSync(path.join(dir, 'rejected'))).toBe(false)
})

// The launcher is a POSIX shell script, so its assertions register only where the script can run.
if (process.platform !== 'win32')
  describe('statechart POSIX launcher', () => {
    test('dispatches a .lean file and writes the default proof folder', () => {
      fs.copyFileSync(path.join(corpusDir('Clean'), 'facts.json'), path.join(dir, 'facts.json'))
      const result = spawnSync(LAUNCHER, [path.join(dir, 'Clean.lean'), 'Clean.main'], {
        encoding: 'utf8',
        timeout: TIMEOUT_MS,
        env: { ...process.env, ...envOf([['STATECHART_LEAN_REPLAY', dir]]) }
      })
      expect(result.status, result.stderr).toBe(0)
      expect(fs.existsSync(path.join(dir, 'main-proof', 'proof.mmd'))).toBe(true)
    })
  })

describe('statechart CLI Lean input checks', () => {
  test.each([
    ['no theorem', ['Clean.lean'], /^Give FILE\.lean and THEOREM\.\n\nUsage:/],
    ['a TLA+-only flag', ['Clean.lean', 't', '--config', 'x.cfg'], /--config applies only to TLA\+ specs\./],
    ['--tactics on a TLA+ spec', ['Spec.tla', '--tactics'], /--tactics applies only to Lean files\./],
    ['a missing view', ['Clean.lean', 't', '--view', 'missing.mjs'], /Cannot find the view file/],
    ['a missing Lean file', ['Nope.lean', 't'], /Cannot find Lean file/]
  ])('exits 2 for %s', (_name, args, message) => {
    const result = run(args)
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(message)
  })

  test('exits 2 for an unsupported lean-toolchain pin and writes nothing', () => {
    fs.writeFileSync(path.join(dir, 'lean-toolchain'), 'leanprover/lean4:v4.32.2\n')
    const result = run(['Clean.lean', 't', '--out', 'out'])
    expect(result.status).toBe(2)
    expect(result.stderr).toMatch(/Unsupported Lean toolchain v4\.32\.2/)
    expect(fs.existsSync(path.join(dir, 'out'))).toBe(false)
  })

  test('keeps a non-empty or non-folder --out untouched and accepts an empty folder', () => {
    const nonEmpty = path.join(dir, 'nonempty')
    fs.mkdirSync(nonEmpty)
    fs.writeFileSync(path.join(nonEmpty, 'keep.txt'), 'safe')
    const full = run(['Clean.lean', 'main', '--out', nonEmpty], replay('Clean'))
    expect(full.status, full.stderr).toBe(2)
    expect(full.stderr).toMatch(/is not empty\. It has keep\.txt\./)
    expect(readOut(nonEmpty, 'keep.txt')).toBe('safe')

    const file = path.join(dir, 'fileout')
    fs.writeFileSync(file, 'keep')
    const asFile = run(['Clean.lean', 'main', '--out', file], replay('Clean'))
    expect(asFile.stderr, `exit ${String(asFile.status)}`).toMatch(/cannot be the output folder/)

    const empty = path.join(dir, 'empty')
    fs.mkdirSync(empty)
    const intoEmpty = run([path.join(corpusDir('Clean'), 'Clean.lean'), 'main', '--out', empty], replay('Clean'))
    expect(intoEmpty.status, intoEmpty.stderr).toBe(0)
    expect(fs.existsSync(path.join(empty, 'lemmas.mmd'))).toBe(true)
  })
})

if (process.platform !== 'win32')
  describe('statechart CLI stopped by a POSIX signal', () => {
    test.each([
      ['SIGINT', SIGINT_EXIT],
      ['SIGTERM', SIGTERM_EXIT]
    ] as const)('%s exits %i, kills the extractor, and writes nothing', async (signal, expectedCode) => {
      const marker = path.join(dir, 'started.pid')
      const extractor = path.join(dir, 'slow-extract.mjs')
      fs.writeFileSync(
        extractor,
        `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`
      )
      const out = path.join(dir, 'out')
      const child = spawn(process.execPath, [ENTRY, path.join(dir, 'Clean.lean'), 't', '--out', out], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...envOf([
            ['STATECHART_LEAN_REPLAY', ''],
            ['STATECHART_LEAN_EXTRACT_CMD', extractor]
          ])
        }
      })
      let stderr = ''
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk
      })
      await expect
        .poll(() => fs.existsSync(marker), {
          timeout: POLL_TIMEOUT_MS,
          interval: POLL_MS,
          message: 'extractor did not start in time'
        })
        .toBe(true)
      const extractorPid = Number(fs.readFileSync(marker, 'utf8').trim())

      child.kill(signal)
      const [code] = await once(child, 'exit')
      expect(code).toBe(expectedCode)
      expect(stderr).toContain(`${signal} stopped the check`)
      expect(fs.existsSync(out)).toBe(false)
      expect(fs.readdirSync(dir).filter((name) => name.includes('.statechart-'))).toStrictEqual([])
      await expect
        .poll(() => alive(extractorPid), {
          timeout: POLL_TIMEOUT_MS,
          interval: POLL_MS,
          message: 'extractor survived signal cleanup'
        })
        .toBe(false)
    })
  })

const fixtureExtractor = (baseDir: string, name: string) => {
  const extractor = path.join(baseDir, 'extract.mjs')
  fs.writeFileSync(
    extractor,
    `import fs from "node:fs";\nprocess.stdout.write(fs.readFileSync(${JSON.stringify(path.join(corpusDir(name), 'facts.json'))}, "utf8"));\n`
  )
  return extractor
}

describe('statechart CLI published facts relocatability', () => {
  test('publishes relocatable facts.file relative to nested --out (not staging), keeps reports sensible, and replays after move', () => {
    const project = path.join(dir, 'project')
    fs.mkdirSync(project)
    const leanFile = path.join(project, 'Clean.lean')
    fs.copyFileSync(path.join(corpusDir('Clean'), 'Clean.lean'), leanFile)

    const nestedOut = path.join(project, 'nested', 'deep', 'out')
    const live = run(
      [leanFile, 'main', '--out', nestedOut],
      envOf([['STATECHART_LEAN_EXTRACT_CMD', fixtureExtractor(dir, 'Clean')]])
    )
    expect(live.status, live.stderr).toBe(0)
    expect(parseFacts(readOut(nestedOut, 'facts.json')).file).toBe(path.join('..', '..', '..', 'Clean.lean'))
    expect(readOut(nestedOut, 'report.md')).toMatch(/File: `Clean\.lean`/)

    const moved = path.join(dir, 'moved-project')
    fs.renameSync(project, moved)
    const replayDir = path.join(moved, 'nested', 'deep', 'out')
    const replayedOut = path.join(dir, 'replayed-out')
    const replayed = run(
      [path.join(moved, 'Clean.lean'), 'main', '--out', replayedOut],
      envOf([['STATECHART_LEAN_REPLAY', replayDir]])
    )
    expect(replayed.status, replayed.stderr).toBe(0)
    expect(readOut(replayedOut, 'report.md')).toMatch(/File: `Clean\.lean`/)
    expect(parseFacts(readOut(replayedOut, 'facts.json')).file).toBe(path.join('..', 'moved-project', 'Clean.lean'))

    const mismatched = run(
      [path.join(dir, 'Clean.lean'), 'main', '--out', path.join(dir, 'bad-out')],
      envOf([['STATECHART_LEAN_REPLAY', replayDir]])
    )
    expect(mismatched.status).toBe(2)
    expect(mismatched.stderr).toMatch(/do not match requested/)
  })
})

describe('statechart CLI absolute facts replay', () => {
  test('replays recorded facts with an absolute facts.file and enforces source identity', () => {
    const absTarget = fs.realpathSync(path.join(dir, 'Clean.lean'))
    const replayDir = path.join(dir, 'abs-replay')
    fs.mkdirSync(replayDir)
    const facts = { ...parseFacts(readFixture('Clean', 'facts.json')), file: absTarget }
    fs.writeFileSync(path.join(replayDir, 'facts.json'), JSON.stringify(facts, null, 2))

    const out = path.join(dir, 'abs-out')
    const matched = run([absTarget, 'main', '--out', out], envOf([['STATECHART_LEAN_REPLAY', replayDir]]))
    expect(matched.status, matched.stderr).toBe(0)
    expect(readOut(out, 'report.md')).toMatch(/File: `Clean\.lean`/)

    const otherFile = path.join(dir, 'Other.lean')
    fs.writeFileSync(otherFile, '')
    const mismatched = run(
      [otherFile, 'main', '--out', path.join(dir, 'abs-bad')],
      envOf([['STATECHART_LEAN_REPLAY', replayDir]])
    )
    expect(mismatched.status).toBe(2)
    expect(mismatched.stderr).toMatch(/do not match requested/)
  })
})
