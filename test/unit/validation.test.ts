import { expect, test } from 'vitest'

import { errorMessage, isRecord, parseJson } from '../../src/lib/validation.ts'

const thrownNumber = 42

function thrownBy(run: () => unknown): Error {
  try {
    run()
  } catch (error) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('expected the call to throw')
}

test('only plain non-null objects count as records', () => {
  expect(isRecord({})).toBe(true)
  expect(isRecord({ key: 1 })).toBe(true)
  for (const value of [null, undefined, [], 'text', '', 0, true]) expect(isRecord(value)).toBe(false)
})

test('an error message comes from an Error or from the thrown value itself', () => {
  expect(errorMessage(new Error('broken'))).toBe('broken')
  expect(errorMessage('plain')).toBe('plain')
  expect(errorMessage(thrownNumber)).toBe('42')
  expect(errorMessage(undefined)).toBe('undefined')
})

test('parsed JSON keeps its value, and invalid JSON names the source without its contents', () => {
  expect(parseJson('{"a":[1]}', 'config')).toStrictEqual({ a: [1] })
  expect(parseJson('null', 'config')).toBe(null)
  for (const source of ['', '{', 'secret-token']) {
    const failure = thrownBy(() => parseJson(source, 'config'))
    expect(failure.message).toBe('Invalid JSON in config')
    expect(failure.message).not.toContain('secret')
  }
})
