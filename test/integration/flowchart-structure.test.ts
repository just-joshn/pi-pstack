import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { expect, test } from 'vitest'

import { packageRoot, srcDir } from '../../src/lib/resources.ts'
import { host } from './host.ts'
import { exists } from './support.ts'

// Finder writes .DS_Store into folders a user opens; it is gitignored and never part of the package layout.
const sourceEntries = async (dir: string) =>
  (await readdir(dir, { withFileTypes: true })).filter((entry) => entry.name !== '.DS_Store')

async function markdownFiles() {
  const found = ['README.md', 'CHANGELOG.md']
  for (const dir of ['skills', 'agents', 'automations', 'docs', 'upstream', 'licenses']) {
    for (const file of await readdir(join(packageRoot, dir), { recursive: true })) {
      if (file.endsWith('.md') && !file.includes('node_modules')) found.push(join(dir, file))
    }
  }
  return found
}

async function brokenMarkdownPaths() {
  const broken: string[] = []
  for (const file of await markdownFiles()) {
    const text = (await readFile(join(packageRoot, file), 'utf8')).replace(/```[\s\S]*?```/g, '')
    for (const [, target = ''] of text.matchAll(/\]\(([^)\s#]+)[^)]*\)/g)) {
      const path = join(packageRoot, dirname(file), decodeURIComponent(target))
      if (!/^[a-z]+:/.test(target) && !(await exists(path))) broken.push(`${file} -> ${target}`)
    }
    for (const [, target = ''] of text.matchAll(/<pstack>\/([\w./-]+)/g)) {
      if (!(await exists(join(packageRoot, target)))) broken.push(`${file} -> <pstack>/${target}`)
    }
  }
  return broken
}

async function brokenToolingPaths() {
  const broken: string[] = []
  const workflows = join(packageRoot, '.github', 'workflows')
  for (const workflow of await readdir(workflows)) {
    const text = await readFile(join(workflows, workflow), 'utf8')
    for (const [, dir = ''] of text.matchAll(/(?:working-directory:|npm --prefix)\s+([\w./-]+)/g)) {
      if (!(await exists(join(packageRoot, dir)))) broken.push(`${workflow} -> ${dir}`)
    }
  }
  for (const scripts of ['skills/poteto-mode/scripts', 'skills/statechart/scripts']) {
    const manifest = await readFile(join(packageRoot, scripts, 'package.json'), 'utf8')
    for (const [, path = ''] of manifest.matchAll(/(\.\.\/[^"\\\s*]+)/g)) {
      if (!(await exists(join(packageRoot, scripts, path)))) broken.push(`${scripts}/package.json -> ${path}`)
    }
  }
  return broken
}

test('package layout matches §3 canonical directories and top-level src modules', async () => {
  const rootEntries = new Set(await readdir(packageRoot))
  for (const required of ['package.json', 'extensions', 'src', 'skills', 'agents', 'upstream', 'automations']) {
    expect(rootEntries.has(required), `missing root entry ${required}`).toBe(true)
  }
  const extensions = (await sourceEntries(join(packageRoot, 'extensions'))).map((entry) => entry.name)
  expect(extensions).toStrictEqual(['pstack.ts'])

  const topSrcFiles = (await sourceEntries(srcDir))
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort()
  expect(topSrcFiles).toStrictEqual([
    'loop.ts',
    'mode.ts',
    'models.ts',
    'state.ts',
    'todos.ts',
    'ui.ts',
    'verification.ts',
    'workers.ts'
  ])

  const revisions: unknown = JSON.parse(await readFile(join(packageRoot, 'upstream', 'revisions.json'), 'utf8'))
  expect(revisions).toMatchObject({
    pstack: { version: '0.15.50' },
    teamKit: { version: '1.2.0' },
    pi: { version: '1.7.0' }
  })
})

test('moved resources keep working relative paths', async () => {
  expect([...(await brokenMarkdownPaths()), ...(await brokenToolingPaths())]).toStrictEqual([])
})

test('tool_result and turn_end keep the §31 widget verification status live', async () => {
  const h = host()
  let lastWidget: string[] | undefined
  h.ctx.ui.setWidget = (_id, lines) => {
    lastWidget = Array.isArray(lines) ? lines : undefined
  }
  await h.call('pstack_plan', { action: 'custom', goal: 'verify', steps: ['ship'] })
  expect(lastWidget).toContain('Verification: pending')

  await h.emit('tool_result', {
    toolName: 'pstack_watch_pr',
    isError: false,
    content: [{ type: 'text', text: JSON.stringify({ outcome: 'done', summary: 'READY' }) }],
    details: { id: 'watch-1', state: 'done', summary: 'READY', runId: h.state().plan?.runId }
  })
  expect(lastWidget).toContain('Verification: READY')

  await h.call('pstack_plan', { action: 'custom', goal: 'next', steps: ['verify'] })
  expect(lastWidget).toContain('Verification: pending')

  const runId = h.state().plan?.runId
  await h.emit('tool_result', {
    toolName: 'pstack_watch_pr',
    isError: true,
    content: [],
    details: { id: 'watch-2', state: 'failed', summary: 'QUERY_FAILED', runId }
  })
  expect(lastWidget).toContain('Verification: failed')

  await h.emit('tool_result', { toolName: 'pstack_ship', isError: false, content: [] })
  expect(lastWidget).toContain('Verification: failed')

  await h.emit('tool_result', {
    toolName: 'pstack_ship',
    isError: false,
    content: [],
    details: { state: 'landed', runId }
  })
  expect(lastWidget).toContain('Verification: verified')

  await h.emit('turn_end', {})
  expect(lastWidget).toContain('Verification: verified')
})

test('the extension gives a new watch its active run and displays the scoped result', async () => {
  const h = host()
  let widget: string[] | undefined
  h.ctx.ui.setWidget = (_id, lines) => {
    widget = Array.isArray(lines) ? lines : undefined
  }
  await h.call('pstack_plan', { action: 'custom', goal: 'watch', steps: ['check merge'] })
  const runId = h.state().plan?.runId
  const result = await h.call('pstack_watch_pr', { pr: 1 }, AbortSignal.abort())
  expect(result).toMatchObject({ isError: true, details: { runId, state: 'cancelled' } })
  await h.emit('tool_result', { toolName: 'pstack_watch_pr', ...result })
  expect(widget).toContain('Verification: failed')
})

test('results from a previous watch run and retained report reads do not change the new run verification', async () => {
  const h = host()
  let widget: string[] | undefined
  h.ctx.ui.setWidget = (_id, lines) => {
    widget = Array.isArray(lines) ? lines : undefined
  }
  const plan = (goal: string) => h.call('pstack_plan', { action: 'custom', goal, steps: ['check merge'] })
  await plan('previous')
  const previous = h.state().plan?.runId
  await plan('replacement')
  const runId = h.state().plan?.runId
  await h.emit('tool_result', {
    toolName: 'pstack_ship',
    isError: false,
    content: [],
    details: { state: 'landed', runId }
  })
  for (const details of [
    { id: 'watch-1', state: 'done', summary: 'READY', runId: previous },
    { id: 'watch-1', state: 'done', summary: 'READY' }
  ]) {
    for (const isError of [false, true]) {
      await h.emit('tool_result', { toolName: 'pstack_watch_pr', isError, content: [], details })
      expect(widget).toContain('Verification: verified')
    }
  }
})
