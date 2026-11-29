import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

import { readConfig } from '../../src/skills/statechart/scripts/frontends/config.ts'
import {
  initialOnlyProperties,
  readChecks,
  readSany,
  readSpec
} from '../../src/skills/statechart/scripts/frontends/spec.ts'

const configFile = 'Model.cfg'
const checks = (text: string) => readChecks({ configFile, config: readConfig({ file: configFile, text }) })

test('rejects a configuration that combines a complete specification with predicates', () => {
  expect(() => checks('SPECIFICATION Spec\nINIT Init\nNEXT Next')).toThrow(/both INIT\/NEXT and SPECIFICATION/)
  expect(() => checks('SPECIFICATION Spec\nNEXT Next')).toThrow(/both INIT\/NEXT and SPECIFICATION/)
})

test('requires an initial state predicate when no specification was named', () => {
  expect(() => checks('NEXT Next')).toThrow(/did not specify the initial state predicate/)
  expect(checks('SPECIFICATION Spec\nINVARIANT Inv\nCHECK_DEADLOCK FALSE')).toMatchObject({
    invariants: ['Inv'],
    deadlock: false,
    written: [{ key: 'SPECIFICATION', line: 1, tokens: ['Spec'] }]
  })
})

const model = readFileSync(new URL('../../tests/fixtures/statechart-check/symbols.xml', import.meta.url), 'utf8')

test('reads encoded identifiers in symbol order and ignores undeclared references', () => {
  const sany = readSany(model)
  expect(sany.variables).toStrictEqual(['x', 'y'])
  expect([...sany.definitions.keys()]).toStrictEqual(['y', 'x', 'StartSafe'])
  expect(readSany('<modules/>').variables).toStrictEqual([])
  expect(() => readSany('</unopened></extra>')).toThrow(/closes more tags than it opens/)
})

test('resolves substituted properties before determining which only check the initial state', () => {
  const sany = readSany(model)
  const configured = checks('INIT Init\nNEXT Next\nCONSTANT Alias <- StartSafe\nPROPERTY Alias Unknown')
  const spec = readSpec({ module: 'M', sany, checks: configured })
  expect([...initialOnlyProperties(sany, spec)]).toStrictEqual(['Alias'])
})
