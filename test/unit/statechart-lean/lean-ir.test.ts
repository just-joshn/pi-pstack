import { describe, expect, test } from 'vitest'
import {
  branchStatusOf,
  byText,
  clipLine,
  dependsOnLabel,
  type Doubt,
  doubtKey,
  edgeKey,
  firstSentence,
  formatDoubt,
  formatPlace,
  humanCaseTag,
  hypSig,
  isNativeAxiom,
  isSyntheticNativeAx,
  isTypeBinder,
  list,
  type Mark,
  must,
  pathEdgeKeys,
  placeLeq,
  shortName,
  type Span,
  spanContainsPlace,
  spanSize,
  spanStrictlyInside,
  stripCasePrefix,
  summarizeDoc,
  trustStatusOf
} from '../../../src/skills/statechart/scripts/lean/ir.ts'

const ONE = 1
const WIDTH = { eight: 8, ten: 10, eleven: 11, twelve: 12, thirty: 30, forty: 40 }
const SPAN_LINE_WIDTH = 10_000
const outer: Span = { line: 1, column: 0, endLine: 3, endColumn: 10 }

describe('text helpers', () => {
  test('byText orders strings by code unit', () => {
    expect(['b', 'a', 'B', 'ab'].sort(byText)).toStrictEqual(['B', 'a', 'ab', 'b'])
    expect(byText('a', 'a')).toBe(0)
  })

  test('list joins names the way a sentence does', () => {
    expect(list(['a'])).toBe('a')
    expect(list(['a', 'b'])).toBe('a and b')
    expect(list(['a', 'b', 'c'], 'or')).toBe('a, b, or c')
  })

  test('shortName keeps the last dotted part', () => {
    expect(shortName('A.B.c')).toBe('c')
    expect(shortName('plain')).toBe('plain')
  })

  test('firstSentence stops at the first sentence end or keeps all the text', () => {
    expect(firstSentence('One thing.  Another thing.')).toBe('One thing.')
    expect(firstSentence('No end here')).toBe('No end here')
  })

  test('clipLine cuts on a word boundary, a space, or at the width', () => {
    expect(clipLine('short', WIDTH.ten)).toBe('short')
    expect(clipLine('aaaa bbbb cccc', WIDTH.ten)).toBe('aaaa bbbb…')
    expect(clipLine('aaaa bbbb, cccc', WIDTH.eleven)).toBe('aaaa bbbb…')
    expect(clipLine('xxxxxxxxxxxxxxxxxxxx', WIDTH.ten)).toBe('xxxxxxxxx…')
    expect(clipLine('xxxxxxxxxxxxxxxxxxxx', 1)).toBe('x…')
    expect(clipLine('  spaced   out  words  ', WIDTH.eight)).toBe('spaced…')
  })

  test('summarizeDoc prefers a short colon prefix when the sentence is too long', () => {
    const tail = ' word'.repeat(WIDTH.twelve)
    expect(summarizeDoc('Short doc.')).toBe('Short doc.')
    expect(summarizeDoc(`A long prefix here:${tail}`, WIDTH.forty)).toBe('A long prefix here')
    expect(summarizeDoc(`Tiny:${tail}`, WIDTH.thirty)).toMatch(/^Tiny: word word.*…$/)
    expect(summarizeDoc('`code` mentions are unquoted when they fit.')).toBe(
      'code mentions are unquoted when they fit.'
    )
  })

  test('stripCasePrefix removes the longest ancestor prefix and humanCaseTag spells out standard tags', () => {
    expect(stripCasePrefix({ rawTag: 'mp.inl', ancestorTags: ['mp', '', 'other'] })).toBe('inl')
    expect(stripCasePrefix({ rawTag: 'mp.inl.zero', ancestorTags: ['mp', 'mp.inl'] })).toBe('zero')
    expect(stripCasePrefix({ rawTag: 'mp', ancestorTags: ['mp'] })).toBe('mp')
    expect(humanCaseTag('mp.inl')).toBe('Forward / Left case')
    expect(humanCaseTag('custom')).toBe('custom')
  })
})

describe('keys and lookups', () => {
  test('must returns present values and names a missing key', () => {
    expect(must(new Map([['a', ONE]]), 'a')).toBe(ONE)
    expect(() => must(new Map<string, number>(), 'b')).toThrow(/Missing key b/)
  })

  test('edge keys follow a path pair by pair', () => {
    expect(pathEdgeKeys(['a', 'b', 'c'])).toStrictEqual([
      edgeKey({ from: 'a', to: 'b' }),
      edgeKey({ from: 'b', to: 'c' })
    ])
    expect(pathEdgeKeys(['a'])).toStrictEqual([])
  })

  test('hypotheses compare by type and value, and type binders are recognised', () => {
    expect(hypSig({ name: 'x', type: 'Nat', value: undefined })).toBe('Nat')
    expect(hypSig({ name: 'x', type: 'Nat', value: '0' })).toBe('Nat := 0')
    expect(isTypeBinder({ name: 'C', type: 'Type', value: undefined })).toBe(true)
    expect(isTypeBinder({ name: 'C', type: 'Type u', value: undefined })).toBe(true)
    expect(isTypeBinder({ name: 'C', type: 'Sort', value: undefined })).toBe(true)
    expect(isTypeBinder({ name: 'C', type: 'Sort v', value: undefined })).toBe(true)
    expect(isTypeBinder({ name: 'x', type: 'Nat', value: undefined })).toBe(false)
  })

  test('compiler and synthetic native axioms are native, ordinary ones are not', () => {
    expect(isNativeAxiom('Lean.ofReduceBool')).toBe(true)
    expect(isNativeAxiom('Thm._native.native_decide.ax_1')).toBe(true)
    expect(isSyntheticNativeAx('Thm._native.native_decide.ax_1')).toBe(true)
    expect(isSyntheticNativeAx('Lean.ofReduceBool')).toBe(false)
    expect(isNativeAxiom('propext')).toBe(false)
  })
})

