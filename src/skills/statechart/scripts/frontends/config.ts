import { CHECK_DEADLOCK, type Config } from '../ir.ts'

type ListField = 'invariants' | 'properties' | 'constraints' | 'actionConstraints'
type Section = {
  key: string
  plural?: string
  field?: ListField | 'checkDeadlock' | 'init' | 'next' | 'spec' | 'view' | 'symmetry' | 'type' | 'typeConstraint'
  undefinedNoun?: string
}
const isListField = (field: Section['field']): field is ListField =>
  field === 'invariants' || field === 'properties' || field === 'constraints' || field === 'actionConstraints'

const SECTIONS = new Map<string, Section>()
for (const section of [
  { key: 'CONSTANT', plural: 'CONSTANTS' },
  { key: CHECK_DEADLOCK, field: 'checkDeadlock' },
  { key: 'INIT', field: 'init', undefinedNoun: 'initial predicate' },
  { key: 'NEXT', field: 'next', undefinedNoun: 'next state action' },
  { key: 'SPECIFICATION', field: 'spec', undefinedNoun: 'name' },
  { key: 'VIEW', field: 'view', undefinedNoun: 'view function' },
  { key: 'SYMMETRY', field: 'symmetry', undefinedNoun: 'symmetry function' },
  { key: 'TYPE', field: 'type' },
  { key: 'TYPE_CONSTRAINT', field: 'typeConstraint' },
  { key: 'INVARIANT', plural: 'INVARIANTS', field: 'invariants', undefinedNoun: 'invariant' },
  { key: 'PROPERTY', plural: 'PROPERTIES', field: 'properties', undefinedNoun: 'property' },
  { key: 'CONSTRAINT', plural: 'CONSTRAINTS', field: 'constraints', undefinedNoun: 'constraint' },
  {
    key: 'ACTION_CONSTRAINT',
    plural: 'ACTION_CONSTRAINTS',
    field: 'actionConstraints',
    undefinedNoun: 'action constraint'
  }
] satisfies Section[]) {
  SECTIONS.set(section.key, section)
  if (section.plural) SECTIONS.set(section.plural, section)
}
const NAME = /^\w*[A-Za-z]\w*$/
export { NAME }
const WORD = /\w+/y
const CONFIG_HOLDS = 'A config can hold only names, numbers, strings, comments, and the symbols { } ( ) [ ] , = ! <-.'
const KEYWORD_LENGTH = 3
const SYMBOL_LENGTH = 2
const ESCAPE_LENGTH = 2
const MAX_TLA_INTEGER = 2147483647
const HEX_RADIX = 16
const HEX_DIGITS = 4
const FIRST_CONTROL_CODE = 0x20
const FIRST_PRINTABLE_CODE = 0x7f

const shown = (c: string) => {
  const code = c.codePointAt(0) ?? 0
  const hex = `U+${code.toString(HEX_RADIX).toUpperCase().padStart(HEX_DIGITS, '0')}`
  if (code < FIRST_CONTROL_CODE || code === FIRST_PRINTABLE_CODE) return hex
  return code < FIRST_PRINTABLE_CODE ? `"${c}"` : `"${c}" (${hex})`
}

type Cannot = (line: number, words: string) => Error
type Token = { image: string; line: number }

const refused = (file: string, line: number, words: string) =>
  new Error(`TLC refuses the config ${file} at line ${line}. ${words}`)
const cannotRead = (file: string, line: number, words: string) =>
  new Error(`The command cannot read the config ${file} at line ${line}. ${words}`)

class Tokenizer {
  readonly tokens: Token[] = []
  private readonly text: string
  private readonly cannot: Cannot
  private line = 1
  private last = 1
  private i = 0

  constructor(text: string, cannot: Cannot) {
    this.text = text
    this.cannot = cannot
  }

  run() {
    if (this.text.startsWith('\uFEFF'))
      throw this.cannot(1, 'The file starts with a byte order mark. Save it as UTF-8 without one.')
    while (this.i < this.text.length) this.readToken()
    return { tokens: this.tokens, end: this.last }
  }

  private skip(to: number) {
    for (; this.i < to; this.i++) {
      this.last = this.line
      const c = this.text[this.i]
      if (c === '\n' || (c === '\r' && this.text[this.i + 1] !== '\n')) this.line++
    }
  }

  private push(image: string) {
    this.tokens.push({ image, line: this.line })
    this.skip(this.i + image.length)
  }

