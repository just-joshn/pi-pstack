import { inspect } from 'node:util'
import { describe, expect, test } from 'vitest'
import { checkLeanView } from '../../../src/skills/statechart/scripts/lean/frontends/view.ts'
import type { BranchViewInfo, CaseLabelInfo, LemmaViewInfo } from '../../../src/skills/statechart/scripts/lean/ir.ts'
import { compileFixture, outputText } from './lean-fixtures.ts'

const check = (view: { readonly [name: string]: unknown }) => checkLeanView(view, inspect)

const lemmaInfo: LemmaViewInfo = {
  name: 'Pkg.main',
  userName: 'Pkg.main',
  shortName: 'main',
  kind: 'theorem',
  module: 'Pkg',
  line: undefined,
  doc: undefined,
  statement: 'True',
  isTarget: true,
  status: 'clean',
  axioms: [],
  library: []
}

const branchInfo: BranchViewInfo = {
  id: 'root',
  goal: 'True',
  newHyps: [],
  tactics: [],
  lemmas: [],
  status: 'clean',
  caseTag: undefined,
  rawCaseTag: undefined,
  depth: 0,
  isRoot: true,
  isLeaf: true,
  times: 1
}

const caseInfo: CaseLabelInfo = {
  id: 'root.0',
  rawTag: 'zero',
  parentTag: undefined,
  goal: 'True',
  status: 'clean',
  isLeaf: true
}

describe('checkLeanView exports', () => {
  test.each([
    ['an unknown export', { bogus: 1 }, /exports bogus, which the command does not read/],
    ['a numeric title', { title: 42 }, /title must be a string or a plain object/],
    ['a blank title', { title: '  ' }, /title must be a non-empty string/],
    ['a title with unknown keys', { title: { extra: 'x' } }, /title has unknown keys extra/],
    ['a bad lemmas title', { title: { lemmas: '' } }, /title\.lemmas must be a non-empty string/],
    ['a bad proof title', { title: { proof: 'undefined' } }, /title\.proof must be a non-empty string/],
    ['a lemma that is not a function', { lemma: 'nope' }, /lemma must be a function/],
    [
      'two hooks that are not functions',
      { group: 1, branch: 2 },
      /group must be a function and branch must be a function/
    ]
  ])('rejects %s', (_name, view, message) => {
    expect(() => check(view)).toThrow(message)
  })

  test('accepts an empty view and every export', () => {
    expect(check({}).lemma).toBeUndefined()
    const full = check({ title: 'One title', lemma: () => undefined, group: () => undefined })
    expect(full.title).toStrictEqual({ lemmas: 'One title', proof: 'One title' })
    expect(check({ title: { proof: 'Only proof' } }).title).toStrictEqual({ lemmas: undefined, proof: 'Only proof' })
  })
})

describe('checkLeanView answers', () => {
  test.each([
    ['nothing', undefined, undefined],
    ['null to hide', null, { hide: true }],
    ['a label', 'Plain name', { hide: false, label: 'Plain name', group: undefined }],
    ['an object with a group', { label: 'Named', group: 'Core' }, { hide: false, label: 'Named', group: 'Core' }],
    ['an explicit hide', { hide: true }, { hide: true }]
  ])('lemma() may return %s', (_name, returned, expected) => {
    expect(check({ lemma: () => returned }).lemma?.(lemmaInfo)).toStrictEqual(expected)
  })

  test.each([
    ['a blank string', '', /returned "" for Pkg\.main/],
    ['an array', [], /returned \[\] for Pkg\.main/],
    ['unknown keys', { label: 'x', extra: 1 }, /unknown keys extra/],
    ['a non-boolean hide', { hide: 'yes' }, /non-boolean hide "yes"/],
    ['a missing label', { group: 'g' }, /invalid label undefined/],
    ['a blank group', { label: 'x', group: '' }, /invalid group ""/]
  ])('lemma() returning %s is rejected', (_name, returned, message) => {
    expect(() => check({ lemma: () => returned }).lemma?.(lemmaInfo)).toThrow(message)
  })

  test('group() passes strings, null, and undefined and rejects anything else', () => {
    expect(check({ group: () => 'Core' }).group?.(lemmaInfo)).toBe('Core')
    expect(check({ group: () => null }).group?.(lemmaInfo)).toBeNull()
    expect(check({ group: () => undefined }).group?.(lemmaInfo)).toBeUndefined()
    expect(() => check({ group: () => [] }).group?.(lemmaInfo)).toThrow(/group\(\) returned \[\]/)
  })

  test.each([
    ['nothing', undefined, undefined],
    ['a string', 'Claim', { label: 'Claim', detail: undefined }],
    ['an object', { label: 'Claim', detail: 'More' }, { label: 'Claim', detail: 'More' }]
  ])('branch() may return %s', (_name, returned, expected) => {
    expect(check({ branch: () => returned }).branch?.(branchInfo)).toStrictEqual(expected)
  })

  test.each([
    ['a blank string', ' ', /branch\(\) returned " " for root/],
    ['an array', [], /branch\(\) returned \[\] for root/],
    ['unknown keys', { label: 'x', other: 1 }, /unknown keys other/],
    ['a missing label', { detail: 'd' }, /invalid label undefined/],
    ['a blank detail', { label: 'x', detail: '' }, /invalid detail ""/]
  ])('branch() returning %s is rejected', (_name, returned, message) => {
    expect(() => check({ branch: () => returned }).branch?.(branchInfo)).toThrow(message)
  })

  test('caseLabel() passes strings and undefined and rejects anything else', () => {
    expect(check({ caseLabel: (tag: string) => `Case ${tag}` }).caseLabel?.('zero', caseInfo)).toBe('Case zero')
    expect(check({ caseLabel: () => undefined }).caseLabel?.('zero', caseInfo)).toBeUndefined()
    expect(() => check({ caseLabel: () => '' }).caseLabel?.('zero', caseInfo)).toThrow(
      /caseLabel\(\) returned "" for zero/
    )
  })
})