describe('spans and places', () => {
  test('places and spans order by line, then column', () => {
    expect(formatPlace({ line: 2, column: 5 })).toBe('2:5')
    expect(formatPlace(undefined)).toBe('')
    expect(placeLeq({ line: 1, column: 5 }, { line: 2, column: 0 })).toBe(true)
    expect(placeLeq({ line: 2, column: 0 }, { line: 2, column: 0 })).toBe(true)
    expect(placeLeq({ line: 2, column: 1 }, { line: 2, column: 0 })).toBe(false)
    expect(spanContainsPlace(outer, { line: 2, column: 99 })).toBe(true)
    expect(spanContainsPlace(outer, { line: 4, column: 0 })).toBe(false)
  })

  test('a span is strictly inside another only when it differs on some edge', () => {
    expect(spanStrictlyInside(outer, { ...outer, column: 1 })).toBe(true)
    expect(spanStrictlyInside(outer, { ...outer, endLine: 2 })).toBe(true)
    expect(spanStrictlyInside(outer, { ...outer, endColumn: 9 })).toBe(true)
    expect(spanStrictlyInside(outer, outer)).toBe(false)
    expect(spanStrictlyInside(outer, { line: 0, column: 0, endLine: 3, endColumn: 10 })).toBe(false)
    expect(spanSize(outer)).toBe(2 * SPAN_LINE_WIDTH + 10)
  })
})

describe('statuses and doubts', () => {
  test('trust status follows the strongest doubt', () => {
    const doubt = (kind: Doubt['kind']): Doubt =>
      kind === 'sorry' || kind === 'error' ? { kind, in: 'a', at: undefined } : { kind, name: 'x' }
    expect(trustStatusOf({ own: [doubt('error'), doubt('sorry')], below: [] })).toBe('error')
    expect(trustStatusOf({ own: [doubt('sorry')], below: [] })).toBe('sorry')
    expect(trustStatusOf({ own: [doubt('native')], below: [] })).toBe('native')
    expect(trustStatusOf({ own: [doubt('axiom')], below: [] })).toBe('axiom')
    expect(trustStatusOf({ own: [], below: [doubt('sorry')] })).toBe('restsOn')
    expect(trustStatusOf({ own: [], below: [] })).toBe('clean')
  })

  test('branch status follows the strongest mark', () => {
    const status = (...marks: Mark[]) => branchStatusOf(new Set(marks))
    expect([status('error', 'open'), status('sorry'), status('open'), status('restsOn'), status()]).toStrictEqual([
      'error',
      'sorry',
      'open',
      'restsOn',
      'clean'
    ])
  })

  test('doubts have stable keys and readable descriptions', () => {
    const at = { line: 3, column: 4 }
    expect(doubtKey({ kind: 'sorry', in: 'm', at })).toBe('sorry\0m\x003:4')
    expect(doubtKey({ kind: 'error', in: 'm', at: undefined })).toBe('error\0m\0')
    expect(doubtKey({ kind: 'axiom', name: 'ax' })).toBe('axiom\0ax')
    expect(formatDoubt({ kind: 'sorry', in: 'm', at })).toBe('unproven gap (sorry) in m (3:4)')
    expect(formatDoubt({ kind: 'sorry', in: 'm', at: undefined })).toBe('unproven gap (sorry) in m')
    expect(formatDoubt({ kind: 'error', in: 'm', at })).toBe('failing step in m (3:4)')
    expect(formatDoubt({ kind: 'error', in: 'm', at: undefined })).toBe('failing step in m')
    expect(formatDoubt({ kind: 'native', name: 'n' })).toBe('unchecked native code (n)')
    expect(formatDoubt({ kind: 'axiom', name: 'ax' })).toBe('custom axiom ax')
  })

  test('dependsOnLabel lists the kinds a node rests on', () => {
    expect(dependsOnLabel(undefined)).toBe('Depends on unproven gap')
    expect(dependsOnLabel(new Set())).toBe('Depends on unproven gap')
    expect(dependsOnLabel(new Set(['native', 'axiom', 'error', 'sorry']))).toBe(
      'Depends on unproven gap / failing step / custom axiom / native_decide'
    )
  })
})
