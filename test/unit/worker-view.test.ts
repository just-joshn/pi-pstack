import { initTheme } from '@earendil-works/pi-coding-agent'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { expect, test, vi } from 'vitest'

import { initialState } from '../../src/lib/state.ts'
import { emptyUsage, type WorkerUsage } from '../../src/lib/usage.ts'
import {
  formatUsage,
  type RenderTheme,
  renderWorkerCall,
  renderWorkerResult,
  statusLine,
  WorkerLog,
  type WorkerProgress
} from '../../src/ui.ts'

initTheme('dark', false)

const viewWidth = 100

const theme: RenderTheme = { fg: (_color, text) => text, bold: (text) => text }
const usage = (over: Partial<WorkerUsage> = {}): WorkerUsage => ({ ...emptyUsage(), ...over })
const success = (report: string, summary: string, over: Partial<WorkerUsage> = {}): WorkerProgress => ({
  status: 'success',
  usage: usage(over),
  report,
  summary
})

function recorded() {
  const updates: { content: { type: string; text?: string }[]; details?: unknown }[] = []
  return { updates, log: new WorkerLog((update) => updates.push(update)) }
}

test('orders rows by the planned tasks, not by the order workers report', () => {
  const { log } = recorded()
  log.plan([
    { id: 'worker-1', model: 'anthropic/one' },
    { id: 'worker-2', model: 'openai/two' }
  ])
  log.update('worker-2', 'openai/two', success('/reports/two.txt', 'second'))
  log.update('worker-1', 'anthropic/one', success('/reports/one.txt', 'first'))
  expect(log.details().workers.map((worker) => `${worker.id}:${worker.status}`)).toStrictEqual([
    'worker-1:success',
    'worker-2:success'
  ])
  expect(log.details().workers.map((worker) => worker.model)).toStrictEqual(['anthropic/one', 'openai/two'])
})

test('appends a worker this call did not plan, such as an arena judge', () => {
  const { log } = recorded()
  log.plan([{ id: 'worker-1', model: 'anthropic/one' }])
  log.update('judge-1', 'openai/gpt', success('/reports/judge.txt', 'verdict'))
  expect(log.details().workers.map((worker) => worker.id)).toStrictEqual(['worker-1', 'judge-1'])
})

test('a worker that throws before reporting gets a terminal failed row with its reason', () => {
  const { log } = recorded()
  log.plan([{ id: 'worker-1', model: 'anthropic/one' }])
  log.finish('worker-1', { state: 'failed', error: 'could not create worktree' })
  const [worker] = log.details().workers
  expect(worker?.status).toBe('failed')
  expect(worker?.status === 'failed' ? worker.reason : '').toBe('could not create worktree')
  expect(worker?.status === 'failed' ? worker.summary : 'x').toBe('')
})

test('the final result keeps the child error and report when its terminal state is saved', () => {
  const { log } = recorded()
  log.plan([{ id: 'worker-1', model: 'anthropic/one' }])
  const failed: WorkerProgress = {
    status: 'failed',
    usage: usage({ turns: 1 }),
    report: '/reports/one.txt',
    summary: 'ok',
    reason: 'exit 1'
  }
  log.stage('worker-1', 'anthropic/one', failed)
  log.finish('worker-1', { state: 'failed', error: 'a second, less specific error' })
  const [worker] = log.details().workers
  expect(worker?.status === 'failed' ? worker.reason : '').toBe('exit 1')
})

test('partial updates carry one bounded line per worker and no report body', () => {
  const { log, updates } = recorded()
  log.plan([{ id: 'worker-1', model: 'anthropic/one' }])
  log.update('worker-1', 'anthropic/one', {
    status: 'running',
    activity: { tool: 'bash', preview: 'npm test' }
  })
  log.update('worker-1', 'anthropic/one', success('/reports/one.txt', 'a long report'))
  const last = updates.at(-1)
  const text = last?.content[0]?.text ?? ''
  expect(text).toBe('Worker worker-1: success')
  expect(text).not.toContain('a long report')
  const first = updates[1]?.content[0]?.text ?? ''
  expect(first).toBe('Worker worker-1: bash npm test')
})

