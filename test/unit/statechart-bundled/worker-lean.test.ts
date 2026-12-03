import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { parseFacts } from '../../../skills/statechart/scripts/lean/frontends/facts.ts'
import { workerMain } from '../../../skills/statechart/scripts/worker.ts'
import { corpusDir } from '../statechart-lean/lean-fixtures.ts'

const clean = path.join(corpusDir('Clean'), 'Clean.lean')
const withSorry = path.join(corpusDir('WithSorry'), 'WithSorry.lean')
const dirs: string[] = []
let stage: string
let work: string
let stderr: string

const tempDir = () => {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'statechart-worker-lean-'))
  dirs.push(made)
  return made
}

const doneFile = (name: string) => fs.readFileSync(path.join(stage, 'done', name), 'utf8')

beforeEach(() => {
  stage = tempDir()
  work = tempDir()
  stderr = ''
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    return true
  })
  vi.stubEnv('STATECHART_LEAN_REPLAY', corpusDir('Clean'))
})

afterEach(() => {
  for (const made of dirs.splice(0)) fs.rmSync(made, { recursive: true, force: true })
})

describe('workerMain in Lean mode', () => {
  test('writes the report, both charts, and the facts of a clean proof', async () => {
    const exit = await workerMain(['lean', stage, clean, 'main', '0'])
    expect(exit).toBe(0)
    expect(stderr).toBe('')
    expect(fs.readdirSync(path.join(stage, 'done')).sort()).toStrictEqual([
      'facts.json',
      'lemmas.mmd',
      'proof.mmd',
      'report.md'
    ])
    expect(doneFile('report.md')).toMatch(/^# Clean\.main\n/)
    expect(doneFile('proof.mmd')).not.toMatch(/induction n with/)
    expect(fs.existsSync(path.join(stage, 'draft'))).toBe(false)
  })

  test('shows raw tactics when asked', async () => {
    await workerMain(['lean', stage, clean, 'main', '1'])
    expect(doneFile('proof.mmd')).toMatch(/induction n with/)
  })

  test('applies the view module the caller names', async () => {
    const view = path.join(work, 'view.mjs')
    fs.writeFileSync(view, 'export const title = { lemmas: "Viewed lemmas", proof: "Viewed proof" }\n')
    const exit = await workerMain(['lean', stage, clean, 'main', '0', view])
    expect(exit).toBe(0)
    expect(doneFile('lemmas.mmd')).toContain('title: "Viewed lemmas"')
    expect(doneFile('proof.mmd')).toContain('title: "Viewed proof"')
  })

  test('exits 2 and writes nothing when the view breaks the soundness rules', async () => {
    vi.stubEnv('STATECHART_LEAN_REPLAY', corpusDir('WithSorry'))
    const view = path.join(work, 'view.mjs')
    fs.writeFileSync(view, 'export const lemma = (info) => (info.shortName === "bad_helper" ? null : undefined)\n')
    const exit = await workerMain(['lean', stage, withSorry, 'main', '0', view])
    expect(exit).toBe(2)
    expect(stderr).toMatch(/tried to hide .*bad_helper.*unproven gap \(sorry\)/)
    expect(fs.existsSync(path.join(stage, 'done'))).toBe(false)
  })

  test('exits 1 for an audit finding but still writes the charts', async () => {
    vi.stubEnv('STATECHART_LEAN_REPLAY', corpusDir('WithSorry'))
    const exit = await workerMain(['lean', stage, withSorry, 'main', '0'])
    expect(exit).toBe(1)
    expect(doneFile('report.md')).toMatch(/Audit findings/)
  })

  test('exits 2 when the view module is not valid', async () => {
    const view = path.join(work, 'view.mjs')
    fs.writeFileSync(view, 'export const bogus = 1\n')
    await expect(workerMain(['lean', stage, clean, 'main', '0', view])).resolves.toBe(2)
    expect(stderr).toMatch(/exports bogus/)
  })
})

describe('workerMain live facts publishing', () => {
  test('writes relocatable facts.file relative to STATECHART_LEAN_OUT_DIR instead of stage', async () => {
    const project = path.join(work, 'project')
    fs.mkdirSync(project)
    const source = path.join(project, 'Clean.lean')
    fs.writeFileSync(source, 'theorem main : True := trivial\n')
    const extractor = path.join(work, 'extract.mjs')
    fs.writeFileSync(
      extractor,
      `import fs from "node:fs";\nprocess.stdout.write(fs.readFileSync(${JSON.stringify(path.join(corpusDir('Clean'), 'facts.json'))}, "utf8"));\n`
    )
    const outDir = path.join(project, 'nested', 'out')
    vi.stubEnv('STATECHART_LEAN_REPLAY', '')
    vi.stubEnv('STATECHART_LEAN_EXTRACT_CMD', extractor)
    vi.stubEnv('STATECHART_LEAN_OUT_DIR', outDir)

    const exit = await workerMain(['lean', stage, source, 'main', '0'])
    expect(exit, stderr).toBe(0)
    const publishedFacts = parseFacts(doneFile('facts.json'))
    expect(publishedFacts.file).toBe(path.join('..', '..', 'Clean.lean'))
    expect(doneFile('report.md')).toMatch(/File: `Clean\.lean`/)
  })
})

describe('workerMain argument checks', () => {
  test.each([
    [[], /^Unknown worker mode \(none\)\.\n$/],
    [['other', 'x'], /^Unknown worker mode other\.\n$/],
    [['lean'], /^Expected staging, Lean file, and theorem\.\n$/],
    [['tla'], /^Expected staging, spec, and config paths\.\n$/],
    [['lean', 'stage'], /^Expected staging, Lean file, theorem, and tactics arguments\.\n$/],
    [['lean', 'stage', 'File.lean', 'thm'], /^Expected staging, Lean file, theorem, and tactics arguments\.\n$/]
  ])('rejects %j', async (argv, message) => {
    await expect(workerMain(argv)).resolves.toBe(2)
    expect(stderr).toMatch(message)
  })
})
