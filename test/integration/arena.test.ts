import { fixture } from './fixture.ts'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'

import { expect, onTestFinished, test } from 'vitest'

import { blindTranscript, readPaths } from '../../src/lib/transcript.ts'
import { configFile, delegated, fulfilled, type HostOptions, host, model } from './host.ts'
import { flag } from './support.ts'

const firstText = (line: string) => fixture('{ content: { text: string }[] }', JSON.parse(line)).content[0]?.text
const judgeFailureCode = 7

async function runArena(judges: string[], judgeCode: number) {
  onTestFinished(() => rm(configFile, { force: true }))
  const judge = 'google/gemini'
  const h = host({
    confirm: true,
    execute: async (bin, args) => {
      if (bin === 'git') return { code: 128, stdout: '', stderr: 'not a repository' }
      if (flag(args, '--model') === judge && judgeCode) return { code: judgeCode, stdout: '', stderr: 'judge offline' }
      const session = join(flag(args, '--session-dir') ?? '', 'session.jsonl')
      await writeFile(
        session,
        JSON.stringify({
          type: 'message',
          message: { role: 'assistant', content: [{ type: 'text', text: 'evidence' }] }
        })
      )
      return { code: 0, stdout: 'fixture report', stderr: '' }
    }
  })
  await h.cmd(
    'setup-pstack',
    JSON.stringify({
      roles: {
        'arena runners': ['auto', 'inherit-parent'],
        'arena cross-judge pool': judges
      }
    })
  )
  h.ctx.scopedModels = [{ model: model('anthropic', 'claude') }, { model: model('google', 'gemini') }]
  return delegated(await h.call('pstack_delegate', { mode: 'arena', tasks: ['review'], rubric: 'evidence' }))
}

function judgingWorkers(judged: string[], prompts: string[] = []): NonNullable<HostOptions['execute']> {
  return async (bin, args) => {
    if (bin === 'git') return { code: 1, stdout: '', stderr: 'not a repo' }
    const worker = flag(args, '--model') ?? ''
    const session = join(flag(args, '--session-dir') ?? '', 'session.jsonl')
    const prompt = args.at(-1) ?? ''
    judged.push(worker)
    prompts.push(prompt)
    const content: object[] = [{ type: 'text', text: `Compared work for ${worker}` }]
    const results: object[] = []
    if (worker === 'openai/gpt') {
      const fileList = prompt.match(/anonymous candidate message transcripts: (.*?)\. Read every file/s)?.[1]
      if (!fileList) throw new Error('the judge prompt lists no candidate transcripts')
      const paths = fileList.split(', ')
      const projections = await Promise.all(paths.map((path) => readFile(path, 'utf8')))
      if (!projections.every((line) => firstText(line)?.includes('[redacted-model]')))
        throw new Error(`a projection still names its model: ${projections.map((line) => firstText(line)).join(', ')}`)
      paths.forEach((path, i) => {
        content.push({ type: 'toolCall', id: `r${i}`, name: 'read', arguments: { path } })
        results.push(
          i === 0
            ? { role: 'toolResult', toolCallId: `r${i}`, content: [{ type: 'text', text: 'ok' }] }
            : { role: 'toolResult', toolCallId: `r${i}`, isError: true, content: [] }
        )
      })
    }
    await writeFile(
      session,
      [{ role: 'assistant', model: worker, content }, ...results]
        .map((message) => JSON.stringify({ type: 'message', message }))
        .join('\n')
    )
    return { code: 0, stdout: 'review report', stderr: '' }
  }
}

const workerTranscript = [
  { type: 'session', id: 'worker' },
  {
    type: 'message',
    message: {
      role: 'assistant',
      model: 'claude',
      provider: 'anthropic',
      content: [
        { type: 'text', text: 'claude result' },
        {
          type: 'toolCall',
          id: 'ok',
          name: 'read',
          arguments: { path: '/tmp/candidate.jsonl' }
        },
        {
          type: 'toolCall',
          id: 'denied',
          name: 'read',
          arguments: { path: '/tmp/denied.jsonl' }
        },
        {
          type: 'toolCall',
          id: 'pending',
          name: 'read',
          arguments: { path: '/tmp/lost.jsonl' }
        }
      ]
    }
  },
  {
    type: 'message',
    message: {
      role: 'toolResult',
      toolCallId: 'ok',
      toolName: 'read',
      content: [{ type: 'text', text: 'actual artifact' }]
    }
  },
  {
    type: 'message',
    message: {
      role: 'toolResult',
      toolCallId: 'denied',
      toolName: 'read',
      isError: true,
      content: [{ type: 'text', text: 'Permission denied' }]
    }
  }
]
  .map((x) => JSON.stringify(x))
  .join('\n')