test('strips terminal escape sequences from a child report before rendering it', () => {
  const { log } = recorded()
  log.plan([{ id: 'worker-1', model: 'anthropic/one' }])
  log.update('worker-1', 'anthropic/one', success('/reports/one.txt', '\u001b[2J# Claim\n'))
  const [worker] = log.details().workers
  expect(worker?.status === 'success' ? worker.summary : '').toBe('# Claim\n')
})

test('shows a reported zero cost and hides an unknown one, with context only when known', () => {
  expect(formatUsage(usage({ turns: 1, cost: 0 }), 'anthropic/one')).toBe('1 turn $0.0000 anthropic/one')
  expect(formatUsage(usage({ turns: 2, input: 1200, output: 900, contextTokens: 0 }))).toBe('2 turns ↑1.2k ↓900 ctx:0')
  expect(formatUsage(emptyUsage())).toBe('')
  expect(formatUsage(usage({ turns: 2, cost: 0.1, missingCost: true }))).toBe('2 turns partial $0.1000')
})

test('collapsed results stay compact but keep failure reasons and the expand hint', () => {
  const component = renderWorkerResult(
    [
      {
        id: 'worker-1',
        model: 'anthropic/one',
        status: 'success',
        usage: usage({ turns: 1 }),
        report: '/r/1.txt',
        summary: 'done'
      },
      {
        id: 'worker-2',
        model: 'openai/two',
        status: 'failed',
        usage: usage({ turns: 1 }),
        report: '/r/2.txt',
        summary: 'partial',
        reason: 'worker exited (1)'
      }
    ],
    'fallback',
    false,
    theme,
    '(custom key to expand)'
  )
  const lines = component.render(viewWidth).map((line) => stripTerminalSequences(line).trimEnd())
  const text = lines.join('\n')
  expect(text).toContain('1/2 succeeded')
  expect(text).toContain('Error: worker exited (1)')
  expect(text).toContain('(custom key to expand)')
  expect(text).not.toContain('/r/1.txt')
})

test('expanded results render the report as native Markdown with its usage and report path', () => {
  const report = '## Findings\n\n- first\n- second\n\n`npm test` passes'
  const component = renderWorkerResult(
    [
      {
        id: 'worker-1',
        model: 'anthropic/one',
        status: 'success',
        usage: usage({ turns: 3, input: 100, cost: 0 }),
        report: '/reports/one.txt',
        summary: report
      }
    ],
    'fallback',
    true,
    theme
  )
  const text = component
    .render(viewWidth)
    .map((line) => stripTerminalSequences(line).trimEnd())
    .join('\n')
  expect(text).toContain('Findings')
  expect(text).toContain('- first')
  expect(text).toContain('npm test passes')
  expect(text).not.toContain('## ')
  expect(text).toContain('3 turns ↑100 $0.0000 anthropic/one')
  expect(text).toContain('/reports/one.txt')
  expect(text).not.toContain('\\n')
  expect(text).not.toContain('(Ctrl+O to expand)')
})

test('falls back to the model-facing text when no worker rows exist', () => {
  const fallback = '{"background":[]}'
  const component = renderWorkerResult([], '\u001b[2J' + fallback, false, theme)
  expect(component.render(viewWidth).join('')).not.toContain('\u001b[2J')
  expect(component.render(viewWidth).map((line) => stripTerminalSequences(line).trimEnd())).toStrictEqual([
    '{"background":[]}'
  ])
})

const render = (workers: Parameters<typeof renderWorkerResult>[0], expanded: boolean) =>
  renderWorkerResult(workers, 'fallback', expanded, theme)
    .render(viewWidth)
    .map((line) => stripTerminalSequences(line).trimEnd())
    .join('\n')

