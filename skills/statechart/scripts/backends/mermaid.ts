import { append, byText, type Chart, type ChartState, type Region, tupleKey } from '../ir.ts'

const BLANK = /\p{White_Space}/u
const SAFE = /^[\p{L}\p{N} !'()+,\-./=?[\]"_|@{}:\\^%<>]$/u
const HAZARD = /:(?=:|$|\S*#)|\\(?=n)|%(?=%)|<(?=[\p{L}/!?])|_(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])_/giu
const DIRECTION = /(direction)\s+(?=LR|RL|TB|BT)/gi
const DOUBLE_BRACKET = /\[(?=\[)/g
const C4 = /C4(?=Container|Component|Dynamic|Deployment)/g
const UNDRAWN = /[\0\x80-\x9f]/
const REWRITTEN = ['ﬂ°', '¶ß']
const TITLE_OPEN = 'ﬂ°°'
const TITLE_CLOSE = '¶ß'
const MARKER = /(?<=marker-end=)"/g
const ASCII_SIZE = 128
const SURROGATE_FIRST = 0xd800
const SURROGATE_LAST = 0xdfff
const LEAD_SURROGATE_LAST = 0xdbff
const TRAIL_SURROGATE_FIRST = 0xdc00
const ASTRAL_BASE = 0x10000
const SURROGATE_BITS = 10
const REPLACEMENT_CHARACTER = 0xfffd
const WORD_JOINER = 0x2060
const LESS_THAN_CODE = 60
const firstOf = new Map<number, number>()
for (const pair of REWRITTEN) {
  const [first = 0, second = 0] = [...pair].map((c) => c.codePointAt(0) ?? 0)
  firstOf.set(second, first)
}
const KEPT = 0
const BLANKED = 1
const DROPPED = 2
const CODED = 3
const JOINS = 4
const kindOf = (n: number) => {
  const c = String.fromCodePoint(n)
  const kind = c === ' ' ? KEPT : BLANK.test(c) ? BLANKED : UNDRAWN.test(c) ? DROPPED : SAFE.test(c) ? KEPT : CODED
  return firstOf.has(n) ? kind | JOINS : kind
}
const ASCII = Uint8Array.from({ length: ASCII_SIZE }, (_, n) => kindOf(n))
const wide = new Map<number, number>()
const kindAt = (n: number) => {
  if (n < ASCII_SIZE) return ASCII[n] ?? kindOf(n)
  let kind = wide.get(n)
  if (kind === undefined) {
    kind = kindOf(n)
    wide.set(n, kind)
  }
  return kind
}
const encode = (s: string, ref: (n: number) => string) => {
  let out = ''
  let run = 0
  let last = -1
  for (let i = 0; i < s.length; ) {
    let n = s.charCodeAt(i)
    let width = 1
    if (n >= SURROGATE_FIRST && n <= SURROGATE_LAST) {
      const low = s.charCodeAt(i + 1)
      if (n <= LEAD_SURROGATE_LAST && low >= TRAIL_SURROGATE_FIRST && low <= SURROGATE_LAST) {
        n = ASTRAL_BASE + ((n - SURROGATE_FIRST) << SURROGATE_BITS) + (low - TRAIL_SURROGATE_FIRST)
        width = 2
      } else n = REPLACEMENT_CHARACTER
    }
    let kind = kindAt(n)
    if (kind === DROPPED) {
      out += s.slice(run, i)
      run = i + width
    } else {
      const joined = kind >= JOINS && firstOf.get(n) === last
      kind &= ~JOINS
      if (joined || kind !== KEPT) {
        out += s.slice(run, i)
        if (joined) out += ref(WORD_JOINER)
        if (kind === KEPT) run = i
        else {
          out += kind === BLANKED ? ' ' : ref(n)
          run = i + width
        }
      }
      last = n
    }
    i += width
  }
  return out + s.slice(run)
}
const titleRef = (n: number) => `${TITLE_OPEN}${n}${TITLE_CLOSE}`
const code = (s: string, ref: (n: number) => string) =>
  encode(s, ref)
    .replace(MARKER, `${ref(WORD_JOINER)}"`)
    .replace(HAZARD, (c) => ref(c.charCodeAt(0)))
const esc = (s: string, quoted = false) => {
  const plain = code(s, (n) => `#${n};`)
  const out = quoted ? plain.replaceAll('"', '#34;') : plain
  if (!out.trim()) return '#32;'
  const turned = out.replace(DIRECTION, '$1#32;')
  const opened = turned.includes('[[') ? turned.replace(DOUBLE_BRACKET, '#91;') : turned
  return opened.includes('C4') ? opened.replace(C4, 'C#52;') : opened
}

const or = (names: Iterable<string>) => [...names].sort(byText).join(' or ')

type Edge = { from: string[]; start: boolean; to: string[]; label: string | undefined }
type Rules = { breaks: Set<string>; mayBreak: Set<string> }
type Stroke = {
  out: string[]
  id: (path: string[]) => string
  idOf: (path: string[]) => string
  line: (e: Edge, indent: string) => string
  drawn: Edge[]
  colors: { [group: string]: string }
}

const within = (parent: string[], path: string[]) =>
  path.length >= parent.length && parent.every((p, i) => path[i] === p)
const wayIn = (e: Edge) => tupleKey([e.start, e.from])

export function drawnEdges(r: Region): Edge[] {
  let out: Edge[] = []
  for (const s of r.states) if (s.start) out.push({ from: [], start: true, to: s.path, label: undefined })
  for (const s of r.steps)
    out.push({
      from: s.from,
      start: false,
      to: s.to,
      label: s.label + (s.when ? ` [${s.when}]` : '')
    })
  const parents = new Map<string, string[]>()
  for (const s of r.states)
    for (let i = 1; i < s.path.length; i++) {
      const prefix = s.path.slice(0, i)
      parents.set(tupleKey(prefix), prefix)
    }
  for (const parent of [...parents.values()].sort((a, b) => a.length - b.length)) {
    const into = out.filter((e) => e.to.length > parent.length && within(parent, e.to) && !within(parent, e.from))
    const [first] = into
    if (!first || into.some((e) => wayIn(e) !== wayIn(first))) continue
    const one = into.length === 1
    const at = out.indexOf(first)
    out = out.filter((e) => !into.includes(e))
    out.splice(
      at,
      0,
      { ...first, to: parent, label: one ? first.label : undefined },
      ...into.map((e) => ({
        from: parent,
        start: true,
        to: e.to,
        label: one ? undefined : e.label
      }))
    )
  }
  return out
}

const MARK_STYLES = {
  breaks: 'fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834',
  mayBreak: 'fill:#fff3e6,stroke:#e8730c,stroke-width:2.5px,color:#b85a06'
}

const markOf = (leaf: ChartState) => {
  if (!leaf.breaks.length || leaf.works) return undefined
  return leaf.breaks.some((b) => b.always) ? 'breaks' : 'mayBreak'
}

class MermaidWriter {
  private readonly chart: Chart
  private readonly marks: string[] = []
  private readonly used = new Set<string>()
  private readonly rules: Rules = { breaks: new Set<string>(), mayBreak: new Set<string>() }
  private next = 0

  constructor(chart: Chart) {
    this.chart = chart
  }

  lines() {
    const body = this.body()
    const legend = this.legend()
    const lines: string[] = []
    const title = this.chart.title && code(this.chart.title, titleRef).replaceAll('<', titleRef(LESS_THAN_CODE))
    if (title) lines.push('---', `title: ${JSON.stringify(title)}`, '---')
    lines.push('stateDiagram-v2')
    if (this.chart.regions.length > 1) lines.push('  direction LR')
    if (legend.length) {
      lines.push('  state "Legend" as legend {')
      for (const [i, [text]] of legend.entries()) lines.push(`    lg${i}: ${esc(text)}`)
      lines.push('  }')
      for (const [i, [, cls]] of legend.entries()) lines.push(`  class lg${i} ${cls}`)
    }
    for (const line of body) lines.push(line)
    for (const [cls, style] of Object.entries(MARK_STYLES)) {
      if (this.used.has(cls)) lines.push(`  classDef ${cls} ${style}`)
    }
    for (const line of this.marks) lines.push(line)
    return lines
  }

  private body() {
    const { regions } = this.chart
    if (regions.length === 1) {
      const [only] = regions
      return only ? this.region(only) : []
    }
    const body = ['  state "At the same time" as all {']
    for (const [i, r] of regions.entries()) {
      if (i) body.push('    --')
      body.push(`    state "${esc(r.name, true)}" as r${i} {`)
      for (const line of this.region(r)) body.push(`    ${line}`)
      body.push('    }')
    }
    body.push('  }')
    return body
  }

  private legend() {
    const entries: [string, string][] = [
      ...Object.entries(this.chart.colors),
      [`Breaks ${or(this.rules.breaks)}`, 'breaks'],
      [`Breaks ${or(this.rules.mayBreak)} in some cases`, 'mayBreak'],
      [`Path to the ${or(this.chart.paths)} bug`, 'bugPath'],
      [`Repeats forever, so ${or(this.chart.loops)} breaks`, 'repeats']
    ]
    const legend: [string, string][] = []
    for (const entry of entries) if (this.used.has(entry[1])) legend.push(entry)
    return legend
  }

  private region(r: Region) {
    const out: string[] = []
    const topIds = new Map<string, string>()
    const nestedIds = new Map<string, string>()
    const id = (path: string[]) => this.id(path, topIds, nestedIds)
    const known = new Map<string[], string>()
    const idOf = (path: string[]) => {
      const seen = known.get(path)
      if (seen !== undefined) return seen
      const s = id(path)
      known.set(path, s)
      return s
    }
    const drawn = drawnEdges(r)
    const line = (e: Edge, indent: string) => {
      const tail = e.label === undefined ? '' : `: ${esc(e.label)}`
      return `${indent}${e.start ? '[*]' : idOf(e.from)} --> ${idOf(e.to)}${tail}`
    }
    this.tree({ out, id, idOf, line, drawn, colors: this.chart.colors }, [], '  ', r.states)
    for (const e of drawn) if (!e.start || !e.from.length) out.push(line(e, '  '))
    return out
  }

  private tree(stroke: Stroke, prefix: string[], indent: string, below: ChartState[]) {
    const heads = new Map<string, ChartState[]>()
    for (const s of below) {
      const head = s.path[prefix.length]
      if (head !== undefined) append(heads, head, s)
    }
    for (const [head, under] of heads) {
      const path = [...prefix, head]
      let leaf: ChartState | undefined
      const inner: ChartState[] = []
      for (const s of under)
        if (s.path.length > path.length) inner.push(s)
        else leaf = s
      if (inner.length) this.group(stroke, path, indent, head, inner)
      else if (leaf) this.leaf(stroke, indent, head, leaf)
    }
  }

  private group(stroke: Stroke, path: string[], indent: string, head: string, inner: ChartState[]) {
    stroke.out.push(`${indent}state "${esc(head, true)}" as ${stroke.id(path)} {`)
    this.tree(stroke, path, `${indent}  `, inner)
    const key = tupleKey(path)
    for (const e of stroke.drawn) {
      if (e.start && tupleKey(e.from) === key) stroke.out.push(stroke.line(e, `${indent}  `))
    }
    stroke.out.push(`${indent}}`)
  }

  private leaf(stroke: Stroke, indent: string, head: string, leaf: ChartState) {
    const sid = stroke.idOf(leaf.path)
    stroke.out.push(`${indent}${sid}: ${esc(head)}`)
    const mark = markOf(leaf)
    if (mark) for (const b of leaf.breaks) this.rules[mark].add(b.rule.name)
    const trail = [leaf.lead && 'bugPath', leaf.repeats && 'repeats']
    const color = leaf.group === undefined ? undefined : stroke.colors[String(leaf.group)]
    for (const cls of [color, mark, ...trail]) {
      if (!cls) continue
      this.used.add(cls)
      this.marks.push(`  class ${sid} ${cls}`)
    }
  }

  private id(path: string[], topIds: Map<string, string>, nestedIds: Map<string, string>) {
    const top = path.length === 1 ? path[0] : undefined
    const named = top === undefined ? nestedIds : topIds
    const key = top ?? tupleKey(path)
    const seen = named.get(key)
    if (seen !== undefined) return seen
    const s = `s${this.next++}`
    named.set(key, s)
    return s
  }
}

export function mermaidLines(chart: Chart) {
  return new MermaidWriter(chart).lines()
}

export const mermaid = (chart: Chart) => mermaidLines(chart).join('\n')
