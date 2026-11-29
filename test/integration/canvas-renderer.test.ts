import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { beforeAll, expect, test } from 'vitest'

const rendererFile = new URL('../../src/skills/pr-review-canvas/renderer.js', import.meta.url)
const scriptTimeoutMs = 1_000
const moveBlockSize = 3
const longMoveSize = 45
const lowOverlapSize = 10
const unsupportedInput = 42
const hunkStartLine = 5

interface ClassListLike {
  toggle: (name: string) => void
  contains: (name: string) => boolean
}

interface TargetElement {
  ['innerHTML']: string
  textContent: string
  classList: ClassListLike
  getAttribute: (name: string) => string | null
}

interface HeaderElement {
  nextElementSibling: { classList: ClassListLike }
  querySelector: (selector: string) => { classList: ClassListLike }
}

interface RendererWindow {
  toggle?: (header: HeaderElement) => void
  renderDiff?: (target: TargetElement | string, input: unknown) => void
  ['toggleBP']?: (header: HeaderElement) => void
}

interface CanvasDocument {
  getElementById: (id: string) => TargetElement | null
  querySelector: (selector: string) => TargetElement | null
  querySelectorAll: (selector: string) => TargetElement[]
  addEventListener: (event: string, listener: () => void) => void
}

interface LoadOptions {
  payload?: string
  includePayload?: boolean
  byId?: Record<string, TargetElement>
  selectors?: Record<string, TargetElement>
  targets?: TargetElement[]
}

interface LoadedRenderer {
  window: RendererWindow
  targets: TargetElement[]
  fire: () => void
}

let rendererSource = ''

beforeAll(async () => {
  rendererSource = await readFile(rendererFile, 'utf8')
})

function createClassList(): ClassListLike {
  const names = new Set<string>()
  return {
    toggle(name: string) {
      if (names.has(name)) names.delete(name)
      else names.add(name)
    },
    contains: (name: string) => names.has(name)
  }
}

function createTarget(diffKey: string | null = null): TargetElement {
  return {
    ['innerHTML']: '',
    textContent: '',
    classList: createClassList(),
    getAttribute: (name: string) => (name === 'data-diff' ? diffKey : null)
  }
}

function loadRenderer(options: LoadOptions = {}): LoadedRenderer {
  const listeners: (() => void)[] = []
  const targets = options.targets ?? []
  const byId: Record<string, TargetElement> = { ...options.byId }
  const payload = options.includePayload === false ? null : { ...createTarget(), textContent: options.payload ?? '' }
  if (payload) byId['pr-diffs-json'] = payload
  const document: CanvasDocument = {
    getElementById: (id: string) => byId[id] ?? null,
    querySelector: (selector: string) => options.selectors?.[selector] ?? null,
    querySelectorAll: () => targets,
    addEventListener: (event: string, listener: () => void) => {
      if (event === 'DOMContentLoaded') listeners.push(listener)
    }
  }
  const window: RendererWindow = {}
  runInNewContext(rendererSource, { document, window }, { filename: rendererFile.href, timeout: scriptTimeoutMs })
  return {
    window,
    targets,
    fire: () => {
      for (const listener of listeners) listener()
    }
  }
}

function buildMoveLines(prefix: string, count: number): string[] {
  const lines: string[] = []
  for (let index = 0; index < count; index++) lines.push(`${prefix} ${index} line`)
  return lines
}

test('boot: renders escaped diff rows for every matching payload target', () => {
  const firstTarget = createTarget('first')
  const secondTarget = createTarget('second')
  const payload = JSON.stringify({
    first: [
      'diff --git a/first.ts b/first.ts',
      '--- a/first.ts',
      '+++ b/first.ts',
      '@@ -1,2 +1,2 @@',
      '-const old = 1',
      '+const value = "<b>&"',
      ' unchanged'
    ],
    second: ['@@ -1 +1 @@', '-removed', '+added']
  })
  const loaded = loadRenderer({ payload, targets: [firstTarget, secondTarget] })
  loaded.fire()
  expect(firstTarget.innerHTML).toContain('class="diff-hunk"')
  expect(firstTarget.innerHTML).toContain('diff-del')
  expect(firstTarget.innerHTML).toContain('&lt;b&gt;&amp;')
  expect(firstTarget.innerHTML).not.toContain('<b>')
  expect(secondTarget.innerHTML).toContain('diff-add')
  expect(secondTarget.innerHTML).not.toContain('first')
})

test('boot: reports malformed payloads without exposing the payload text', () => {
  const targets = [createTarget('first'), createTarget('second')]
  const loaded = loadRenderer({ payload: '{dummy-secret', targets })
  loaded.fire()
  expect(targets[0]?.textContent).toBe('Could not read PR diff data.')
  expect(targets[1]?.textContent).toBe('Could not read PR diff data.')
  expect(targets[0]?.innerHTML).toBe('')
})