  private readToken() {
    const c = this.text.charAt(this.i)
    const two = this.text.slice(this.i, this.i + SYMBOL_LENGTH)
    const start = this.line
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') this.skip(this.i + 1)
    else if (two === '\\*') {
      const end = this.text.slice(this.i).search(/[\n\r]/)
      this.skip(end < 0 ? this.text.length : this.i + end)
    } else if (two === '(*') this.readBlockComment(start)
    else if (c === '"') this.readString(start)
    else if (/\w/.test(c)) this.readWord(start)
    else if (two === '<-') this.push(two)
    else if (['[]', ']_', '==', '=<', '!!'].includes(two))
      throw this.cannot(start, `TLC reads ${two} as one TLA+ symbol, and a config cannot hold it.`)
    else if ('{}()[],=!'.includes(c)) this.push(c)
    else {
      const ch = String.fromCodePoint(this.text.codePointAt(this.i) ?? 0)
      const where = ch > '\x7f' ? ' outside a string' : ''
      throw this.cannot(start, `It cannot read the character ${shown(ch)}${where}. ${CONFIG_HOLDS}`)
    }
  }

  private readBlockComment(start: number) {
    const marks = /\(\*|\*\)/g
    let depth = 0
    do {
      marks.lastIndex = this.i
      const m = marks.exec(this.text)
      if (!m) throw this.cannot(start, 'A comment starts here and does not end.')
      depth += m[0] === '(*' ? 1 : -1
      this.skip(m.index + m[0].length)
    } while (depth)
  }

  private readString(start: number) {
    let j = this.i + 1
    while (this.text[j] !== '"') {
      const ch = this.text[j]
      if (ch === undefined) throw this.cannot(start, 'A string starts here and does not end.')
      if (ch === '\n' || ch === '\r')
        throw this.cannot(
          start,
          'A string starts here and does not end on its line. Write \\n for a line break in a string.'
        )
      if (ch === '\0') throw this.cannot(start, 'A string has the character U+0000.')
      const escaped = this.text[j + 1]
      if (ch === '\\' && escaped !== undefined && !'"\\ntrf'.includes(escaped))
        throw this.cannot(
          start,
          `A string has a backslash before ${shown(escaped)}. A string can use only the escapes \\" \\\\ \\n \\t \\r \\f.`
        )
      j += ch === '\\' ? ESCAPE_LENGTH : 1
    }
    this.push(this.text.slice(this.i, j + 1))
  }

  private readWord(start: number) {
    WORD.lastIndex = this.i
    const word = WORD.exec(this.text)?.[0] ?? this.text.charAt(this.i)
    if (/^[WS]F_/.test(word))
      throw this.cannot(
        start,
        `TLC reads ${word.slice(0, KEYWORD_LENGTH)} at the start of a word as a TLA+ keyword, so it cannot read ${word} as a name.`
      )
    if (!/[A-Za-z]/.test(word) && word !== '_') {
      if (/\D/.test(word))
        throw this.cannot(
          start,
          `TLC splits ${word} into ${word.match(/\d+|_/g)?.join(' ')}, because a name needs a letter.`
        )
      if (Number(word) > MAX_TLA_INTEGER)
        throw this.cannot(start, `TLC cannot read a number above ${MAX_TLA_INTEGER}, such as ${word}.`)
    }
    this.push(word)
  }
}

class ConfigReader {
  private readonly file: string
  private readonly tokens: Token[]
  private readonly eof: Token
  private readonly config: Config = {
    sections: [],
    invariants: [],
    properties: [],
    constraints: [],
    actionConstraints: []
  }
  private at = 0
  private deferred: Error | undefined

  constructor(file: string, tokens: Token[], end: number) {
    this.file = file
    this.tokens = tokens
    this.eof = { image: '', line: end }
  }

  read(): Config {
    let t = this.next()
    while (t !== this.eof) t = this.section(t)
    if (this.deferred) throw this.deferred
    return this.config
  }

  private refused(line: number, words: string) {
    return refused(this.file, line, words)
  }

  private cannotRead(line: number, words: string) {
    return cannotRead(this.file, line, words)
  }

  private next() {
    return this.tokens[this.at++] ?? this.eof
  }

  private defer(error: Error) {
    this.deferred ??= error
  }

  private defined(t: Token, undefinedNoun: string | undefined) {
    if (!NAME.test(t.image))
      this.defer(
        this.refused(
          t.line,
          `The ${undefinedNoun} ${t.image} specified in the configuration file is not defined in the specification.`
        )
      )
  }

  private expectName(t: Token, what: string) {
    if (SECTIONS.has(t.image)) this.defer(this.cannotRead(t.line, `TLC would read the keyword ${t.image} as ${what}.`))
    else if (!NAME.test(t.image))
      this.defer(this.cannotRead(t.line, `TLC would read ${t.image} as ${what}, and it is not a name.`))
  }

