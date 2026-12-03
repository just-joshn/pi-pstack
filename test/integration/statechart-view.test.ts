import { inspect } from 'node:util'

import { expect, test } from 'vitest'

import { parseValue } from '../../skills/statechart/scripts/frontends/value.ts'
import { checkView, json } from '../../skills/statechart/scripts/frontends/view.ts'

const three = 3
const unknownColor = 7
const readyColor = Object.fromEntries([['Ready', 'teal']])
const unknownColors = Object.fromEntries([
  ['Ready', 'red'],
  ['Other', unknownColor]
])

test('Statechart view callbacks receive JSON values and configured labels', () => {
  const from = { x: parseValue('<<1, "open">>'), choices: parseValue('{closed, open}') }
  const to = { x: parseValue('[left |-> 2, right |-> 3]'), choices: parseValue('1..3') }
  const view = checkView(
    {
      title: 'Example',
      state: (vars: unknown) => JSON.stringify(vars),
      step: (action: string, left: unknown, right: unknown) => ({ action, left, right }),
      group: () => 'Ready',
      colors: readyColor
    },
    inspect
  )
  const left = { x: { 1: 1, 2: 'open' }, choices: ['closed', 'open'] }
  const right = { x: { left: 2, right: three }, choices: [1, 2, three] }
  expect(view.title).toBe('Example')
  expect(view.state?.(from)).toBe(JSON.stringify(left))
  expect(view.state?.(to)).toBe(JSON.stringify(right))
  expect(view.step?.('Next', from, to)).toStrictEqual({ action: 'Next', left, right })
  expect(view.group?.(from)).toBe('Ready')
  expect(view.colors?.Ready).toBe('teal')
})

test('an uncolored Statechart group fails with its name, while an omitted group is allowed', () => {
  const view = checkView({ group: () => 'Unknown', colors: readyColor }, inspect)
  expect(() => view.group?.({})).toThrow(/returned "Unknown", which colors does not name/)
  const ungrouped = checkView({ group: () => undefined, colors: {} }, inspect)
  expect(ungrouped.group?.({})).toBe(undefined)
})

test.each([
  [{ extra: true }, /exports extra, which the command does not read/],
  [{ state: 'Idle', title: 17 }, /state must be a function and title must be a string/],
  [{ group: () => 'Ready' }, /exports group\(\) but no colors/],
  [{ colors: unknownColors }, /the color "red" and "Other" the color 7/]
] as const)('rejects unsupported Statechart view exports (%j)', (exports, diagnostic) => {
  expect(() => checkView(exports, inspect)).toThrow(diagnostic)
})

test('json() rejects oversized intervals to avoid memory exhaustion', () => {
  expect(json({ kind: 'interval', lo: 1, hi: 3 })).toStrictEqual([1, 2, three])
  expect(json({ kind: 'interval', lo: 5, hi: 2 })).toStrictEqual([])
  expect(() => json({ kind: 'interval', lo: 0, hi: 100_000 })).toThrow(/exceeding the 100000-element limit/)
})
