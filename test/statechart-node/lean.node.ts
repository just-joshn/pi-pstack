import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, test } from 'node:test'
import { parseFacts } from '../../skills/statechart/scripts/lean/frontends/facts.ts'
import { compileLean } from '../../skills/statechart/scripts/lean/pipeline.ts'

const ROOT = path.join(import.meta.dirname, '..', '..')
const ENTRY = path.join(ROOT, 'skills', 'statechart', 'scripts', 'statechart.ts')
const CORPUS = path.join(ROOT, 'tests', 'fixtures', 'statechart-lean')
const names = fs
  .readdirSync(CORPUS, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()

const read = (name: string, file: string) => fs.readFileSync(path.join(CORPUS, name, file), 'utf8')

describe('lean corpus', () => {
  for (const name of names) {
    test(`${name} compiles to its recorded report, charts, and exit code`, () => {
      const { files, report, exit } = compileLean(parseFacts(read(name, 'facts.json')))
      assert.equal(exit, Number(read(name, 'expected.exit').trim()))
      assert.equal(`${report}\n`, read(name, 'report.md'))
      assert.equal(`${files.get('lemmas.mmd')}\n`, read(name, 'lemmas.mmd'))
      const proof = files.get('proof.mmd')
      assert.equal(
        proof === undefined ? undefined : `${proof}\n`,
        fs.existsSync(path.join(CORPUS, name, 'proof.mmd')) ? read(name, 'proof.mmd') : undefined
      )
    })
  }
})

describe('lean CLI', () => {
  let dir: string
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statechart-lean-node-'))
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  const run = ([file, ...args]: [string, ...string[]], replay: string) =>
    spawnSync(process.execPath, [ENTRY, path.join(CORPUS, replay, file), ...args], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, ...Object.fromEntries([['STATECHART_LEAN_REPLAY', path.join(CORPUS, replay)]]) }
    })

  test('replays a clean proof into a new folder', () => {
    const out = path.join(dir, 'out')
    const { status, stderr, stdout } = run(['Clean.lean', 'main', '--out', out], 'Clean')
    assert.equal(status, 0, stderr)
    assert.ok(stdout.includes(`Wrote ${out}`))
    assert.equal(fs.readFileSync(path.join(out, 'report.md'), 'utf8'), read('Clean', 'report.md'))
  })

  test('rejects a view that hides a sorry and writes nothing', () => {
    fs.writeFileSync(
      path.join(dir, 'view.mjs'),
      'export const lemma = (info) => (info.shortName === "bad_helper" ? null : undefined)\n'
    )
    const { status, stderr } = run(['WithSorry.lean', 'main', '--view', 'view.mjs', '--out', 'out'], 'WithSorry')
    assert.equal(status, 2)
    assert.match(stderr, /tried to hide .*bad_helper.*unproven gap \(sorry\)/)
    assert.equal(fs.existsSync(path.join(dir, 'out')), false)
  })

  test('refuses a TLA+-only flag on a Lean run', () => {
    const { status, stderr } = run(['Clean.lean', 'main', '--config', 'x.cfg'], 'Clean')
    assert.equal(status, 2)
    assert.match(stderr, /--config applies only to TLA\+ specs\./)
  })
})
