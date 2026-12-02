import { sanitizeTerminal } from '../lib/text.ts'
import { isRecord, parseJson } from '../lib/validation.ts'
import { fail } from './support.ts'
import { type EvidenceLog, filteredEnv, type Protocol, redact, runWatcher, type WatcherExit } from './watch-process.ts'

const SUMMARY_LIMIT = 160
const FORCED_ENV: readonly (readonly [string, string])[] = [
  ['GH_PROMPT_DISABLED', '1'],
  ['GH_NO_UPDATE_NOTIFIER', '1'],
  ['NO_COLOR', '1']
]
const GITHUB_ENV_ALLOWLIST = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_HOST',
  'GH_CONFIG_DIR',
  'BUN_INSTALL'
] as const

const VERDICT_KINDS = new Set([
  'QUEUE',
  'STATUS',
  'WAITING',
  'ADVANCE',
  'RETRY',
  'READY',
  'COMPLETE',
  'BLOCKER',
  'TIMEOUT'
])

type Verdict = { kind: string; sequence: number; raw: Record<string, unknown> } & (
  | { terminal: false }
  | { terminal: true; exitCode: number }
)
type TerminalVerdict = Extract<Verdict, { terminal: true }>
export type GithubDone = { status: 'verdict'; verdict: TerminalVerdict }

export const githubEnv = (source: NodeJS.ProcessEnv = process.env) =>
  filteredEnv(GITHUB_ENV_ALLOWLIST, FORCED_ENV, source)

function parseVerdict(line: string): Verdict {
  const raw = parseJson(line, 'watcher verdict')
  if (
    !isRecord(raw) ||
    raw.schemaVersion !== 1 ||
    typeof raw.kind !== 'string' ||
    !VERDICT_KINDS.has(raw.kind) ||
    !Number.isInteger(raw.sequence) ||
    typeof raw.terminal !== 'boolean'
  )
    fail('Unexpected watcher verdict shape')
  const common = { kind: raw.kind, sequence: Number(raw.sequence), raw }
  if (!raw.terminal) return { ...common, terminal: false }
  if (!Number.isInteger(raw.exitCode)) fail('Terminal verdict has no exit code')
  return { ...common, terminal: true, exitCode: Number(raw.exitCode) }
}

const prNumber = (value: unknown) =>
  isRecord(value) && typeof value.number === 'number' ? `#${value.number}` : undefined

function summarize({ kind, raw }: Verdict) {
  const detail = [
    prNumber(raw.frontier),
    isRecord(raw.blocker) && typeof raw.blocker.kind === 'string' ? raw.blocker.kind : undefined,
    Array.isArray(raw.rows) ? `${raw.rows.length} PRs` : undefined,
    Array.isArray(raw.queue) ? `${raw.queue.length} queued` : undefined,
    typeof raw.remaining === 'number' ? `${raw.remaining} left` : undefined,
    typeof raw.consecutiveFailures === 'number' ? `${raw.consecutiveFailures} query errors` : undefined
  ].filter((part) => part !== undefined)
  return sanitizeTerminal(detail.length ? `${kind} ${detail.join(', ')}` : kind, SUMMARY_LIMIT)
}

function verdictProtocol(onVerdict: (verdict: Verdict, line: string) => void): Protocol<GithubDone> {
  let terminal: TerminalVerdict | undefined
  return {
    line(line) {
      if (!line.trim()) return
      if (terminal) fail('Output after the terminal verdict')
      const verdict = parseVerdict(line)
      onVerdict(verdict, line)
      if (verdict.terminal) terminal = verdict
    },
    end(code, signal, pending) {
      if (pending.length) return { status: 'failed', reason: 'incomplete verdict line' }
      if (!terminal)
        return { status: 'failed', reason: `watcher exited (${signal ?? code}) without a terminal verdict` }
      if (terminal.exitCode !== code)
        return { status: 'failed', reason: `watcher exited ${code} after verdict ${terminal.exitCode}` }
      return { status: 'verdict', verdict: terminal }
    }
  }
}

export interface GithubWatchRun {
  executable: string
  args: readonly string[]
  argv: readonly string[]
  cwd: string
  signal: AbortSignal
  hardTimeoutMs: number
  evidence: EvidenceLog
  onProgress: (summary: string) => void
}

export interface GithubWatchParams {
  mode?: 'single' | 'stack' | 'queued-stack' | undefined
  pr?: number | undefined
  stackPrs?: readonly number[] | undefined
  owner?: string | undefined
  repo?: string | undefined
  statusOnly?: boolean | undefined
  intervalSeconds?: number | undefined
  sweepIntervalSeconds?: number | undefined
  timeoutSeconds?: number | undefined
  maxQueryErrors?: number | undefined
  allowDraft?: boolean | undefined
}

export function githubWatchArgv(p: GithubWatchParams) {
  const mode = p.mode ?? 'single'
  if (p.stackPrs && mode !== 'queued-stack') fail('stackPrs requires mode queued-stack')
  return {
    mode,
    argv: [
      ...(p.owner ? [`--owner=${p.owner}`] : []),
      ...(p.repo ? [`--repo=${p.repo}`] : []),
      ...(p.pr ? [`--pr=${p.pr}`] : []),
      ...(mode === 'stack' ? ['--stack'] : []),
      ...(mode === 'queued-stack' ? ['--queued-stack'] : []),
      ...(p.stackPrs ? [`--stack-prs=${p.stackPrs.join(',')}`] : []),
      ...(p.intervalSeconds ? [`--interval=${p.intervalSeconds}`] : []),
      ...(p.sweepIntervalSeconds ? [`--sweep-interval=${p.sweepIntervalSeconds}`] : []),
      ...(p.timeoutSeconds && !p.statusOnly ? [`--timeout=${p.timeoutSeconds}`] : []),
      ...(p.maxQueryErrors ? [`--max-query-errors=${p.maxQueryErrors}`] : []),
      ...(p.allowDraft ? ['--allow-draft'] : []),
      ...(p.statusOnly ? ['--status-only'] : [])
    ]
  }
}

export const githubContinuationNote = (evidence: string) =>
  `Verdict lines and status are in ${evidence}. Read the terminal verdict there, apply the babysit or shipping policy to it, and re-read live PR state before acting.`

export function runGithubWatch(run: GithubWatchRun): Promise<WatcherExit<GithubDone>> {
  return runWatcher({
    executable: run.executable,
    argv: [...run.args, ...run.argv],
    cwd: run.cwd,
    env: githubEnv(),
    signal: run.signal,
    hardTimeoutMs: run.hardTimeoutMs,
    redact,
    protocol: verdictProtocol((verdict, line) => {
      run.evidence.append(line, verdict.terminal)
      run.onProgress(summarize(verdict))
    })
  })
}
