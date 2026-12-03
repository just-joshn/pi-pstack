import { sanitizeTerminal } from '../lib/text.ts'
import { isRecord, parseJson } from '../lib/validation.ts'
import { fail } from './support.ts'
import { type EvidenceLog, filteredEnv, type Protocol, redact, runWatcher, type WatcherExit } from './watch-process.ts'

const SECRET_ENV = ['CURSOR_API_KEY', 'CURSOR_AUTH_TOKEN'] as const
const ORIGIN_ENV_ALLOWLIST = ['CURSOR_ORIGIN_ENDPOINT', 'ORIGIN_REPO', ...SECRET_ENV] as const
const FORCED_ENV: readonly (readonly [string, string])[] = [
  ['ORIGIN_NON_INTERACTIVE', '1'],
  ['CO_NO_UPDATE_NOTIFIER', '1'],
  ['NO_COLOR', '1']
]
const MIN_SECRET_LENGTH = 8
const STATUS_HEAD_LIMIT = 98_304
const STATUS_TAIL_LIMIT = 98_304
const SNAPSHOT_TIMEOUT_MS = 60_000
const OUTPUT_HEAD = 2048
const OUTPUT_TAIL = 6144
const MAX_CHECK_LINE = 1024
const MAX_FRAME_LINES = 2000
const MAX_FIELD_LENGTH = 2048
const SHA = /^[0-9a-f]{40}$/
const PR_STATUSES = new Set(['draft', 'open', 'merged', 'closed'])
const PASSING = new Set(['success', 'neutral', 'skipped'])
const CHECK_LINE = /^\s+- (.+): (queued|in_progress|rerequested|completed)(?: \(([a-z_]+)\))?(?: - \S.*)?$/
const REFRESH_HEADER = /^Refreshing checks status every \d+ seconds\./
const LIST_START = /^\s*(?:CI checks:|No checks reported\.)$/

export const originEnv = (source: NodeJS.ProcessEnv = process.env) =>
  filteredEnv(ORIGIN_ENV_ALLOWLIST, FORCED_ENV, source)

export function originRedactor(env: NodeJS.ProcessEnv = process.env) {
  const secrets = SECRET_ENV.flatMap((name) => {
    const value = env[name]
    return value !== undefined && value.length >= MIN_SECRET_LENGTH ? [value] : []
  })
  return (value: string) => secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), redact(value))
}

export interface OriginTarget {
  pr: number
  repo?: string | undefined
}

export function originRepo(owner: string | undefined, repo: string | undefined) {
  if (owner === undefined && repo === undefined) return undefined
  if (owner === undefined || repo === undefined) fail('owner and repo must be given together for Origin')
  return `${owner}/${repo}`
}

const repoFlag = ({ repo }: OriginTarget) => (repo ? [`--repo=${repo}`] : [])
export const originStatusArgv = (target: OriginTarget) => [
  'pr',
  'view',
  String(target.pr),
  '--checks',
  '--color=never',
  ...repoFlag(target)
]
export const originWatchArgv = (target: OriginTarget) => [
  'pr',
  'checks',
  String(target.pr),
  '--watch',
  '--color=never',
  ...repoFlag(target)
]
export const originPrArgv = (target: OriginTarget) => [
  'pr',
  'view',
  String(target.pr),
  '--json=number,url,status,headRef,baseRef,headSha,baseSha,mergeCommitSha',
  '--color=never',
  ...repoFlag(target)
]

export interface OriginPr {
  forge: 'origin'
  number: number
  url: string | null
  status: string
  headRef: string
  baseRef: string
  headSha: string
  baseSha: string
  mergeCommitSha: string | null
}

const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_FIELD_LENGTH
const sha = (value: unknown): value is string => typeof value === 'string' && SHA.test(value)

export function parseOriginPr(stdout: string, number: number): OriginPr {
  const value = parseJson(stdout, 'origin pr response')
  if (
    !isRecord(value) ||
    value.number !== number ||
    typeof value.status !== 'string' ||
    !PR_STATUSES.has(value.status) ||
    !text(value.headRef) ||
    !text(value.baseRef) ||
    !sha(value.headSha) ||
    !sha(value.baseSha) ||
    !(value.url === null || text(value.url)) ||
    !(value.mergeCommitSha === null || sha(value.mergeCommitSha))
  )
    fail(`Unexpected Origin PR response for #${number}`)
  const { status, headRef, baseRef, headSha, baseSha, url, mergeCommitSha } = value
  return { forge: 'origin', number, url, status, headRef, baseRef, headSha, baseSha, mergeCommitSha }
}

