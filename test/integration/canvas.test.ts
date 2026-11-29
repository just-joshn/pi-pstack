import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { expect, test } from 'vitest'

const innerHtmlProperty = 'innerHTML'

test('the review canvas renders diffs and reports malformed data without exposing it', async () => {
  const filename = new URL('../../src/skills/pr-review-canvas/renderer.js', import.meta.url)
  const renderer = await readFile(filename, 'utf8')
  const payload = { textContent: JSON.stringify({ file: ['@@ -1 +1 @@', '-old', '+<new>'] }) }
  const target = { [innerHtmlProperty]: '', textContent: '', getAttribute: () => 'file' }
  let ready: (() => void) | undefined
  const document = {
    getElementById: () => payload,
    querySelectorAll: () => [target],
    addEventListener(event: string, listener: () => void) {
      expect(event).toBe('DOMContentLoaded')
      ready = listener
    }
  }
  runInNewContext(renderer, { document, window: {} }, { filename: filename.href, timeout: 1_000 })
  if (ready === undefined) throw new Error('the renderer must register a DOMContentLoaded listener')
  ready()
  expect(target.innerHTML).toMatch(/diff-add[^>]*>.*&lt;new&gt;/)
  expect(target.innerHTML).not.toMatch(/<new>/)

  payload.textContent = '{dummy-secret'
  ready()
  expect(target.textContent).toBe('Could not read PR diff data.')
})
