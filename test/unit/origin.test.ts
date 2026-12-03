import { expect, test } from 'vitest'

import {
  checkFrames,
  excerpt,
  originEnv,
  originPrArgv,
  originRepo,
  originStatusArgv,
  originWatchArgv,
  parseOriginPr,
  summarizeChecks
} from '../../src/internal/origin.ts'

const HEADER = 'Refreshing checks status every 10 seconds. Press Ctrl+C to quit.'
const PR = 7
const OTHER_PR = 8
const SHA_LENGTH = 40
const MAX_REF_LENGTH = 2048
const MAX_CHECK_LINE = 1024
const MAX_FRAME_LINES = 2000
const FRAME_OVERFLOW = 2500
const REPEATS = 500
const EXCERPT_HEAD = 2048
const EXCERPT_TAIL = 6144
const EXCERPT_OMITTED = 5000
const EXCERPT_DROPPED = 37
const PR_NUMBER = 12
const PASSING_LINES = 5
const HEAD = 'a'.repeat(SHA_LENGTH)
const BASE = 'b'.repeat(SHA_LENGTH)
const MERGE = 'c'.repeat(SHA_LENGTH)
const prJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    number: PR,
    url: 'https://review.example/acme/widgets/pull/7',
    status: 'open',
    headRef: 'feature',
    baseRef: 'main',
    headSha: HEAD,
    baseSha: BASE,
    mergeCommitSha: null,
    ...overrides
  })

test('every argument is a fixed read-only subcommand with the number and repository attached', () => {
  const target = { pr: PR_NUMBER, repo: 'acme/widgets' }
  expect(originStatusArgv(target)).toStrictEqual([
    'pr',
    'view',
    String(PR_NUMBER),
    '--checks',
    '--color=never',
    '--repo=acme/widgets'
  ])
  expect(originWatchArgv({ pr: PR_NUMBER })).toStrictEqual(['pr', 'checks', '12', '--watch', '--color=never'])
  expect(originPrArgv(target)).toStrictEqual([
    'pr',
    'view',
    String(PR_NUMBER),
    '--json=number,url,status,headRef,baseRef,headSha,baseSha,mergeCommitSha',
    '--color=never',
    '--repo=acme/widgets'
  ])
})

test('owner and repo make one repository or none', () => {
  expect(originRepo(undefined, undefined)).toBeUndefined()
  expect(originRepo('acme', 'widgets')).toBe('acme/widgets')
  expect(() => originRepo('acme', undefined)).toThrow('owner and repo must be given together for Origin')
  expect(() => originRepo(undefined, 'widgets')).toThrow('owner and repo must be given together for Origin')
})

test('the Origin environment holds only the credentials and settings the CLI reads, plus non-interactive switches', () => {
  const given = [
    ['PATH', '/bin'],
    ['HOME', '/home/a'],
    ['CURSOR_API_KEY', 'key'],
    ['CURSOR_AUTH_TOKEN', 'token'],
    ['CURSOR_ORIGIN_ENDPOINT', 'https://origin.example'],
    ['HTTPS_PROXY', 'http://proxy'],
    ['OPENAI_API_KEY', 'sk-private'],
    ['GH_TOKEN', 'ghp_private'],
    ['SLACK_BOT_TOKEN', 'xoxb-private'],
    ['NO_COLOR', '0'],
    ['ORIGIN_NON_INTERACTIVE', '0']
  ]
  const kept = [
    ['ORIGIN_NON_INTERACTIVE', '1'],
    ['CO_NO_UPDATE_NOTIFIER', '1'],
    ['NO_COLOR', '1'],
    ['PATH', '/bin'],
    ['HOME', '/home/a'],
    ['CURSOR_API_KEY', 'key'],
    ['CURSOR_AUTH_TOKEN', 'token'],
    ['CURSOR_ORIGIN_ENDPOINT', 'https://origin.example'],
    ['HTTPS_PROXY', 'http://proxy']
  ]
  expect(originEnv(Object.fromEntries(given))).toStrictEqual(Object.fromEntries(kept))
})

test('a PR read is accepted only for the requested number with full SHAs and a known status', () => {
  expect(parseOriginPr(prJson(), PR)).toStrictEqual({
    forge: 'origin',
    number: PR,
    url: 'https://review.example/acme/widgets/pull/7',
    status: 'open',
    headRef: 'feature',
    baseRef: 'main',
    headSha: HEAD,
    baseSha: BASE,
    mergeCommitSha: null
  })
  const merged = parseOriginPr(prJson({ status: 'merged', mergeCommitSha: MERGE, url: null }), PR)
  expect(merged).toMatchObject({ status: 'merged', mergeCommitSha: MERGE, url: null })
})

test.each([
  ['another change', { number: OTHER_PR }],
  ['an unknown status', { status: 'unspecified' }],
  ['a short head', { headSha: 'abc123' }],
  ['an uppercase head', { headSha: 'A'.repeat(SHA_LENGTH) }],
  ['a missing base', { baseSha: null }],
  ['an empty head ref', { headRef: '' }],
  ['an oversized base ref', { baseRef: 'x'.repeat(MAX_REF_LENGTH + 1) }],
  ['a numeric url', { url: 7 }],
  ['a short merge commit', { mergeCommitSha: 'abc' }]
])('a PR read with %s is rejected', (_label, overrides) => {
  expect(() => parseOriginPr(prJson(overrides), PR)).toThrow('Unexpected Origin PR response for #7')
})