test('a failed arena judge returns the completed candidate reports', async () => {
  const { outputs, dir, judgment } = await runArena(['google/gemini'], judgeFailureCode)
  expect(outputs.length).toBe(2)
  await Promise.all(
    outputs.map(async (_, i) => {
      const report = fulfilled(outputs, i).report
      expect(dirname(report)).toBe(dir)
      expect(await readFile(report, 'utf8')).toBe('fixture report')
    })
  )
  expect(judgment?.status ?? '').toMatch(/inconclusive/i)
  expect(judgment?.error ?? '').toMatch(new RegExp(`failed \\(${judgeFailureCode}\\)`))
  const statuses = await Promise.all(
    (await readdir(dir)).filter((f) => f.endsWith('.status.json')).map((f) => readFile(join(dir, f), 'utf8'))
  )
  const states = statuses.map((s) => fixture('{ state: string }', JSON.parse(s)).state).toSorted()
  expect(states, "the judge's failure is recorded too").toStrictEqual(['done', 'done', 'failed'])
})

test('judge selection skips both unavailable and same-vendor pool entries', async () => {
  const result = await runArena(['openai/gpt', 'anthropic/claude', 'google/gemini'], 0)
  expect(result.judgment?.model).toBe('google/gemini')
})

test("the judge may share a candidate's vendor, but never the parent's", async () => {
  onTestFinished(() => rm(configFile, { force: true }))
  const judged: string[] = []
  const h = host({ confirm: true, execute: judgingWorkers(judged) })
  await h.cmd(
    'setup-pstack',
    JSON.stringify({
      roles: {
        'arena runners': ['anthropic/claude', 'google/gemini'],
        'arena cross-judge pool': ['anthropic/claude', 'google/gemini']
      }
    })
  )
  await h.call('pstack_delegate', { mode: 'arena', tasks: ['compare'], rubric: 'quality' })
  expect(judged.at(-1)).toBe('google/gemini')
})

test('a candidate that drops out leaves the judge scoring the rest', async () => {
  onTestFinished(() => rm(configFile, { force: true }))
  const judged: string[] = []
  const workers = judgingWorkers(judged)
  let calls = 0
  const h = host({
    confirm: true,
    execute: async (bin, args, options) =>
      bin !== 'git' && ++calls === 1 ? { code: 1, stdout: '', stderr: 'crashed' } : workers(bin, args, options)
  })
  await h.cmd(
    'setup-pstack',
    JSON.stringify({
      roles: {
        'arena runners': ['auto', 'inherit-parent'],
        'arena cross-judge pool': ['openai/gpt']
      }
    })
  )
  const output = delegated(
    await h.call('pstack_delegate', {
      mode: 'arena',
      tasks: ['compare'],
      rubric: 'quality',
      concurrency: 1
    })
  )
  expect(judged.at(-1)).toBe('openai/gpt')
  expect(output.judgment?.dropouts).toStrictEqual(['candidate-1'])
  expect(output.judgment?.readAudit?.map((entry) => basename(entry.path))).toStrictEqual(['candidate-2.jsonl'])
})

test('arena sends anonymous transcript files to the independent judge and reports missing reads', async () => {
  onTestFinished(() => rm(configFile, { force: true }))
  const judged: string[] = []
  const prompts: string[] = []
  const h = host({ confirm: true, execute: judgingWorkers(judged, prompts) })
  await h.cmd(
    'setup-pstack',
    JSON.stringify({
      roles: {
        'arena runners': ['anthropic/claude', 'google/gemini'],
        'arena cross-judge pool': ['anthropic/claude', 'openai/gpt']
      }
    })
  )
  const output = delegated(
    await h.call('pstack_delegate', {
      mode: 'arena',
      tasks: ['shared task'],
      rubric: 'secret rubric'
    })
  )
  const [first = '', second = '', judge = ''] = prompts
  for (const candidate of [first, second]) {
    expect(candidate.includes('shared task')).toBeTruthy()
    expect(!candidate.includes('secret rubric'), 'candidates see only the task').toBeTruthy()
  }
  expect(judge.includes('secret rubric'), 'the judge grades against the rubric').toBeTruthy()
  expect(judged.at(-1)).toBe('openai/gpt')
  expect(output.outputs.map((_, i) => fulfilled(output.outputs, i).model)).toStrictEqual([
    'anthropic/claude',
    'google/gemini'
  ])
  expect(output.judgment?.readAudit?.map((entry) => entry.read)).toStrictEqual([true, false])
  expect(output.judgment?.status ?? '').toMatch(/INCONCLUSIVE/)
})

