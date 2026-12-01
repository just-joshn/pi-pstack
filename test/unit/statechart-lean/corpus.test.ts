import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, test } from 'vitest'
import { compileFixture, corpusDir, corpusNames, outputText, readFixture } from './lean-fixtures.ts'

const PROOF_FILE = 'proof.mmd'

describe.each(corpusNames)('lean corpus %s', (name) => {
  test('compiles to the recorded report, charts, facts, and exit code', () => {
    const { files, report, exit } = compileFixture(name)
    expect(exit).toBe(Number(readFixture(name, 'expected.exit').trim()))
    expect(`${report}\n`).toBe(readFixture(name, 'report.md'))
    expect(outputText(files, 'report.md')).toBe(report)
    expect(`${outputText(files, 'lemmas.mmd')}\n`).toBe(readFixture(name, 'lemmas.mmd'))
    expect(JSON.parse(outputText(files, 'facts.json'))).toStrictEqual(JSON.parse(readFixture(name, 'facts.json')))
  })

  test('writes proof.mmd only when the theorem has tactic steps', () => {
    const { files } = compileFixture(name)
    const recorded = fs.existsSync(path.join(corpusDir(name), PROOF_FILE)) ? readFixture(name, PROOF_FILE) : undefined
    expect(files.get(PROOF_FILE)).toBe(recorded === undefined ? undefined : recorded.replace(/\n$/, ''))
  })
})

describe('lean corpus verdicts', () => {
  test('a clean proof exits 0 and says it is closed', () => {
    const { exit, report } = compileFixture('Clean')
    expect(exit).toBe(0)
    expect(report).toMatch(/^# Clean\.main\n\nClean\. Closed proof resting on standard axioms at most/)
  })

  test.each(['WithSorry', 'CustomAxiom', 'NativeDecide', 'ErrorTactic'])('%s exits 1 with an audit finding', (name) => {
    const { exit, report } = compileFixture(name)
    expect(exit).toBe(1)
    expect(report).toMatch(/Audit findings: /)
  })

  test.each(['WithSorry', 'CustomAxiom', 'ErrorTactic'])('%s marks a block in its proof chart', (name) => {
    expect(outputText(compileFixture(name).files, PROOF_FILE)).toMatch(/^ {2}class b\d+ (?:sorry|error|open|restsOn)$/m)
  })

  test('tactics mode shows raw tactic lines that the default chart omits', () => {
    const plain = outputText(compileFixture('Clean').files, PROOF_FILE)
    const raw = outputText(compileFixture('Clean', { tactics: true }).files, PROOF_FILE)
    expect(raw).toMatch(/induction n with/)
    expect(plain).not.toMatch(/induction n with/)
  })
})
