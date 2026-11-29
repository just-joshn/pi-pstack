import { fixture } from './fixture.ts'
import assert from 'node:assert/strict'

import { expect, test } from 'vitest'

import { lookup, nodes } from '../../src/lib/catalog.ts'
import { type Host, host, readResult } from './host.ts'
import { nth } from './support.ts'

const menuScreenCount = 3

interface Screen {
  title: string
  choices: string[]
}
function recordMenuWithAnswers(h: Host, answers: string[]) {
  const screens: Screen[] = []
  h.ctx.ui.select = async (title, choices) => {
    screens.push({ title, choices })
    return answers[screens.length - 1]
  }
  return screens
}

test('a slash skill sends its workflow and the trimmed request as the next message', async () => {
  const h = host()
  await h.cmd('how', '  trace the pool  ')
  await h.cmd('how')
  const [asked, bare] = h.messages
  expect(asked ?? '').toMatch(/^Execute the Pi-native workflow how for the operator's request\./)
  expect(asked ?? '').toMatch(/\nOperator request:\ntrace the pool$/)
  expect(bare ?? '').toMatch(/\nOperator request:\n\(Use the current conversation context\.\)$/)
  expect(h.messages.length).toBe(2)
})

test('/pstack-create-skill starts the skill-authoring playbook with the request', async () => {
  const h = host()
  await h.cmd('pstack-create-skill', 'a release checklist')
  const prompt = nth(h.messages, 0)
  expect(prompt).toMatch(/^Execute the Pi-native workflow pb-authoring-a-skill /)
  expect(prompt).toMatch(/### Authoring or modifying a skill[\s\S]*\nOperator request:\na release checklist$/)
})

test('/pstack-map shows the node it is given, or the nodes that match a search', async () => {
  const h = host()
  h.ctx.ui.select = () => assert.fail('Only a view opens the browser')
  await h.cmd('pstack-map', ' how ')
  await h.cmd('pstack-map', 'runtime diagnosis')
  const node = fixture('{ id: string; label: string }', JSON.parse(nth(h.notifications, 0)))
  expect(node.id).toBe('how')
  expect(node.label).toBe('/how')
  const found = fixture('{ id: string }[]', JSON.parse(nth(h.notifications, 1)))
  expect(found.some((match) => match.id === 'pb-runtime-forensics')).toBeTruthy()
  expect(found).toStrictEqual(lookup('runtime diagnosis'))
  expect(h.notifications.length).toBe(2)
  expect(h.messages.length).toBe(0)
})

test('without a UI, /pstack-map prints the view instead of opening the browser', async () => {
  const h = host({ mode: 'print' })
  h.ctx.ui.select = () => assert.fail('There is no menu without a UI')
  await h.cmd('pstack-map')
  await h.cmd('pstack-map', 'setup')
  expect(h.messages.length).toBe(2)
  const views = h.messages.map((message) =>
    fixture('{ id: string; parent: string | null; children: string[] }', JSON.parse(message))
  )
  const root = nth(views, 0)
  const setup = nth(views, 1)
  expect(root.id).toBe('root')
  expect(root.parent).toBe(null)
  expect(root.children.includes('setup')).toBeTruthy()
  expect(setup.id).toBe('setup')
  expect(setup.parent).toBe('root')
})

test('the map browser opens a child view, returns to its parent and exits', async () => {
  const h = host()
  const screens = recordMenuWithAnswers(h, ['view:setup', 'view:root (back)', 'Exit'])
  await h.cmd('pstack-map')
  const root = nth(screens, 0)
  const setup = nth(screens, 1)
  const back = nth(screens, 2)
  expect(screens.length).toBe(menuScreenCount)
  expect(root.choices.includes('view:setup')).toBeTruthy()
  expect(!root.choices.some((choice) => choice.endsWith('(back)'))).toBeTruthy()
  expect(root.choices.at(-1)).toBe('Exit')
  expect(setup.choices[0]).toBe('view:root (back)')
  expect(setup.title).not.toBe(root.title)
  expect(back).toStrictEqual(root)
  expect(h.messages.length).toBe(0)
})

test('closing the map menu ends browsing at the view that was asked for', async () => {
  const h = host()
  const screens = recordMenuWithAnswers(h, [])
  await h.cmd('pstack-map', 'setup')
  expect(screens.length).toBe(1)
  expect(nth(screens, 0).choices[0]).toBe('view:root (back)')
})

test("a node's full details reach the transcript only when the operator asks", async () => {
  const h = host()
  const send = 'Send full details to transcript'
  const screens = recordMenuWithAnswers(h, ['node:poteto-mode', 'Back', 'node:poteto-mode', send, 'Exit'])
  await h.cmd('pstack-map')
  const details = nth(screens, 1)
  expect(details.title).toMatch(/^poteto-mode: /)
  expect(details.title).toMatch(/\nplaybooks: /)
  expect(details.choices).toStrictEqual(['Back', send])
  expect(nth(screens, 2)).toStrictEqual(nth(screens, 0))
  expect(h.messages.length).toBe(1)
  const sent = fixture('{ id: string }', JSON.parse(nth(h.messages, 0)))
  expect(sent.id).toBe('poteto-mode')
  const node = await h.call('pstack_catalog', { action: 'node', id: 'poteto-mode' })
  expect(sent).toStrictEqual(readResult(node))
})

test('the catalog tool searches everything by default but never guesses a node', async () => {
  const h = host()
  const everything = fixture('unknown[]', readResult(await h.call('pstack_catalog', { action: 'search' })))
  expect(everything.length).toBe(nodes.size)
  await expect(() => h.call('pstack_catalog', { action: 'node' })).rejects.toThrow(/Unknown node/)
})

test('catalog tools expose routes, views, search results and node instructions', async () => {
  const h = host()
  const read = async (action: string, id?: string) => readResult(await h.call('pstack_catalog', { action, id }))
  const listed = async (action: string, id?: string) => fixture('{ id: string }[]', await read(action, id))
  const one = async (action: string, id?: string) =>
    fixture('{ id: string; instructions?: string }', await read(action, id))
  expect((await listed('routes')).some((route) => route.id === 'bug-fix')).toBeTruthy()
  expect((await one('view')).id).toBe('root')
  expect((await listed('search', 'runtime diagnosis')).some((node) => node.id === 'pb-runtime-forensics')).toBeTruthy()
  expect((await one('node', 'pb-bug-fix')).instructions ?? '').toMatch(/^### Bug fix\n/)
})