test('a PR read that is not a JSON object is rejected without echoing its text', () => {
  expect(() => parseOriginPr('not json with secret', PR)).toThrow('Invalid JSON in origin pr response')
  expect(() => parseOriginPr('[]', PR)).toThrow('Unexpected Origin PR response for #7')
  expect(() => parseOriginPr('null', PR)).toThrow('Unexpected Origin PR response for #7')
})

test('check lines are counted as pending, failed or passed the way the CLI decides it', () => {
  const lines = [
    'CI checks:',
    '  - ci',
    '    - build: completed (success) - https://ci.example/build',
    '    - lint: completed (skipped) - https://ci.example/lint',
    '    - docs: completed (neutral)',
    '    - test: completed (timed_out) - https://ci.example/test',
    '    - deploy: in_progress - https://ci.example/deploy',
    '    - e2e: queued',
    '    - odd: completed'
  ]
  expect(summarizeChecks(lines)).toBe('7 checks, 3 pending, 1 failed')
  expect(summarizeChecks(lines.slice(0, PASSING_LINES))).toBe('3 checks, all passed')
  expect(summarizeChecks(['    - build: completed (success)'])).toBe('1 check, all passed')
  expect(summarizeChecks(['No checks reported.'])).toBe('no checks')
})

test('a check line that is too long to be a check is not matched', () => {
  const huge = `    - ${'x: queued '.repeat(REPEATS)}: queued`
  expect(huge.length).toBeGreaterThan(MAX_CHECK_LINE)
  expect(summarizeChecks([huge])).toBe('no checks')
})

test('watch output is split into one frame per poll, with the final list alone', () => {
  const frames = checkFrames()
  const lines = [
    HEADER,
    'CI checks:',
    '  - ci',
    '    - build: queued',
    HEADER,
    'CI checks:',
    '  - ci',
    '    - build: in_progress',
    'CI checks:',
    '  - ci',
    '    - build: completed (success)'
  ]
  const closed = lines.flatMap((line) => frames.push(line) ?? [])
  const last = frames.finish()
  expect(closed.map((frame) => [frame.polling, frame.listed, frame.summary])).toStrictEqual([
    [true, true, '1 check, 1 pending'],
    [true, true, '1 check, 1 pending']
  ])
  expect(last).toMatchObject({ polling: false, listed: true, summary: '1 check, all passed' })
  expect(last?.text.startsWith('CI checks:')).toBe(true)
  expect(frames.finish()).toBeUndefined()
})

test('the open frame can be previewed once it holds a list, but not before', () => {
  const frames = checkFrames()
  frames.push(HEADER)
  expect(frames.peek()).toBeUndefined()
  frames.push('CI checks:')
  frames.push('    - build: in_progress')
  expect(frames.peek()).toStrictEqual({ summary: '1 check, 1 pending' })
})

test('"No checks reported." starts a frame too, and lines before any list never count as a finished list', () => {
  const frames = checkFrames()
  expect(frames.push('unexpected')).toBeUndefined()
  expect(frames.push('No checks reported.')).toMatchObject({ listed: false, polling: false })
  expect(frames.finish()).toMatchObject({ listed: true, polling: false, summary: 'no checks' })
})

test('a frame past the line limit keeps its first lines and says it was cut', () => {
  const frames = checkFrames()
  frames.push(HEADER)
  frames.push('CI checks:')
  for (let i = 0; i < FRAME_OVERFLOW; i++) frames.push(`    - job${i}: queued`)
  const frame = frames.finish()
  expect(frame?.text.split('\n')).toHaveLength(MAX_FRAME_LINES + 1)
  expect(frame?.text.endsWith('[frame truncated]')).toBe(true)
  expect(frame?.summary).toBe(`${MAX_FRAME_LINES - 2} checks, ${MAX_FRAME_LINES - 2} pending`)
})

test('a long text keeps its start and end around one marker, and a short one is untouched', () => {
  expect(excerpt('short')).toBe('short')
  const long = `${'h'.repeat(EXCERPT_HEAD)}${'m'.repeat(EXCERPT_OMITTED)}${'t'.repeat(EXCERPT_TAIL)}`
  const cut = excerpt(long)
  expect(cut.startsWith('h'.repeat(EXCERPT_HEAD))).toBe(true)
  expect(cut.endsWith('t'.repeat(EXCERPT_TAIL))).toBe(true)
  expect(cut).toContain(`[... ${EXCERPT_OMITTED} characters omitted; they are in the evidence file ...]`)
  expect(cut).not.toContain('mmm')
  expect(excerpt(long, EXCERPT_DROPPED)).toContain(
    `[... ${EXCERPT_OMITTED} characters omitted; they are in the evidence file, which itself omits ${EXCERPT_DROPPED} lines of the CLI output ...]`
  )
})