export function summarizeChecks(lines: readonly string[]) {
  let total = 0
  let pending = 0
  let failed = 0
  for (const line of lines) {
    const match = line.length <= MAX_CHECK_LINE ? CHECK_LINE.exec(line) : null
    if (!match) continue
    total += 1
    const [, , status, conclusion] = match
    if (status !== 'completed' || conclusion === undefined) pending += 1
    else if (!PASSING.has(conclusion)) failed += 1
  }
  if (total === 0) return 'no checks'
  const open = [pending > 0 && `${pending} pending`, failed > 0 && `${failed} failed`].filter((part) => part !== false)
  return `${total} ${total === 1 ? 'check' : 'checks'}, ${open.length ? open.join(', ') : 'all passed'}`
}

export interface CheckFrame {
  text: string
  polling: boolean
  listed: boolean
  summary: string
}

export function checkFrames() {
  let lines: string[] = []
  let omitted = false
  const close = (): CheckFrame | undefined => {
    if (lines.length === 0) return undefined
    const frame = {
      text: lines.join('\n') + (omitted ? '\n[frame truncated]' : ''),
      polling: REFRESH_HEADER.test(lines[0] ?? ''),
      listed: lines.some((line) => LIST_START.test(line)),
      summary: summarizeChecks(lines)
    }
    lines = []
    omitted = false
    return frame
  }
  return {
    peek(): Pick<CheckFrame, 'summary'> | undefined {
      return lines.some((line) => LIST_START.test(line)) ? { summary: summarizeChecks(lines) } : undefined
    },
    push(line: string) {
      const headerOnly = lines.length === 1 && REFRESH_HEADER.test(lines[0] ?? '')
      const opensFrame = REFRESH_HEADER.test(line) || (LIST_START.test(line) && !headerOnly)
      const done = opensFrame ? close() : undefined
      if (lines.length < MAX_FRAME_LINES) lines.push(line)
      else omitted = true
      return done
    },
    finish: close
  }
}

export type OriginDone = { status: 'completed'; exitCode: number }
const completed = (exitCode: number): OriginDone => ({ status: 'completed', exitCode })

function checksProtocol(sink: {
  frame: (frame: CheckFrame, final: boolean) => void
  progress: (summary: string) => void
}): Protocol<OriginDone> {
  const frames = checkFrames()
  let last: CheckFrame | undefined
  const emit = (frame: CheckFrame, final: boolean) => {
    last = frame
    sink.frame(frame, final)
  }
  return {
    line(line) {
      const done = frames.push(sanitizeTerminal(line, MAX_CHECK_LINE))
      if (done) emit(done, false)
    },
    chunk() {
      const open = frames.peek()
      if (open) sink.progress(open.summary)
    },
    end(code, signal, pending) {
      const partial = pending && frames.push(sanitizeTerminal(pending, MAX_CHECK_LINE))
      if (partial) emit(partial, false)
      const final = frames.finish()
      if (final) emit(final, true)
      // Exit 0 means every check finished well; exit 1 means one failed or none were reported, and the CLI also
      // exits 1 on an error. Only a last frame with a check list and no refresh header tells those apart.
      if (last?.listed && !last.polling && (code === 0 || code === 1)) return completed(code)
      return { status: 'failed', reason: `origin exited (${signal ?? code}) before the checks finished` }
    }
  }
}

function collector(headLimit: number, tailLimit: number) {
  const head: string[] = []
  const tail: string[] = []
  let headBytes = 0
  let tailBytes = 0
  let start = 0
  let omitted = 0
  return {
    add(line: string) {
      const size = Buffer.byteLength(line) + 1
      if (tail.length === 0 && headBytes + size <= headLimit) {
        head.push(line)
        headBytes += size
        return
      }
      tail.push(line)
      tailBytes += size
      for (; tailBytes > tailLimit && start < tail.length; start += 1) {
        tailBytes -= Buffer.byteLength(tail[start] ?? '') + 1
        omitted += 1
      }
      if (start > 0 && start >= tail.length - start) {
        tail.splice(0, start)
        start = 0
      }
    },
    text: () => [...head, ...(omitted ? [`[... ${omitted} lines omitted ...]`] : []), ...tail.slice(start)].join('\n'),
    omitted: () => omitted
  }
}

// `value` is exactly what the evidence file holds, so the cut characters are there; `droppedLines` never reached it.
export function excerpt(value: string, droppedLines = 0) {
  if (value.length <= OUTPUT_HEAD + OUTPUT_TAIL) return value
  const omitted = value.length - OUTPUT_HEAD - OUTPUT_TAIL
  const lost = droppedLines ? `, which itself omits ${droppedLines} lines of the CLI output` : ''
  return `${value.slice(0, OUTPUT_HEAD)}\n[... ${omitted} characters omitted; they are in the evidence file${lost} ...]\n${value.slice(-OUTPUT_TAIL)}`
}

function statusSummary(output: string) {
  const lines = output.split('\n')
  const at = lines.lastIndexOf('Checks:')
  return at === -1 ? 'status read' : `status: ${summarizeChecks(lines.slice(at + 1))}`
}

