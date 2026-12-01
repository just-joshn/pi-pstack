import { describe, expect, test } from 'vitest'
import { compileFixture, EXTRA, extraNames, hasFixture, outputText, readFixture } from './lean-fixtures.ts'

const written = (text: string) => `${text}\n`

describe.each(extraNames)('lean scenario %s', (name) => {
  const recorded = (file: string) => readFixture(name, file, EXTRA)

  test('compiles to the recorded exit code, report, and charts', () => {
    const { files, report, exit } = compileFixture(name, undefined, EXTRA)
    expect(exit).toBe(Number(recorded('expected.exit').trim()))
    expect(written(report)).toBe(recorded('report.md'))
    expect(written(outputText(files, 'lemmas.mmd'))).toBe(recorded('lemmas.mmd'))
    expect(files.has('proof.mmd')).toBe(hasFixture(name, 'proof.mmd', EXTRA))
    expect(JSON.parse(outputText(files, 'facts.json'))).toStrictEqual(JSON.parse(recorded('facts.json')))
  })

  test('draws the same proof chart as recorded, with and without raw tactics', () => {
    const plain = compileFixture(name, undefined, EXTRA).files.get('proof.mmd')
    const raw = compileFixture(name, { tactics: true }, EXTRA).files.get('proof.mmd')
    expect(plain === undefined ? undefined : written(plain)).toBe(
      hasFixture(name, 'proof.mmd', EXTRA) ? recorded('proof.mmd') : undefined
    )
    expect(raw === undefined ? undefined : written(raw)).toBe(
      hasFixture(name, 'proof-tactics.mmd', EXTRA) ? recorded('proof-tactics.mmd') : undefined
    )
  })
})

describe('lean scenario verdicts', () => {
  test('no unsound scenario reports Clean and each marks a proof block or a lemma', () => {
    const unsound = extraNames.filter((name) => name.startsWith('Unsound_') || name.startsWith('MutSorry_'))
    expect(unsound.length).toBeGreaterThan(0)
    for (const name of unsound) {
      const { exit, report, files } = compileFixture(name, undefined, EXTRA)
      expect(exit, name).toBe(1)
      expect(report, name).not.toMatch(/^Clean\./m)
      expect(`${files.get('proof.mmd')}${files.get('lemmas.mmd')}`, name).toMatch(
        /class \w+ (?:sorry|error|open|restsOn|axiom|native|doubtPath)/
      )
    }
  })
})