test('boot: does nothing when the payload element or payload value is missing', () => {
  const withoutPayload = loadRenderer({ includePayload: false, targets: [createTarget('first')] })
  withoutPayload.fire()
  expect(withoutPayload.targets[0]?.innerHTML).toBe('')

  const emptyPayload = loadRenderer({ targets: [createTarget('first')] })
  emptyPayload.fire()
  expect(emptyPayload.targets[0]?.innerHTML).toBe('')

  const nullPayload = loadRenderer({ payload: 'null', targets: [createTarget('first')] })
  nullPayload.fire()
  expect(nullPayload.targets[0]?.innerHTML).toBe('')
})

test('boot: skips unknown keys, inherited keys and elements without a diff key', () => {
  const missingKey = createTarget('missing')
  const inheritedKey = createTarget('toString')
  const noKey = createTarget(null)
  const loaded = loadRenderer({
    payload: JSON.stringify({ present: ['@@ -1 +1 @@', '-a', '+b'] }),
    targets: [missingKey, inheritedKey, noKey]
  })
  loaded.fire()
  expect(missingKey.innerHTML).toBe('')
  expect(inheritedKey.innerHTML).toBe('')
  expect(noKey.innerHTML).toBe('')
})

test('renderDiff: filters import lines and keeps the surrounding hunks', () => {
  const target = createTarget()
  const loaded = loadRenderer()
  const renderDiff = loaded.window.renderDiff
  expect(renderDiff).toBeTypeOf('function')
  if (!renderDiff) return
  renderDiff(target, [
    '@@ -1,4 +1,4 @@',
    ' import greeting from "pkg"',
    '-import {one} from "pkg"',
    '+} from "pkg"',
    '-importance = 1',
    '+fromField = 2',
    ' importance stays',
    '-const kept = 1',
    '+const kept = 2'
  ])
  expect(target.innerHTML).toContain('diff-add')
  expect(target.innerHTML).toContain('const kept = 2')
  expect(target.innerHTML).toContain('importance = 1')
  expect(target.innerHTML).not.toContain('import {one}')
  expect(target.innerHTML).not.toContain('greeting')
  expect(target.innerHTML).not.toContain('} from "pkg"')
})

test('renderDiff: collapses whitespace-only replacements into context rows', () => {
  const target = createTarget()
  const loaded = loadRenderer()
  const renderDiff = loaded.window.renderDiff
  if (!renderDiff) throw new Error('renderDiff missing')
  renderDiff(target, ['@@ -1,3 +1,3 @@', '-  const aligned = 1', '+    const aligned = 1', ' after'])
  expect(target.innerHTML).toContain('diff-ctx')
  expect(target.innerHTML).toContain('const aligned = 1')
  expect(target.innerHTML).not.toContain('class="diff-del"')
  expect(target.innerHTML).not.toContain('class="diff-add"')
})

test('renderDiff: marks an exact moved block that is separated by context', () => {
  const target = createTarget()
  const loaded = loadRenderer()
  const renderDiff = loaded.window.renderDiff
  if (!renderDiff) throw new Error('renderDiff missing')
  renderDiff(target, [
    '@@ -1,7 +1,7 @@',
    '-alpha one',
    '-alpha two',
    '-alpha three',
    ' separator',
    '+alpha one',
    '+alpha two',
    '+alpha three'
  ])
  expect(target.innerHTML).toContain('diff-moved-del')
  expect(target.innerHTML).toContain('diff-moved-add')
  expect(target.innerHTML).not.toContain('class="diff-del"')
  expect(target.innerHTML).not.toContain('class="diff-add"')
})

test('renderDiff: marks edited moved blocks when one aligned line differs', () => {
  const target = createTarget()
  const loaded = loadRenderer()
  const renderDiff = loaded.window.renderDiff
  if (!renderDiff) throw new Error('renderDiff missing')
  renderDiff(target, [
    '@@ -1,9 +1,9 @@',
    '-alpha one',
    '-alpha two',
    '-alpha three',
    '-alpha four',
    ' gap',
    '+alpha one',
    '+alpha two',
    '+alpha three',
    '+alpha changed'
  ])
  expect(target.innerHTML).toContain('diff-moved-del')
  expect(target.innerHTML).toContain('diff-moved-del-edited')
  expect(target.innerHTML).toContain('diff-moved-add-edited')
  expect(target.innerHTML).toContain('alpha changed')
})

