import { inspect } from 'node:util'

import type { Value } from '../../../src/skills/statechart/scripts/ir.ts'
import { readConfig } from '../../../src/skills/statechart/scripts/frontends/config.ts'
import { parseDot, parseState } from '../../../src/skills/statechart/scripts/frontends/dot.ts'
import { readMarks } from '../../../src/skills/statechart/scripts/frontends/marks.ts'
import { readMessages } from '../../../src/skills/statechart/scripts/frontends/messages.ts'
import { readCounterexample, readTrace } from '../../../src/skills/statechart/scripts/frontends/trace.ts'
import { parseValue } from '../../../src/skills/statechart/scripts/frontends/value.ts'
import { readVerdict } from '../../../src/skills/statechart/scripts/frontends/verdict.ts'
import { checkView } from '../../../src/skills/statechart/scripts/frontends/view.ts'
import { describe, expect, test } from 'vitest'

const negativeSample = -42
const rangeEnd = 3
const markMembers = [2, rangeEnd]
const smallRange: Value = { kind: 'interval', lo: 1, hi: rangeEnd }
const smallRangeMembers = [1, 2, rangeEnd]
const staleMark = '<<"old", <<9>>, {"F"}>>'

describe('parseValue', () => {
  test('reads scalars, strings with escapes, and model values', () => {
    expect(parseValue('TRUE')).toBe(true)
    expect(parseValue('FALSE')).toBe(false)
    expect(parseValue(String(negativeSample))).toBe(negativeSample)
    expect(parseValue(String.raw`"a\"b\\c\nd"`)).toBe('a"b\\c\nd')
    expect(parseValue('idle')).toStrictEqual({ kind: 'model', name: 'idle' })
  })

  test('reads sets, intervals, tuples, records, and function pairs', () => {
    expect(parseValue('{1, 2}')).toStrictEqual({ kind: 'set', members: [1, 2] })
    expect(parseValue('{}')).toStrictEqual({ kind: 'set', members: [] })
    expect(parseValue('1..3')).toStrictEqual({ kind: 'interval', lo: 1, hi: 3 })
    expect(parseValue('<<1, "x">>')).toStrictEqual({
      kind: 'function',
      printedAs: 'tuple',
      keys: [1, 2],
      values: [1, 'x']
    })
    expect(parseValue('[a |-> 1, b |-> TRUE]')).toStrictEqual({
      kind: 'function',
      printedAs: 'record',
      keys: ['a', 'b'],
      values: [1, true]
    })
    expect(parseValue('(1 :> "x" @@ 2 :> "y")')).toStrictEqual({
      kind: 'function',
      printedAs: 'pairs',
      keys: [1, 2],
      values: ['x', 'y']
    })
  })

  test('rejects malformed values and names where it stopped', () => {
    expect(() => parseValue('{1, 2')).toThrow(/cannot read TLA\+ value/)
    expect(() => parseValue('1 2 3')).toThrow(/cannot read TLA\+ value at "2 3"/)
    expect(() => parseValue('"open')).toThrow(/cannot read TLA\+ value at ""open"/)
    expect(() => parseValue('[1 |-> 2]')).toThrow(/cannot read TLA\+ value/)
    expect(() => parseValue(String.raw`"\q"`)).toThrow(/cannot read TLA\+ value/)
    expect(() => parseValue('')).toThrow(/cannot read TLA\+ value/)
  })
})

describe('readConfig', () => {
  test('reads sections, lists, and the deadlock flag', () => {
    const config = readConfig({
      file: 'M.cfg',
      text: [
        '\\* a comment',
        'CONSTANTS N = 3 Procs = {p1, p2}',
        '(* nested (* block *) comment *)',
        'INIT Init',
        'NEXT Next',
        'INVARIANTS TypeOK Safe',
        'PROPERTY Live',
        'CHECK_DEADLOCK FALSE'
      ].join('\n')
    })
    expect(config.init).toBe('Init')
    expect(config.next).toBe('Next')
    expect(config.invariants).toStrictEqual(['TypeOK', 'Safe'])
    expect(config.properties).toStrictEqual(['Live'])
    expect(config.checkDeadlock).toBe(false)
    expect(config.sections[0]).toStrictEqual({
      key: 'CONSTANT',
      line: 2,
      tokens: ['N', '=', '3', 'Procs', '=', '{', 'p1', ',', 'p2', '}']
    })
  })

  test('names the file and line of each refusal', () => {
    const refuses = (text: string, message: RegExp) =>
      expect(() => readConfig({ file: 'M.cfg', text })).toThrow(message)
    refuses('INIT Init\nINIT Other', /M\.cfg at line 2\. The keyword INIT appeared twice/)
    refuses('Init', /line 1\. It was expecting a keyword/)
    refuses('INIT', /The keyword INIT was not followed by an identifier/)
    refuses('CHECK_DEADLOCK maybe', /expecting TRUE or FALSE/)
    refuses('INIT Init\n(* open', /line 2\. A comment starts here and does not end/)
    refuses('CONSTANT S = "a\nb"', /does not end on its line/)
    refuses('\uFEFFINIT Init', /byte order mark/)
    refuses('INIT Init # x', /cannot read the character "#"/)
    refuses('INVARIANT WF_x', /TLC reads WF_ at the start of a word/)
    refuses('CONSTANT N = 2147483648', /number above 2147483647/)
  })
})

describe('parseDot', () => {
  const dot = [
    'digraph DiskGraph {',
    String.raw`1 [label="/\\ n = 0\n/\\ s = {\"a\"}",style = filled]`,
    String.raw`2 [label="/\\ n = 1\n/\\ s = {}"]`,
    '1 -> 2 [label="Inc",color="black",fontcolor="black"];',
    '2 -> 2 [label="Stay",color="black",fontcolor="black"];',
    '}'
  ].join('\n')

  test('reads states, start marks, and labeled steps', () => {
    const graph = parseDot(dot)
    expect([...graph.states.keys()]).toStrictEqual(['1', '2'])
    expect(graph.states.get('1')).toStrictEqual({
      vars: { n: 0, s: { kind: 'set', members: ['a'] } },
      start: true,
      breaks: []
    })
    expect(graph.states.get('2')?.start).toBe(false)
    expect(graph.steps).toStrictEqual([
      { from: '1', to: '2', action: 'Inc' },
      { from: '2', to: '2', action: 'Stay' }
    ])
  })

  test('accepts CRLF input and an iterable of lines', () => {
    expect(parseDot(dot.replaceAll('\n', '\r\n'))).toStrictEqual(parseDot(dot))
    expect(parseDot(dot.split('\n'))).toStrictEqual(parseDot(dot))
  })

  test('rejects a step to a state it does not list', () => {
    expect(() => parseDot(`${dot}\n2 -> 9 [label="Jump"];`)).toThrow(
      /step Jump to or from a state that it does not list/
    )
  })

  test('rejects a state line it cannot read', () => {
    expect(() => parseState('/\\ = 1')).toThrow(/cannot read the TLC state line "= 1"/)
  })
})

describe('readMessages', () => {
  test('nests TLC messages and passes loose lines through', () => {
    const out = [
      'plain line',
      '@!@!@STARTMSG 2110:1 @!@!@',
      'Invariant Safe is violated.',
      '@!@!@STARTMSG 2217:4 @!@!@',
      '1: <Initial predicate>',
      '@!@!@ENDMSG 2217 @!@!@',
      '@!@!@ENDMSG 2110 @!@!@'
    ].join('\n')
    expect([...readMessages(out)]).toStrictEqual([
      'plain line',
      {
        code: 2110,
        level: 1,
        body: ['Invariant Safe is violated.', { code: 2217, level: 4, body: ['1: <Initial predicate>'] }]
      }
    ])
  })

  test('yields a message that TLC cut off mid-output', () => {
    const out = '@!@!@STARTMSG 1000:1 @!@!@\nTLC threw an unexpected exception.\n'
    expect([...readMessages(out)]).toStrictEqual([
      { code: 1000, level: 1, body: ['TLC threw an unexpected exception.'] }
    ])
  })
})

const traceHead = [
  '@!@!@STARTMSG 2107:1 @!@!@',
  'Invariant Safe is violated by the initial state:',
  '/\\ x = 0',
  '@!@!@ENDMSG 2107 @!@!@',
  '@!@!@STARTMSG 2217:4 @!@!@',
  '2: <Increment line 5>',
  '/\\ x = 1',
  '@!@!@ENDMSG 2217 @!@!@'
]
const initial = { action: '', vars: { x: 0 } }
const next = { action: 'Increment', vars: { x: 1 } }

describe('TLC traces', () => {
  test('a safety trace keeps later states while a temporal trace closes on a back edge', () => {
    const output = [
      ...traceHead,
      '@!@!@STARTMSG 2122:4 @!@!@',
      '1: Back to state: <Reset>',
      '@!@!@ENDMSG 2122 @!@!@',
      '@!@!@STARTMSG 2217:4 @!@!@',
      '3: <Later line 7>',
      '/\\ x = 2',
      '@!@!@ENDMSG 2217 @!@!@'
    ].join('\n')
    expect(readCounterexample(readMessages(output))).toStrictEqual([initial, next, { action: 'Later', vars: { x: 2 } }])
    expect(readTrace(readMessages(output))).toStrictEqual({
      seq: [initial, next, { action: 'Reset', vars: { x: 0 } }],
      loop: 0
    })
  })

  test('a stuttering trace loops at the final state, while finite output has no loop', () => {
    const finite = traceHead.join('\n')
    const stuttering = [...traceHead, '@!@!@STARTMSG 2218:4 @!@!@', '3: Stuttering', '@!@!@ENDMSG 2218 @!@!@']
    expect(readTrace(readMessages(finite))).toStrictEqual({ seq: [initial, next], loop: undefined })
    expect(readTrace(readMessages(stuttering))).toStrictEqual({ seq: [initial, next], loop: 1 })
  })
})

describe('TLC verdicts and marks', () => {
  test('the first rule failure remains the verdict after later state counts', () => {
    const output = [
      '@!@!@STARTMSG 2191:0 @!@!@',
      '3 states generated, with 2 of them distinct.',
      '@!@!@ENDMSG 2191 @!@!@',
      ...traceHead,
      '@!@!@STARTMSG 2116:1 @!@!@',
      'Temporal properties were violated.',
      '@!@!@ENDMSG 2116 @!@!@',
      '@!@!@STARTMSG 2199:0 @!@!@',
      '9 states generated, 7 distinct states found.',
      '@!@!@ENDMSG 2199 @!@!@'
    ]
    expect(readVerdict(readMessages(output))).toStrictEqual({
      broke: { kind: 'invariant', name: 'Safe' },
      distinct: 7,
      initial: 3
    })
  })

  test('matches the active marker across lines and rejects incomplete or malformed marks', () => {
    const output = [staleMark, '<<"active", <<1,', '  {2, 3}>>, {"Safe"}>>']
    expect([...readMarks(readMessages(output), 'active')]).toStrictEqual([
      { values: [1, { kind: 'set', members: markMembers }], broken: ['Safe'] }
    ])
    expect(() => [...readMarks(['<<"active", <<1,'], 'active')]).toThrow(/output ends inside a marked state/)
    expect(() => [...readMarks(['<<"active", <<1>>, {2}>>'], 'active')]).toThrow(/mark that the command cannot read/)
  })
})

describe('checkView', () => {
  test("projects TLA+ values to JSON for the view's functions", () => {
    const view = checkView(
      {
        state: (vars: { s: unknown }) => vars.s,
        group: () => 'g',
        colors: { g: 'teal' },
        title: 'T'
      },
      inspect
    )
    expect(view.state?.({ s: smallRange })).toStrictEqual(smallRangeMembers)
    expect(view.group?.({})).toBe('g')
    expect(view.title).toBe('T')
  })

  test('rejects exports, types, and colors it cannot use', () => {
    expect(() => checkView({ extra: 1 }, inspect)).toThrow(/exports extra, which the command/)
    expect(() => checkView({ state: 'x' }, inspect)).toThrow(/state must be a function/)
    expect(() => checkView({ group: () => 'g' }, inspect)).toThrow(/group\(\) but no colors/)
    expect(() => checkView({ colors: { g: 'red' } }, inspect)).toThrow(/"g" the color "red"/)
    const view = checkView({ group: () => 'h', colors: { g: 'blue' } }, inspect)
    expect(() => view.group?.({})).toThrow(/returned "h", which colors does not name/)
  })
})