test('a mixed batch shows queued, running, stopped and empty-report rows without inventing details', () => {
  const text = render(
    [
      { id: 'queued-1', model: 'anthropic/one', status: 'queued' },
      { id: 'running-1', model: 'anthropic/one', status: 'running', activity: { tool: null, preview: '' } },
      { id: 'running-2', model: 'openai/two', status: 'running', activity: { tool: 'grep', preview: 'pattern' } },
      { id: 'stopped-1', model: 'openai/two', status: 'stopped', usage: emptyUsage(), report: '', summary: '' }
    ],
    true
  )
  expect(text).toContain('1/4 done, 2 running, 1 queued')
  expect(text).toContain('working')
  expect(text).toContain('grep pattern')
  expect(text).toContain('■ stopped-1')
  expect(text).not.toContain('Error:')
  expect(text).not.toContain('report ')
  expect(text).not.toContain('(Ctrl+O to expand)')
})

test('a collapsed long report keeps its first lines only', () => {
  const text = render(
    [
      {
        id: 'worker-1',
        model: 'anthropic/one',
        status: 'success',
        usage: usage({ turns: 1 }),
        report: '/r/1.txt',
        summary: 'one\ntwo\nthree\nfour\nfive'
      }
    ],
    false
  )
  expect(text).toContain('one\ntwo\nthree')
  expect(text).not.toContain('four')
})

test('a bounded report identifies the retained file and an inconclusive judgment', () => {
  const { log } = recorded()
  log.plan([{ id: 'worker-1', model: 'anthropic/one' }])
  const longReportLength = 4000
  log.update('worker-1', 'anthropic/one', success('/reports/one.txt', 'a'.repeat(longReportLength)))
  const text = renderWorkerResult(log.details().workers, '', true, theme, '', 'INCONCLUSIVE: missing reads')
    .render(viewWidth)
    .map((line) => stripTerminalSequences(line).trimEnd())
    .join('\n')
  expect(text).toContain('Report shortened. Read /reports/one.txt')
  expect(text).toContain('Judgment: INCONCLUSIVE: missing reads')
})

test('formats large token counts and omits units it has no number for', () => {
  expect(formatUsage(usage({ input: 4_000, output: 2_500_000, cacheRead: 12_000 }))).toBe('↑4.0k ↓2.5M R12k')
})

test('renderWorkerCall formats mode, qualifiers, task count, and strips terminal escapes', () => {
  const line = (args: Parameters<typeof renderWorkerCall>[0]) =>
    renderWorkerCall(args, theme).render(viewWidth)[0]?.trimEnd()
  const clear = '\u001b[2J'
  expect(line({ mode: 'single', tasks: ['check'] })).toBe('pstack_delegate single 1 task')
  expect(line({ mode: 'swarm', tasks: ['a', 'b'], role: 'general-purpose', remote: 'prod', background: true })).toBe(
    'pstack_delegate swarm general-purpose · remote:prod · background · 2 tasks'
  )
  expect(line({ mode: 'single', tasks: ['next'], resume: '/tmp/session' })).toBe(
    'pstack_delegate single resume · 1 task'
  )
  const unsafe = line({ mode: 'arena', role: `poteto${clear}\nagent`, tasks: ['x'] })
  expect(unsafe).toBe('pstack_delegate arena poteto agent · 1 task')
  expect(unsafe).not.toContain(clear)
})

test('statusLine keeps active workers visible even when no plan is active', () => {
  expect(statusLine(initialState(), 0)).toBeUndefined()
  expect(statusLine(initialState(), 2)).toBe('pstack · off · 2 workers')
})

test('WorkerLog reports sanitized callback errors to stderr without throwing', () => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  const log = new WorkerLog(() => {
    throw new Error('ui crashed \u001b[2Jbad')
  })
  expect(() => log.plan([{ id: 'worker-1', model: 'anthropic/one' }])).not.toThrow()
  expect(stderr).toHaveBeenCalledWith('worker progress update failed: ui crashed bad\n')
  stderr.mockRestore()
})
