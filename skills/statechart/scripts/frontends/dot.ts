import type { Graph, State, Step, Value, Vars } from '../ir.ts'
import { parseValue } from './value.ts'

const STATE_PREFIX = '/\\ '

const unescapeDot = (s: string) => {
  let i = s.indexOf('\\')
  if (i === -1) return s
  let out = ''
  let from = 0
  for (; i !== -1 && i + 1 < s.length; i = s.indexOf('\\', i)) {
    const c = s[i + 1]
    if (c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029') {
      i++
      continue
    }
    out += s.slice(from, i) + (c === 'n' ? '\n' : c)
    i += 2
    from = i
  }
  return out + s.slice(from)
}

export const parseState = (label: string, parsed = new Map<string, [string, Value]>()): Vars => {
  const pairs: [string, Value][] = []
  for (const part of (label.startsWith(STATE_PREFIX) ? label.slice(STATE_PREFIX.length) : label).split('\n/\\ ')) {
    let pair = parsed.get(part)
    if (!pair) {
      const [, name, value] = /^(\w+)\s*=\s*([\s\S]*)$/.exec(part) ?? []
      if (!name || value === undefined) throw new Error(`cannot read the TLC state line "${part}"`)
      pair = [name, parseValue(value)]
      parsed.set(part, pair)
    }
    pairs.push(pair)
  }
  return Object.fromEntries(pairs)
}

export type Lines = string | Iterable<string>

export const splitLines = (text: string) => (text.endsWith('\r') ? text.slice(0, -1) : text).split(/\r?\n/)

export const linesOf = (input: Lines) => (typeof input === 'string' ? splitLines(input) : input)

export function parseDot(input: Lines): Graph {
  const states = new Map<string, State>()
  const steps = new Map<string, Step>()
  const parsed = new Map<string, [string, Value]>()
  const owned = new Map<string, string>()
  const own = (s: string) => {
    let copy = owned.get(s)
    if (copy === undefined) {
      copy = String(JSON.parse(JSON.stringify(s)))
      owned.set(copy, copy)
    }
    return copy
  }
  for (const line of linesOf(input)) {
    const [, from, to, action] = /^(-?\d+) -> (-?\d+) \[label="([^"]*)"/.exec(line) ?? []
    if (from !== undefined && to !== undefined && action !== undefined) {
      steps.set(`${from} ${to} ${action}`, { from: own(from), to: own(to), action: own(action) })
      continue
    }
    const [, id, label, filled] = /^(-?\d+) \[label="((?:[^"\\]|\\.)*)"(,style = filled)?/.exec(line) ?? []
    if (id !== undefined && label !== undefined)
      states.set(own(id), {
        vars: parseState(unescapeDot(label), parsed),
        start: !!filled,
        breaks: []
      })
  }
  for (const loose of steps.values())
    if (!states.has(loose.from) || !states.has(loose.to))
      throw new Error(`The TLC graph dump has a step ${loose.action} to or from a state that it does not list.`)
  return { states, steps: [...steps.values()] }
}