test('renderDiff: leaves short runs and low-overlap runs as ordinary changes', () => {
  const shortTarget = createTarget()
  const lowOverlapTarget = createTarget()
  const loaded = loadRenderer()
  const renderDiff = loaded.window.renderDiff
  if (!renderDiff) throw new Error('renderDiff missing')
  renderDiff(shortTarget, ['@@ -1,5 +1,5 @@', '-one', '-two', ' gap', '+one', '+two'])
  expect(shortTarget.innerHTML).not.toContain('diff-moved')
  const delLines: string[] = []
  const addLines: string[] = []
  for (let index = 0; index < lowOverlapSize; index++) {
    delLines.push(`-shared ${index} content ${index}`)
    addLines.push(index < moveBlockSize ? `+shared ${index} content ${index}` : `+different ${index}`)
  }
  renderDiff(lowOverlapTarget, ['@@ -1,10 +1,10 @@', ...delLines, ' gap', ...addLines])
  expect(lowOverlapTarget.innerHTML).not.toContain('diff-moved')
})

test('renderDiff: caps moved-group scanning at the configured span', () => {
  const target = createTarget()
  const loaded = loadRenderer()
  const renderDiff = loaded.window.renderDiff
  if (!renderDiff) throw new Error('renderDiff missing')
  renderDiff(target, [
    '@@ -1,90 +1,90 @@',
    ...buildMoveLines('-item', longMoveSize),
    ' gap',
    ...buildMoveLines('+item', longMoveSize)
  ])
  expect(target.innerHTML.match(/diff-moved-del/g)).toHaveLength(longMoveSize)
  expect(target.innerHTML.match(/diff-moved-add/g)).toHaveLength(longMoveSize)
})

test('renderDiff: resolves string targets by id and by selector and ignores missing ones', () => {
  const idTarget = createTarget()
  const selectorTarget = createTarget()
  const loaded = loadRenderer({ byId: { 'by-id': idTarget }, selectors: { '.by-selector': selectorTarget } })
  const renderDiff = loaded.window.renderDiff
  if (!renderDiff) throw new Error('renderDiff missing')
  renderDiff('by-id', ['@@ -1 +1 @@', '-removed', '+added'])
  expect(idTarget.innerHTML).toContain('diff-add')
  renderDiff('.by-selector', ['@@ -1 +1 @@', '-removed', '+added'])
  expect(selectorTarget.innerHTML).toContain('diff-del')
  const untouched = selectorTarget.innerHTML
  renderDiff('#nowhere', ['@@ -1 +1 @@', '-removed', '+added'])
  expect(selectorTarget.innerHTML).toBe(untouched)
})

test('renderDiff: renders the empty state for empty or unsupported input', () => {
  const target = createTarget()
  const loaded = loadRenderer()
  const renderDiff = loaded.window.renderDiff
  if (!renderDiff) throw new Error('renderDiff missing')
  renderDiff(target, '')
  expect(target.innerHTML).toContain('No diff data')
  renderDiff(target, [])
  expect(target.innerHTML).toContain('No diff data')
  renderDiff(target, null)
  expect(target.innerHTML).toContain('No diff data')
  renderDiff(target, unsupportedInput)
  expect(target.innerHTML).toContain('No diff data')
})

test('renderDiff: parses malformed hunks, bare context and one-sided changes', () => {
  const target = createTarget()
  const loaded = loadRenderer()
  const renderDiff = loaded.window.renderDiff
  if (!renderDiff) throw new Error('renderDiff missing')
  renderDiff(target, [
    '@@ bogus hunk',
    'plain context',
    `@@ -${hunkStartLine} +${hunkStartLine} @@`,
    ' positioned context'
  ])
  expect(target.innerHTML).toContain('diff-hunk')
  expect(target.innerHTML).toContain('plain context')
  expect(target.innerHTML).toContain('positioned context')
  expect(target.innerHTML).toContain(`diff-ln">${hunkStartLine}<`)

  const oneSided = createTarget()
  renderDiff(oneSided, ['@@ -3 +3 @@', '+only addition'])
  expect(oneSided.innerHTML).toContain('diff-add')
  renderDiff(oneSided, ['@@ -3 +3 @@', '-only deletion'])
  expect(oneSided.innerHTML).toContain('diff-del')
})

test('toggle: toggles the body and chevron and keeps the toggleBP alias', () => {
  const body = createTarget()
  const chevron = createTarget()
  const header: HeaderElement = {
    nextElementSibling: body,
    querySelector: (selector: string) => (selector === '.chev' ? chevron : body)
  }
  const loaded = loadRenderer()
  const toggle = loaded.window.toggle
  expect(toggle).toBeTypeOf('function')
  expect(loaded.window.toggleBP).toBe(toggle)
  if (!toggle) return
  toggle(header)
  expect(body.classList.contains('open')).toBe(true)
  expect(chevron.classList.contains('open')).toBe(true)
  toggle(header)
  expect(body.classList.contains('open')).toBe(false)
  expect(chevron.classList.contains('open')).toBe(false)
})
