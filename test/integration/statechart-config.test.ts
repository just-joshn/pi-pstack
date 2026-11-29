import { describe, expect, test } from 'vitest'

import { readConfig } from '../../src/skills/statechart/scripts/frontends/config.ts'

const read = (text: string) => readConfig({ file: 'M.cfg', text })

const constantSectionLine = 11
const shorthandBindingStart = 19

describe('reading a TLC config', () => {
  test('records every single-value keyword and every form of a constant', () => {
    const config = read(
      [
        'SPECIFICATION Spec',
        'VIEW View',
        'SYMMETRY Perms',
        'TYPE TypeOK',
        'TYPE_CONSTRAINT Bounds',
        'CONSTRAINT C1 C2',
        'ACTION_CONSTRAINT AC1',
        'CHECK_DEADLOCK FALSE',
        'INIT Init',
        'NEXT Next',
        'CONSTANT N(1, {2}) = 3 Size <- Small Pool <- [M] Default Mutex!Lock = 1'
      ].join('\n')
    )
    expect([
      config.spec,
      config.view,
      config.symmetry,
      config.type,
      config.typeConstraint,
      config.constraints,
      config.actionConstraints,
      config.checkDeadlock,
      config.init,
      config.next
    ]).toStrictEqual(['Spec', 'View', 'Perms', 'TypeOK', 'Bounds', ['C1', 'C2'], ['AC1'], false, 'Init', 'Next'])
    expect(config.sections[0]).toStrictEqual({ key: 'SPECIFICATION', line: 1, tokens: ['Spec'] })
    const constant = config.sections.at(-1)
    expect(constant?.key).toBe('CONSTANT')
    expect(constant?.line).toBe(constantSectionLine)
    expect(constant?.tokens.slice(0, 10)).toStrictEqual(['N', '(', '1', ',', '{', '2', '}', ')', '=', '3'])
    expect(constant?.tokens.slice(10, shorthandBindingStart)).toStrictEqual([
      'Size',
      '<-',
      'Small',
      'Pool',
      '<-',
      '[',
      'M',
      ']',
      'Default'
    ])
    expect(constant?.tokens.slice(shorthandBindingStart)).toStrictEqual(['Mutex', '!', 'Lock', '=', '1'])
  })
})

describe('reading the names a TLC config lists', () => {
  test('collects invariant, property, constraint, and action constraint names in order', () => {
    const config = read(
      [
        'INVARIANT A',
        'INVARIANTS B C',
        'PROPERTY P',
        'PROPERTIES Q',
        'CONSTRAINT K',
        'CONSTRAINTS L',
        'ACTION_CONSTRAINT X',
        'ACTION_CONSTRAINTS Y'
      ].join('\n')
    )
    expect(config.invariants).toStrictEqual(['A', 'B', 'C'])
    expect(config.properties).toStrictEqual(['P', 'Q'])
    expect(config.constraints).toStrictEqual(['K', 'L'])
    expect(config.actionConstraints).toStrictEqual(['X', 'Y'])
    expect(config.sections.map((section) => section.key).join(' ')).toBe(
      'INVARIANT INVARIANT PROPERTY PROPERTY CONSTRAINT CONSTRAINT ACTION_CONSTRAINT ACTION_CONSTRAINT'
    )
  })
})

describe('reading an empty TLC config', () => {
  test('reads an empty config, a comment-only config, and a nested comment as empty', () => {
    for (const text of ['', '\\* nothing here', '(* a (* nested *) block *)']) {
      expect(read(text)).toStrictEqual({
        sections: [],
        invariants: [],
        properties: [],
        constraints: [],
        actionConstraints: []
      })
    }
  })

  test('reads the string escapes TLC allows and the CRLF endings Windows writes', () => {
    const config = read('CONSTANT S = "a\\n\\t\\r\\f\\\\\\""\r\nCONSTANT T = "plain"')
    expect(config.sections[0]?.tokens).toStrictEqual(['S', '=', '"a\\n\\t\\r\\f\\\\\\""'])
    expect(config.sections[1]?.tokens).toStrictEqual(['T', '=', '"plain"'])
    expect(config.sections[1]?.line).toBe(2)
  })
})

describe('refusing a name a TLC config would not define', () => {
  test('refuses a name TLC would not define, and names the file and line', () => {
    expect(() => read('INIT 1')).toThrow(
      /M\.cfg at line 1\. The initial predicate 1 specified in the configuration file is not defined/
    )
    expect(() => read('INVARIANT 12')).toThrow(/The invariant 12 specified in the configuration file is not defined/)
    expect(() => read('CONSTANT 1 = 2')).toThrow(/TLC would read 1 as a constant name, and it is not a name/)
  })

  test('refuses a keyword where TLC reads a name, a value, or a constant', () => {
    expect(() => read('INIT NEXT')).toThrow(/TLC would read the keyword NEXT as the name after INIT/)
    expect(() => read('CONSTANT S = INIT')).toThrow(/TLC would read the keyword INIT as a value/)
    expect(() => read('CONSTANT INIT = 1')).toThrow(/It was expecting a keyword, but did not find it/)
    expect(() => read('Init 1')).toThrow(/It was expecting a keyword, but did not find it/)
    expect(() => read('VIEW V\nVIEW W')).toThrow(/The keyword VIEW appeared twice/)
  })
})

describe('refusing a value a TLC config would read differently', () => {
  test('refuses a symbol, a character, or a number that TLC reads another way', () => {
    expect(() => read('CONSTANT X = []')).toThrow(/TLC reads \[\] as one TLA\+ symbol/)
    expect(() => read('CONSTANT X = =<')).toThrow(/TLC reads =< as one TLA\+ symbol/)
    expect(() => read('CONSTANT X - 1')).toThrow(/It cannot read the character "-"/)
    expect(() => read('CONSTANT X = é')).toThrow(/It cannot read the character "é" \(U\+00E9\) outside a string/)
    expect(() => read('CONSTANT X = 1\u00a02')).toThrow(/\(U\+00A0\) outside a string/)
    expect(() => read('CONSTANT X = 12_3')).toThrow(/TLC splits 12_3 into 12 _ 3, because a name needs a letter/)
    expect(() => read('CONSTANT N = {2147483648}')).toThrow(
      /TLC cannot read a number above 2147483647, such as 2147483648/
    )
  })

  test('refuses a string or a value that TLC would read differently', () => {
    expect(() => read('CONSTANT S = "a\\q"')).toThrow(/A string has a backslash before "q"/)
    expect(() => read('CONSTANT S = "\u0000"')).toThrow(/A string has the character U\+0000/)
    expect(() => read('CONSTANT S = {1, 2')).toThrow(/It was expecting }, but did not find it/)
    expect(() => read('CONSTANT S =')).toThrow(/It was expecting a value, but did not find it/)
    expect(() => read('CONSTANT X(1 2)')).toThrow(/An operator's arguments are one or more values in \( \)/)
    expect(() => read('CONSTANT X <-')).toThrow(/Expected an identifier after <-\./)
    expect(() => read('CONSTANT X <- [M')).toThrow(/It was expecting \], but did not find it/)
  })
})

describe('reporting the first TLC config problem', () => {
  test('reports the first problem it found once it has read the whole file', () => {
    expect(() => read('INIT 1\nINVARIANT 2')).toThrow(/The initial predicate 1 specified/)
  })
})