const hideNamed = (...names: string[]) =>
  check({ lemma: (info: LemmaViewInfo) => (names.includes(info.shortName) ? null : undefined) })

describe('lean views in compiled charts', () => {
  test('titles, labels, groups, and hidden lemmas reach lemmas.mmd', () => {
    const view = check({
      title: { lemmas: 'Doubling is always even', proof: 'Proof by induction' },
      lemma: (info: LemmaViewInfo) =>
        info.shortName === 'double_zero' ? null : { label: `Plain ${info.shortName}`, group: 'Core facts' }
    })
    const { files, exit } = compileFixture('Clean', { view })
    const lemmas = outputText(files, 'lemmas.mmd')
    expect(exit).toBe(0)
    expect(lemmas).toMatch(/title: "Doubling is always even"/)
    expect(lemmas).toMatch(/Core facts/)
    expect(lemmas).toMatch(/Plain main/)
    expect(lemmas).not.toMatch(/double_zero/)
    expect(lemmas).toMatch(/View hides 1 supporting lemma/)
    expect(outputText(files, 'report.md')).toMatch(/view hides 1 supporting lemma/)
    expect(outputText(files, 'proof.mmd')).toMatch(/title: "Proof by induction"/)
  })

  test('group() hook assigns subgraphs and null leaves a lemma ungrouped', () => {
    const view = check({ group: (info: LemmaViewInfo) => (info.shortName === 'main' ? null : 'Helpers') })
    const lemmas = outputText(compileFixture('Clean', { view }).files, 'lemmas.mmd')
    expect(lemmas).toMatch(/subgraph g0 \["Helpers"\]/)
  })

  test('branch() and caseLabel() hooks relabel proof boxes and arrows', () => {
    const view = check({
      branch: (info: BranchViewInfo) =>
        info.isRoot
          ? 'Every double is even'
          : { label: `Branch ${info.caseTag ?? info.id}`, detail: `${info.times} case` },
      caseLabel: (tag: string) => (tag === 'zero' ? 'Start at zero' : undefined)
    })
    const proof = outputText(compileFixture('Clean', { view }).files, 'proof.mmd')
    expect(proof).toMatch(/Every double is even/)
    expect(proof).toMatch(/Start at zero/)
    expect(proof).toMatch(/Branch /)
    expect(proof).toMatch(/1 case/)
  })

  test('view callbacks see copies, so mutating them cannot change the chart', () => {
    const view = check({
      branch: (info: BranchViewInfo) => {
        info.newHyps.splice(0)
        info.tactics.push('injected tactic')
        return undefined
      }
    })
    const { files } = compileFixture('Clean', { view })
    expect(outputText(files, 'proof.mmd')).not.toMatch(/injected tactic/)
    expect(outputText(files, 'report.md')).not.toMatch(/injected tactic/)
  })
})

describe('lean views and trust', () => {
  test.each([
    ['WithSorry', 'main', /which is the target theorem/],
    ['WithSorry', 'bad_helper', /which has an unproven gap \(sorry\)/],
    ['CustomAxiom', 'oracle', /which is or uses a custom axiom/],
    ['CustomAxiom', 'helper', /which depends on an unproven gap or axiom/]
  ])('%s: a view cannot hide %s', (fixture, name, message) => {
    expect(() => compileFixture(fixture, { view: hideNamed(name) })).toThrow(message)
  })

  test('a view cannot mask a sorry or turn its branch green', () => {
    const view = check({ lemma: () => 'Totally verified claim', branch: () => ({ label: 'Looks fine' }) })
    const { files, exit } = compileFixture('WithSorry', { view })
    const proof = outputText(files, 'proof.mmd')
    expect(exit).toBe(1)
    expect(outputText(files, 'lemmas.mmd')).toMatch(/Unproven gap \(sorry\)/)
    expect(proof).toMatch(/Unproven gap \(sorry\)/)
    expect(proof).toMatch(/^ {2}class b\d+ sorry$/m)
    expect(proof).not.toMatch(/class b\d+ closed/)
  })
})
