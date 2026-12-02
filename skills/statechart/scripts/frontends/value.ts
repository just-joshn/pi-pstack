import type { Value } from '../ir.ts'

const TAB = 9
const LINE_FEED = 10
const CARRIAGE_RETURN = 13
const SPACE = 32
const QUOTE = 34
const COMMA = 44
const HYPHEN = 45
const DIGIT_ZERO = 48
const DIGIT_NINE = 57
const COLON = 58
const LESS_THAN = 60
const GREATER_THAN = 62
const AT = 64
const UPPER_A = 65
const UPPER_Z = 90
const BACKSLASH = 92
const UNDERSCORE = 95
const LOWER_A = 97
const LOWER_Z = 122
const PIPE = 124
const ASCII_LIMIT = 127
const FULL_STOP = 46
const LINE_SEPARATOR = 0x2028
const PARAGRAPH_SEPARATOR = 0x2029

const BRACKET_WIDTH = 128

export const BRACKET = new Int8Array(BRACKET_WIDTH)
for (const c of '<{[(') BRACKET[c.charCodeAt(0)] = 1
for (const c of '>}])') BRACKET[c.charCodeAt(0)] = -1
const PUNCT = new Map([
  [LESS_THAN, '<<'],
  [GREATER_THAN, '>>'],
  [PIPE, '|->'],
  [COLON, ':>'],
  [AT, '@@'],
  [FULL_STOP, '..']
])
const SPACE_PATTERN = /\s/
export const isSpace = (c: number) =>
  c === SPACE || (c >= TAB && c <= CARRIAGE_RETURN) || (c > ASCII_LIMIT && SPACE_PATTERN.test(String.fromCharCode(c)))
const isDigit = (c: number) => c >= DIGIT_ZERO && c <= DIGIT_NINE
const isWord = (c: number) =>
  isDigit(c) || (c >= UPPER_A && c <= UPPER_Z) || (c >= LOWER_A && c <= LOWER_Z) || c === UNDERSCORE
const isLineEnd = (c: number) =>
  c === LINE_FEED || c === CARRIAGE_RETURN || c === LINE_SEPARATOR || c === PARAGRAPH_SEPARATOR

export const tokenEnd = (s: string, i: number) => {
  const c = s.charCodeAt(i)
  if (c === QUOTE) {
    for (let j = i + 1; j < s.length; j++) {
      const d = s.charCodeAt(j)
      if (d === QUOTE) return j + 1
      if (d === BACKSLASH && (++j >= s.length || isLineEnd(s.charCodeAt(j)))) return -1
    }
    return -1
  }
  const punct = PUNCT.get(c)
  if (punct) return s.startsWith(punct, i) ? i + punct.length : -1
  if (BRACKET[c] || c === COMMA) return i + 1
  let j = i + 1
  if (c === HYPHEN || isDigit(c)) {
    while (isDigit(s.charCodeAt(j))) j++
    return c === HYPHEN && j === i + 1 ? -1 : j
  }
  if (!isWord(c)) return -1
  while (isWord(s.charCodeAt(j))) j++
  return j
}

const SAMPLE_WIDTH = 20

export const unreadable = (text: string, pos: number) =>
  new Error(`cannot read TLA+ value at "${text.slice(pos, pos + SAMPLE_WIDTH)}"`)

const INT = /^-?\d+$/
const NAME = /^\w*[A-Za-z]\w*$/
const UNESCAPED: { [c: string]: string } = {
  '"': '"',
  '\\': '\\',
  n: '\n',
  t: '\t',
  r: '\r',
  f: '\f'
}

const models = new Map<string, Value>()
const model = (name: string) => {
  let v = models.get(name)
  if (v === undefined) {
    v = { kind: 'model', name }
    models.set(name, v)
  }
  return v
}

type Cursor = { text: string; tokens: string[]; starts: number[]; i: number }

const fail = ({ text, starts, i }: Cursor): never => {
  throw unreadable(text, (i < starts.length ? starts[Math.max(i - 1, 0)] : undefined) ?? text.length)
}

const next = (state: Cursor) => {
  const t = state.tokens[state.i]
  if (t === undefined) return fail(state)
  state.i++
  return t
}

const eat = (state: Cursor, t: string) => {
  if (next(state) !== t) fail(state)
}

const items = <T>(state: Cursor, close: string, item: (state: Cursor) => T) => {
  const out: T[] = []
  if (state.tokens[state.i] === close) {
    state.i++
    return out
  }
  for (;;) {
    out.push(item(state))
    const t = next(state)
    if (t === close) return out
    if (t !== ',') fail(state)
  }
}

const readString = (state: Cursor, t: string) => {
  let s = ''
  for (let j = 1, from = 1; ; ) {
    const k = t.indexOf('\\', j)
    if (k === -1 || k >= t.length - 1) return s + t.slice(from, -1)
    const c = UNESCAPED[t.charAt(k + 1)]
    if (c === undefined) fail(state)
    s += t.slice(from, k) + c
    j = from = k + 2
  }
}

const readTuple = (state: Cursor): Value => {
  const values = items(state, '>>', readValue)
  const keys: Value[] = []
  for (let k = 1; k <= values.length; k++) keys.push(k)
  return { kind: 'function', printedAs: 'tuple', keys, values }
}

const readRecord = (state: Cursor): Value => {
  const keys: Value[] = []
  const values: Value[] = []
  items(state, ']', () => {
    const name = next(state)
    if (!NAME.test(name)) fail(state)
    eat(state, '|->')
    keys.push(name)
    values.push(readValue(state))
  })
  return { kind: 'function', printedAs: 'record', keys, values }
}

const readPairs = (state: Cursor): Value => {
  const keys: Value[] = []
  const values: Value[] = []
  do {
    keys.push(readValue(state))
    eat(state, ':>')
    values.push(readValue(state))
  } while (next(state) === '@@')
  if (state.tokens[state.i - 1] !== ')') fail(state)
  return { kind: 'function', printedAs: 'pairs', keys, values }
}

const readValue = (state: Cursor): Value => {
  const t = next(state)
  switch (t) {
    case 'TRUE':
      return true
    case 'FALSE':
      return false
    case '{':
      return { kind: 'set', members: items(state, '}', readValue) }
    case '<<':
      return readTuple(state)
    case '[':
      return readRecord(state)
    case '(':
      return readPairs(state)
  }
  if (t.charCodeAt(0) === QUOTE) return readString(state, t)
  if (INT.test(t)) {
    if (state.tokens[state.i] !== '..') return Number(t)
    state.i++
    const hi = next(state)
    if (!INT.test(hi)) fail(state)
    return { kind: 'interval', lo: Number(t), hi: Number(hi) }
  }
  if (NAME.test(t)) return model(t)
  return fail(state)
}

export function parseValue(text: string): Value {
  const state: Cursor = { text, tokens: [], starts: [], i: 0 }
  for (let pos = 0; ; ) {
    while (pos < text.length && isSpace(text.charCodeAt(pos))) pos++
    if (pos === text.length) break
    const end = tokenEnd(text, pos)
    if (end === -1) throw unreadable(text, pos)
    state.tokens.push(text.slice(pos, end))
    state.starts.push(pos)
    pos = end
  }
  const out = readValue(state)
  if (state.i < state.tokens.length) {
    state.i++
    fail(state)
  }
  return out
}