  private value(first: Token): void {
    if (first === this.eof) throw this.refused(first.line, 'It was expecting a value, but did not find it.')
    if (first.image === '{') {
      let t = this.next()
      if (t.image === '}') return
      this.value(t)
      for (t = this.next(); t.image === ','; t = this.next()) this.value(this.next())
      if (t.image !== '}') throw this.refused(t.line, 'It was expecting }, but did not find it.')
    } else if (SECTIONS.has(first.image))
      this.defer(this.cannotRead(first.line, `TLC would read the keyword ${first.image} as a value.`))
    else if (!NAME.test(first.image) && !/^(\d+|".*")$/.test(first.image))
      this.defer(
        this.cannotRead(
          first.line,
          `TLC would read ${first.image} as a value. A value is a name, a number, a string, or a set in braces.`
        )
      )
  }

  private constant(first: Token, loc: number) {
    let t = first
    this.expectName(t, 'a constant name')
    for (t = this.next(); t.image === '!'; t = this.next()) {
      t = this.next()
      this.expectName(t, 'a constant name')
    }
    if (t.image === '<-') {
      t = this.next()
      if (t.image === '[') {
        t = this.next()
        if (t === this.eof) throw this.refused(t.line, 'Expected an identifier after <-[.')
        this.expectName(t, 'a module name')
        t = this.next()
        if (t.image !== ']') throw this.refused(t.line, 'It was expecting ], but did not find it.')
        t = this.next()
        if (t === this.eof) throw this.refused(t.line, 'Expected an identifier after <-[mod].')
      } else if (t === this.eof) throw this.refused(t.line, 'Expected an identifier after <-.')
      this.expectName(t, 'the name after <-')
      return
    }
    if (t.image === '(') {
      this.value(this.next())
      for (t = this.next(); t.image === ','; t = this.next()) this.value(this.next())
      if (t.image !== ')')
        throw this.refused(
          loc,
          "TLC gives no reason here. An operator's arguments are one or more values in ( ), with commas between them."
        )
      t = this.next()
    }
    if (t.image !== '=') throw this.refused(t.line, 'It was expecting = or <-, but did not find it.')
    t = this.next()
    if (t.image === '[') {
      t = this.next()
      if (t === this.eof) throw this.refused(t.line, 'Expected an identifier after =[.')
      this.expectName(t, 'a module name')
      t = this.next()
      if (t.image !== ']') throw this.refused(t.line, 'It was expecting ], but did not find it.')
      t = this.next()
    }
    this.value(t)
  }

  private section(keyword: Token): Token {
    const section = SECTIONS.get(keyword.image)
    if (!section) throw this.refused(keyword.line, 'It was expecting a keyword, but did not find it.')
    const { key, field, undefinedNoun } = section
    const begin = this.at
    let t = this.next()
    if (field === undefined) {
      for (; t !== this.eof && !SECTIONS.has(t.image); t = this.next()) this.constant(t, keyword.line)
    } else if (isListField(field)) {
      for (; t !== this.eof && !SECTIONS.has(t.image); t = this.next()) {
        this.config[field].push(t.image)
        this.defined(t, undefinedNoun)
      }
    } else {
      if (t === this.eof)
        throw this.refused(keyword.line, `The keyword ${keyword.image} was not followed by an identifier.`)
      if (field === 'checkDeadlock' && t.image !== 'TRUE' && t.image !== 'FALSE')
        throw this.refused(t.line, 'It was expecting TRUE or FALSE, but did not find it.')
      if (this.config[field] !== undefined)
        throw this.refused(keyword.line, `The keyword ${keyword.image} appeared twice.`)
      if (field === 'checkDeadlock') this.config[field] = t.image === 'TRUE'
      else {
        this.config[field] = t.image
        if (SECTIONS.has(t.image))
          this.defer(this.cannotRead(t.line, `TLC would read the keyword ${t.image} as the name after ${key}.`))
        else if (undefinedNoun) this.defined(t, undefinedNoun)
      }
      t = this.next()
    }
    const images = this.tokens.slice(begin, t === this.eof ? this.tokens.length : this.at - 1)
    this.config.sections.push({ key, line: keyword.line, tokens: images.map((token) => token.image) })
    return t
  }
}

export function readConfig({ file, text }: { file: string; text: string }): Config {
  const { tokens, end } = new Tokenizer(text, (line, words) => cannotRead(file, line, words)).run()
  return new ConfigReader(file, tokens, end).read()
}
