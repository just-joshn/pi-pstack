import { describe, expect, test } from 'vitest'
import { encodeLines, encodeText, renderFlow } from '../../../src/skills/statechart/scripts/lean/backends/mermaid.ts'
import type { Flow, FlowNode } from '../../../src/skills/statechart/scripts/lean/ir.ts'

const FIRST = 'n0'
const SECOND = 'n1'
const EDGE_LINES = 4
const FRONT_MATTER_LINES = 4
const TAIL_LINES = 4

const node = (id: string, shape: FlowNode['shape'], classes: string[] = []): FlowNode => ({
  id,
  lines: [`text ${id}`],
  shape,
  classes
})

const flow = (overrides: Partial<Flow> = {}): Flow => ({
  title: undefined,
  nodes: [node(FIRST, 'box'), node(SECOND, 'round')],
  edges: [],
  groups: [],
  legend: [],
  ...overrides
})

describe('encodeText', () => {
  test.each([
    ['--', /^#45;-$/],
    ['a---b', /^a#45;#45;-b$/],
    ['[[x]]', /^#91;\[x#93;\]$/],
    ['direction LR', /^direction#32;LR$/],
    ['C4Container', /^C#52;Container$/],
    ['a\tb\u00a0c', /^a b c$/],
    ['plain ASCII (ok)', /^plain ASCII \(ok\)$/],
    ['∀ x → y ⟨a⟩', /^∀ x → y ⟨a⟩$/],
    ['αβγ ΩΣ', /^αβγ ΩΣ$/],
    ['x₁ y²', /^x₁ y²$/]
  ])('encodes %j safely', (raw, expected) => {
    expect(encodeText(raw)).toMatch(expected)
  })

  test('replaces characters Mermaid cannot carry with numeric entities and drops control characters', () => {
    expect(encodeText('é')).toBe('#233;')
    expect(encodeText('\u{1F600}')).toBe('#128512;')
    expect(encodeText('a\u0001b\u007fc\u009fd')).toBe('abcd')
    expect(encodeText('\ud800')).toBe('#65533;')
    expect(encodeText('ﬂ°¶ß')).toBe('#64258;#176;#182;#223;')
  })

  test('never returns an empty label', () => {
    expect(encodeText('')).toBe('#32;')
    expect(encodeText('  \t ')).toBe('#32;')
    expect(encodeText('\u0001')).toBe('#32;')
  })

  test('encodeLines joins lines with line breaks and never returns nothing', () => {
    expect(encodeLines(['a', 'b'])).toBe('a<br/>b')
    expect(encodeLines([])).toBe('#32;')
  })
})

describe('renderFlow', () => {
  test('declares every node shape and wraps labels in quotes', () => {
    const text = renderFlow(
      flow({
        nodes: [node('a', 'box'), node('b', 'round'), node('c', 'hexagon'), node('d', 'circle'), node('e', 'stub')]
      })
    )
    expect(text.split('\n')).toStrictEqual([
      'flowchart TD',
      '  a["text a"]',
      '  b("text b")',
      '  c{{"text c"}}',
      '  d(("text d"))',
      '  e(["text e"])'
    ])
  })

  test('draws plain, dotted, thick, and labelled edges', () => {
    const edges = [
      { from: FIRST, to: SECOND, label: undefined, dotted: false, thick: false },
      { from: FIRST, to: SECOND, label: undefined, dotted: true, thick: false },
      { from: FIRST, to: SECOND, label: undefined, dotted: false, thick: true },
      { from: FIRST, to: SECOND, label: 'via --def', dotted: true, thick: false }
    ]
    expect(renderFlow(flow({ edges })).split('\n').slice(-EDGE_LINES)).toStrictEqual([
      '  n0 --> n1',
      '  n0 -.-> n1',
      '  n0 ==> n1',
      '  n0 -.->|"via #45;-def"| n1'
    ])
  })

  test('writes a sanitized title as front matter and skips a title that sanitizes to nothing', () => {
    const titled = renderFlow(flow({ title: 'A <b>"quoted"</b> \\ title\u0001' })).split('\n')
    expect(titled.slice(0, FRONT_MATTER_LINES)).toStrictEqual([
      '---',
      'title: "A b quoted /b title"',
      '---',
      'flowchart TD'
    ])
    expect(renderFlow(flow({ title: '<>&' }))).toMatch(/^flowchart TD/)
    expect(renderFlow(flow({ title: '\ud800ﬂ' }))).toMatch(/^flowchart TD/)
    expect(renderFlow(flow({ title: undefined }))).toMatch(/^flowchart TD/)
  })
})

describe('renderFlow groups and classes', () => {
  test('groups nodes into subgraphs once and ignores unknown or repeated members', () => {
    const text = renderFlow(
      flow({
        groups: [
          { title: 'First group', nodes: [FIRST, 'missing'] },
          { title: 'Repeated', nodes: [FIRST] },
          { title: 'Nothing', nodes: [] }
        ]
      })
    )
    expect(text).toContain('  subgraph g0 ["First group"]\n    n0["text n0"]\n  end')
    expect(text).not.toContain('Repeated')
    expect(text).not.toContain('Nothing')
    expect(text.match(/n0\["text n0"\]/g)).toHaveLength(1)
    expect(text).toContain('  n1("text n1")')
  })

  test('emits classDef lines only for classes that are used, then the class assignments', () => {
    const text = renderFlow(
      flow({
        nodes: [node(FIRST, 'hexagon', ['sorry', 'target']), node(SECOND, 'box', ['unknownClass'])],
        legend: [{ text: 'Unproven gap', cls: 'sorry' }]
      })
    )
    expect(text).toContain('  subgraph lg ["Legend"]\n    lg0["Unproven gap"]\n  end')
    expect(text).toMatch(/classDef target fill:/)
    expect(text).toMatch(/classDef sorry fill:/)
    expect(text).not.toMatch(/classDef closed/)
    expect(text).not.toMatch(/classDef unknownClass/)
    expect(text.split('\n').slice(-TAIL_LINES)).toStrictEqual([
      '  class n0 sorry',
      '  class n0 target',
      '  class n1 unknownClass',
      '  class lg0 sorry'
    ])
  })
})
