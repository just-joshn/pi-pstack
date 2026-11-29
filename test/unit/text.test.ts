import { expect, test } from 'vitest'

import { sanitizeTerminal } from '../../src/lib/text.ts'

const wideLimit = 100
const narrowLimit = 3

test('keeps report line breaks and tabs while removing escape and control characters', () => {
  expect(sanitizeTerminal('\u001b[2J# Title\n\n- one\tend\u0007', wideLimit)).toBe('# Title\n\n- one\tend ')
})

test('bounds the text it hands to the terminal', () => {
  expect(sanitizeTerminal('abcdef', narrowLimit)).toBe('abcdef'.slice(0, narrowLimit))
})
