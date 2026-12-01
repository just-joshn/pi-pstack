import { type Mark, memo, type Part, type Value } from '../ir.ts'
import { BRACKET, isSpace, parseValue, tokenEnd, unreadable } from './value.ts'

const COMMA = 44
const INNER_DEPTH = 2
const EXCERPT_LENGTH = 2000

const markTexts = (chunk: string, top: number[], inner: number[]) => {
  const [a, b, extra] = top
  if (a === undefined || b === undefined || extra !== undefined) return undefined
  const open = chunk.indexOf('<<', a)
  const close = chunk.lastIndexOf('>>', b)
  const end = chunk.trimEnd().length - 2
  if (open < 0 || chunk.slice(a + 1, open).trim() || chunk.slice(close + 2, b).trim()) return undefined
  if (!chunk.startsWith('>>', end)) return undefined
  const cuts: number[] = []
  for (const k of inner) if (k > open && k < close) cuts.push(k)
  cuts.push(close)
  const texts: string[] = []
  let from = open + 1
  for (const cut of cuts) {
    texts.push(chunk.slice(from + 1, cut))
    from = cut
  }
  return { values: texts, rules: chunk.slice(b + 1, end) }
}

const ruleNames = (v: Value) => {
  if (typeof v !== 'object' || v.kind !== 'set') return undefined
  const names: string[] = []
  for (const m of v.members) {
    if (typeof m !== 'string') return undefined
    names.push(m)
  }
  return names
}

export function* readMarks(messages: Iterable<Part>, tag: string): Generator<Mark> {
  const read = memo(parseValue)
  const start = `"${tag}",`
  let chunk = ''
  let depth = 0
  let top: number[] = []
  let inner: number[] = []
  for (const line of messages) {
    if (typeof line !== 'string') continue
    if (!chunk) {
      if (!line.startsWith('<<') || !line.slice(2).trimStart().startsWith(start)) continue
      depth = 0
      top = []
      inner = []
    }
    const base = chunk.length
    chunk += `${line}\n`
    let i = 0
    let last = 0
    while (i < line.length) {
      const c = line.charCodeAt(i)
      if (isSpace(c)) {
        i++
        continue
      }
      const j = tokenEnd(line, i)
      if (j === -1) throw unreadable(`${line}\n`, last)
      if (c === COMMA && depth === 1) top.push(base + i)
      else if (c === COMMA && depth === INNER_DEPTH) inner.push(base + i)
      depth += BRACKET[c] ?? 0
      i = last = j
    }
    if (depth > 0) continue
    const texts = markTexts(chunk, top, inner)
    const values: Value[] = []
    if (texts) for (const v of texts.values) values.push(read(v))
    const broken = texts && ruleNames(read(texts.rules))
    if (!broken) throw new Error(`TLC printed a mark that the command cannot read:\n${chunk.slice(0, EXCERPT_LENGTH)}`)
    chunk = ''
    yield { values, broken }
  }
  if (chunk)
    throw new Error(
      `TLC's output ends inside a marked state, so the command cannot tell which rules it breaks:\n${chunk.slice(0, EXCERPT_LENGTH)}`
    )
}