export interface OriginRun {
  executable: string
  args: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
  signal: AbortSignal
  hardTimeoutMs: number
  target: OriginTarget
  watching: boolean
  evidence: Pick<EvidenceLog, 'append'>
  onProgress: (summary: string) => void
}
export interface OriginOutcome {
  exit: WatcherExit<OriginDone>
  summary?: string
  output?: string
  snapshotError?: string
}

const describe = (exit: WatcherExit<OriginDone>) =>
  exit.status === 'failed' ? [exit.reason, exit.stderr].filter(Boolean).join(': ') : exit.status

function runner(run: OriginRun) {
  const redactor = originRedactor(run.env)
  return (argv: string[], protocol: Protocol<OriginDone>, hardTimeoutMs: number) => {
    run.evidence.append(`# origin ${argv.join(' ')}`, true)
    return runWatcher({
      executable: run.executable,
      argv: [...run.args, ...argv],
      cwd: run.cwd,
      env: run.env,
      signal: run.signal,
      hardTimeoutMs,
      redact: redactor,
      protocol
    })
  }
}
type Exec = ReturnType<typeof runner>

async function readStatus(run: OriginRun, exec: Exec, hardTimeoutMs: number) {
  const lines = collector(STATUS_HEAD_LIMIT, STATUS_TAIL_LIMIT)
  const exit = await exec(
    originStatusArgv(run.target),
    {
      line: (line) => lines.add(sanitizeTerminal(line, MAX_CHECK_LINE)),
      end: (code, signal, pending) => {
        if (pending) lines.add(sanitizeTerminal(pending, MAX_CHECK_LINE))
        return code === 0 ? completed(0) : { status: 'failed', reason: `origin exited (${signal ?? code})` }
      }
    },
    hardTimeoutMs
  )
  const output = lines.text()
  run.evidence.append(output, true)
  return { exit, output, droppedLines: lines.omitted() }
}

async function watchChecks(run: OriginRun, exec: Exec) {
  let lastText = ''
  let summary = ''
  const progress = (next: string) => {
    if (next !== summary) run.onProgress(next)
    summary = next
  }
  const exit = await exec(
    originWatchArgv(run.target),
    checksProtocol({
      frame(frame, final) {
        if (final || frame.text !== lastText) run.evidence.append(frame.text, final)
        lastText = frame.text
        progress(frame.summary)
      },
      progress
    }),
    run.hardTimeoutMs
  )
  return { exit, summary }
}

const ORIGIN_UNSUPPORTED = [
  'stackPrs',
  'intervalSeconds',
  'sweepIntervalSeconds',
  'maxQueryErrors',
  'allowDraft'
] as const

export interface OriginWatchParams {
  mode?: 'single' | 'stack' | 'queued-stack' | undefined
  pr?: number | undefined
  owner?: string | undefined
  repo?: string | undefined
  stackPrs?: readonly number[] | undefined
  intervalSeconds?: number | undefined
  sweepIntervalSeconds?: number | undefined
  maxQueryErrors?: number | undefined
  allowDraft?: boolean | undefined
}

export function originWatchTarget(p: OriginWatchParams): OriginTarget {
  if (p.pr === undefined) fail('forge origin requires pr')
  const unsupported: string[] = ORIGIN_UNSUPPORTED.filter((name) => p[name] !== undefined)
  if (p.mode !== undefined && p.mode !== 'single') unsupported.push('mode')
  if (unsupported.length) fail(`forge origin does not support ${unsupported.join(', ')}`)
  return { pr: p.pr, repo: originRepo(p.owner, p.repo) }
}

export const originContinuationNote = (target: OriginTarget, evidence: string) =>
  `The Origin output for #${target.pr} is in ${evidence}. Read it, apply the babysit or shipping policy, and re-read live state with \`${['origin', 'pr', 'view', String(target.pr), '--checks', ...repoFlag(target)].join(' ')}\` before acting.`

export async function runOriginWatch(run: OriginRun): Promise<OriginOutcome> {
  const exec = runner(run)
  if (!run.watching) {
    const status = await readStatus(run, exec, run.hardTimeoutMs)
    return status.exit.status === 'completed'
      ? {
          exit: status.exit,
          summary: statusSummary(status.output),
          output: excerpt(status.output, status.droppedLines)
        }
      : { exit: status.exit }
  }
  const watched = await watchChecks(run, exec)
  if (watched.exit.status !== 'completed') return watched
  const snapshot = await readStatus(run, exec, SNAPSHOT_TIMEOUT_MS)
  if (snapshot.exit.status === 'completed')
    return { ...watched, output: excerpt(snapshot.output, snapshot.droppedLines) }
  // A cancelled snapshot means the caller stopped this watch, so the watch did not complete for them.
  if (snapshot.exit.status === 'cancelled') return { ...watched, exit: snapshot.exit }
  return { ...watched, snapshotError: describe(snapshot.exit) }
}
