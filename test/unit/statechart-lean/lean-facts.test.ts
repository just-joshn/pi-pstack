import { describe, expect, test } from 'vitest'
import { parseFacts, readFacts } from '../../../src/skills/statechart/scripts/lean/frontends/facts.ts'
import { loadFacts, readFixture } from './lean-fixtures.ts'

type Path = readonly (string | number)[]

/** `node` with the value at `path` replaced. Missing object keys are added. */
const setAt = (node: unknown, path: Path, value: unknown): unknown => {
  const [key, ...rest] = path
  if (key === undefined) return value
  if (Array.isArray(node)) return node.map((item, i) => (i === key ? setAt(item, rest, value) : item))
  if (typeof node !== 'object' || node === null) throw new Error(`cannot set ${String(key)} inside a scalar`)
  const entries = Object.entries(node).map(([k, v]) => [k, k === String(key) ? setAt(v, rest, value) : v])
  return Object.fromEntries(key in node ? entries : [...entries, [String(key), value]])
}

const withValue = (path: Path, value: unknown) => setAt(JSON.parse(readFixture('WithSorry', 'facts.json')), path, value)

describe('readFacts', () => {
  test('reads the recorded facts into the same shape the pipeline uses', () => {
    const facts = loadFacts('WithSorry')
    expect(facts.target).toBe('WithSorry.main')
    expect(facts.script?.partial).toBe(false)
    expect(readFacts(JSON.parse(readFixture('WithSorry', 'facts.json')))).toStrictEqual(facts)
  })

  test.each([
    ['a root that is not an object', [], [], /at root: expected an object/],
    ['another format version', ['format'], 'two', /at format: expected 1/],
    ['a Lean version that is not text', ['lean'], null, /at lean: expected a string/],
    ['a package that is not text', ['package'], {}, /at package: expected a string/],
    [
      'a declaration kind outside the list',
      ['decls', 0, 'kind'],
      'bogus',
      /at decls\[0\]\.kind: expected one of theorem/
    ],
    ['a declaration kind that is not text', ['decls', 0, 'kind'], false, /at decls\[0\]\.kind: expected a string/],
    [
      'a visibility that is not a boolean',
      ['decls', 0, 'visible'],
      'yes',
      /at decls\[0\]\.visible: expected a boolean/
    ],
    ['a line that is not an integer', ['decls', 0, 'line'], true, /at decls\[0\]\.line: expected an integer/],
    ['uses that are not a list', ['decls', 0, 'uses'], 'x', /at decls\[0\]\.uses: expected an array/]
  ] as const)('rejects %s', (_name, path, value, message) => {
    expect(() => readFacts(withValue(path, value))).toThrow(message)
  })
})

describe('readFacts script validation', () => {
  test.each([
    ['a goal state outside the list', ['script', 'goals', 0, 'final'], 'weird', /expected assigned, open, or gone/],
    [
      'a goal closer outside the list',
      ['script', 'goals', 0, 'closedBy'],
      'weird',
      /expected proof, sorry, error, or null/
    ],
    [
      'a reach entry that is not a pair',
      ['script', 'events', 0, 'reach', 0],
      [],
      /expected a \[goalId, goalId\[\]\] pair/
    ],
    [
      'a root place outside the list',
      ['script', 'roots', 0, 'where'],
      'nowhere',
      /expected body, term, or termination/
    ],
    ['a partial flag that is not a boolean', ['script', 'partial'], 'x', /at script\.partial: expected a boolean/],
    ['a message severity outside the list', ['messages', 0, 'severity'], 'info', /expected error or warning/]
  ] as const)('rejects %s', (_name, path, value, message) => {
    expect(() => readFacts(withValue(path, value))).toThrow(message)
  })
})

describe('readFacts optional parts', () => {
  test('accepts optional parts that are null or absent', () => {
    const facts = readFacts(withValue(['script'], null))
    expect(facts.script).toBeUndefined()
    expect(readFacts(withValue(['script', 'partial'], null)).script?.partial).toBe(false)
    expect(readFacts(withValue(['package'], 'pkg')).package).toBe('pkg')
    expect(readFacts(withValue(['script', 'goals', 0, 'closedBy'], null)).script?.goals[0]?.closedBy).toBeUndefined()
  })
})

describe('parseFacts', () => {
  test('turns text that is not JSON into one clear error that keeps its cause', () => {
    const error = (() => {
      try {
        return parseFacts('{ not json')
      } catch (caught) {
        return caught
      }
    })()
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toMatch(/Cannot parse facts JSON: /)
    expect(error).toMatchObject({ cause: expect.any(SyntaxError) })
  })
})