test('a judge that reads each transcript through a path relative to its cwd is reviewed', async () => {
  onTestFinished(() => rm(configFile, { force: true }))
  const h = host({
    confirm: true,
    execute: async (bin, args) => {
      if (bin === 'git') return { code: 1, stdout: '', stderr: 'not a repo' }
      const sessionDir = flag(args, '--session-dir') ?? ''
      const cwd = join(sessionDir, 'checkout')
      const listed = (args.at(-1) ?? '').match(/anonymous candidate message transcripts: (.*?)\. Read every file/s)?.[1]
      const paths = flag(args, '--model') === 'openai/gpt' && listed ? listed.split(', ') : []
      const calls = paths.map((path, i) => ({
        type: 'toolCall',
        id: `r${i}`,
        name: 'read',
        arguments: { path: relative(cwd, path) }
      }))
      const results = paths.map((_, i) => ({
        role: 'toolResult',
        toolCallId: `r${i}`,
        content: [{ type: 'text', text: 'ok' }]
      }))
      const messages = [{ role: 'assistant', content: [{ type: 'text', text: 'scored' }, ...calls] }, ...results]
      const entries = [{ type: 'session', cwd }, ...messages.map((message) => ({ type: 'message', message }))]
      await writeFile(join(sessionDir, 'session.jsonl'), entries.map((entry) => JSON.stringify(entry)).join('\n'))
      return { code: 0, stdout: 'report', stderr: '' }
    }
  })
  await h.cmd(
    'setup-pstack',
    JSON.stringify({
      roles: {
        'arena runners': ['anthropic/claude', 'google/gemini'],
        'arena cross-judge pool': ['openai/gpt']
      }
    })
  )
  const output = delegated(await h.call('pstack_delegate', { mode: 'arena', tasks: ['compare'], rubric: 'quality' }))
  expect(output.judgment?.readAudit?.map((entry) => entry.read)).toStrictEqual([true, true])
  expect(output.judgment?.status).toBe('reviewed')
})

test('blinded transcript removes model metadata and read audit finds actual read call paths', () => {
  const raw = workerTranscript
  const blind = blindTranscript(raw, 'anthropic/claude')
  expect(!blind.includes('anthropic')).toBeTruthy()
  expect(!blind.includes('claude')).toBeTruthy()
  expect(blind.includes('actual artifact')).toBeTruthy()
  expect(readPaths(raw)).toStrictEqual(['/tmp/candidate.jsonl'])

  const bare = blindTranscript(
    JSON.stringify({
      type: 'message',
      message: { role: 'assistant', content: [{ type: 'text', text: 'CLAUDE answered clearly' }] }
    }),
    'claude'
  )
  expect(bare).toContain('[redacted-model] answered clearly')
  expect(bare.toLowerCase()).not.toContain('claude')
})

test('arena persists pstack.worker entries for candidates and the cross-judge', async () => {
  onTestFinished(() => rm(configFile, { force: true }))
  const judged: string[] = []
  const h = host({ confirm: true, execute: judgingWorkers(judged) })
  await h.cmd(
    'setup-pstack',
    JSON.stringify({
      roles: {
        'arena runners': ['anthropic/claude', 'google/gemini'],
        'arena cross-judge pool': ['openai/gpt']
      }
    })
  )
  await h.call('pstack_delegate', { mode: 'arena', tasks: ['compare'], rubric: 'quality' })
  const workerEntries = h.entries.filter((entry) => entry.customType === 'pstack.worker')
  expect(workerEntries).toContainEqual(
    expect.objectContaining({
      customType: 'pstack.worker',
      data: expect.objectContaining({
        workers: expect.arrayContaining([expect.objectContaining({ model: 'openai/gpt', status: 'done' })])
      })
    })
  )
})
