import { describe, expect, it } from 'vitest'
import { renderJson, renderPretty, renderStatusTable } from '../../../src/skills/poteto-mode/scripts/watch-pr/render.ts'
import type * as T from '../../../src/skills/poteto-mode/scripts/watch-pr/types.ts'
import { parsePrNumber } from '../../../src/skills/poteto-mode/scripts/watch-pr/types.ts'

const firstPrNumber = 1
const secondPrNumber = 2
const longBodyLength = 200
const truncatedBodyLength = 180
const conflictMergeCellCount = 3
const conflictingMergeable: T.PullRequestFacts['mergeable'] = 'CONFLICTING'
const dirtyState: T.MergeStateStatus = 'DIRTY'
const blockedState: T.MergeStateStatus = 'BLOCKED'
const failureRollup: T.RollupState = 'FAILURE'
const approvedDecision: T.ReviewDecision = 'APPROVED'
const envelope = {
  schemaVersion: 1,
  sequence: 1,
  observedAt: '2026-07-26T00:00:00.000Z'
} as const

const context = (number: number): T.PrContext => ({
  owner: 'owner',
  repo: 'repo',
  number: parsePrNumber(number)
})
const passed = (name = 'ci'): T.Check => ({
  kind: 'passed',
  name,
  reportedState: 'SUCCESS',
  description: '',
  link: '',
  workflow: ''
})
const pending = (name = 'ci'): T.PendingCheck => ({
  kind: 'pending',
  name,
  reportedState: 'PENDING',
  description: '',
  link: '',
  workflow: ''
})
const failed = (name = 'ci'): T.FailedCheck => ({
  kind: 'failed',
  name,
  reportedState: 'FAILURE',
  description: '',
  link: '',
  workflow: ''
})
const allowedMerge: T.GitHubMergeAllowed = {
  kind: 'allowed',
  basis: 'merge-state',
  mergeStateStatus: 'CLEAN',
  headRollupState: 'SUCCESS'
}
const refusedMerge: T.GitHubMergeRefusal = {
  kind: 'refused',
  mergeStateStatus: 'BLOCKED',
  headRollupState: 'FAILURE'
}
const ciClean: T.CiClean = {
  kind: 'ci-clean',
  source: 'gh-pr-checks',
  all: [passed()],
  failed: [],
  pending: [],
  hadPreviousPassingCi: false,
  github: allowedMerge
}
const ciPending: T.CiPending = {
  kind: 'ci-pending',
  source: 'gh-pr-checks',
  all: [pending()],
  failed: [],
  pending: [pending()],
  hadPreviousPassingCi: false
}
const ciFailing: T.CiFailing = {
  kind: 'ci-failing',
  source: 'gh-pr-checks',
  all: [failed()],
  failed: [failed()],
  pending: [],
  hadPreviousPassingCi: false,
  github: refusedMerge
}
const ciRejected: T.CiGithubRejected = {
  kind: 'ci-github-rejected',
  source: 'graphql-rollup',
  all: [failed('gate')],
  failed: [],
  pending: [],
  hadPreviousPassingCi: true,
  github: refusedMerge
}
const factDefaults = {
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED',
  headRefOid: 'head',
  headRefName: 'feature',
  baseRefName: 'main',
  state: 'OPEN',
  mergedAt: null,
  isDraft: false
} satisfies Omit<T.PullRequestFacts, 'context'>
const facts = (overrides: Partial<Omit<T.PullRequestFacts, 'context'>> = {}): T.PullRequestFacts => ({
  ...factDefaults,
  ...overrides,
  context: context(firstPrNumber)
})
const reviewComment: T.ReviewComment = {
  authorLogin: 'bugbot',
  body: 'please fix\nsecond line',
  path: 'a.ts',
  line: 4,
  createdAt: 'now'
}
const thread = (overrides: Partial<T.ReviewThread> = {}): T.ReviewThread => ({
  id: 'thread-1',
  firstComment: reviewComment,
  isBugbot: true,
  bugbotReviewPasses: 1,
  ...overrides
})
const commentlessThread: T.ReviewThread = { ...thread(), firstComment: null }
function openRow(args: {
  readonly ci: T.CiState
  readonly threads?: readonly T.ReviewThread[]
  readonly reviewAutomationRunning?: boolean
  readonly facts?: Partial<Omit<T.PullRequestFacts, 'context'>>
}): T.PrSnapshot {
  const rowContext = context(firstPrNumber)
  return {
    kind: 'open',
    context: rowContext,
    facts: { ...factDefaults, ...args.facts, context: rowContext },
    threads: args.threads ?? [],
    ci: args.ci,
    reviewAutomationRunning: args.reviewAutomationRunning ?? false
  }
}
const mergedRow: T.PrSnapshot = {
  kind: 'merged',
  context: context(firstPrNumber),
  facts: facts({ state: 'MERGED', mergedAt: 'now' })
}
const closedRow: T.PrSnapshot = {
  kind: 'closed',
  context: context(firstPrNumber),
  facts: facts({ state: 'CLOSED' })
}
const readyPr: T.ReadyPr = {
  kind: 'ready-pr',
  context: context(firstPrNumber),
  proof: {
    mergeability: 'clear',
    threads: [],
    ci: ciClean,
    gate: { state: 'OPEN', reviewDecision: 'APPROVED', draft: 'not-draft' }
  }
}
const draftAllowedPr: T.ReadyPr = {
  ...readyPr,
  proof: { ...readyPr.proof, gate: { ...readyPr.proof.gate, draft: 'draft-allowed' } }
}
const queue: T.NonEmpty<T.PrContext> = [context(firstPrNumber), context(secondPrNumber)]
const mergedPrs: T.NonEmpty<T.MergedPr> = [
  { kind: 'merged-pr', context: context(firstPrNumber), mergedAt: 'now' },
  { kind: 'merged-pr', context: context(secondPrNumber), mergedAt: 'now' }
]
const conflictBlocker: T.MergeBlocker = {
  kind: 'merge-conflicts',
  pr: context(firstPrNumber),
  facts: facts({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })
}

interface PrettyCase {
  readonly name: string
  readonly verdict: T.WatcherVerdict
  readonly expected: readonly string[]
}

const progressCases: readonly PrettyCase[] = [
  {
    name: 'a captured queue',
    verdict: { ...envelope, mode: 'queued-stack', kind: 'QUEUE', terminal: false, queue },
    expected: ['QUEUE: captured 2 PRs bottom-to-top: #1,#2']
  },
  {
    name: 'a status table',
    verdict: {
      ...envelope,
      mode: 'stack',
      kind: 'STATUS',
      terminal: false,
      reason: 'whole-stack-sweep',
      rows: [openRow({ ci: ciClean })]
    },
    expected: ['| PR | CI | Review | Merge |', '| ✅ | ✅ | ✅ |']
  },
  {
    name: 'one pending check',
    verdict: {
      ...envelope,
      mode: 'single',
      kind: 'WAITING',
      terminal: false,
      frontier: context(firstPrNumber),
      reason: { kind: 'pending-checks', pending: [pending('build')] }
    },
    expected: ['WAITING: frontier=#1; 1 check pending']
  },
  {
    name: 'several pending checks',
    verdict: {
      ...envelope,
      mode: 'single',
      kind: 'WAITING',
      terminal: false,
      frontier: context(firstPrNumber),
      reason: { kind: 'pending-checks', pending: [pending('build'), pending('test')] }
    },
    expected: ['WAITING: frontier=#1; 2 checks pending']
  },
  {
    name: 'one unmerged merge-queue PR',
    verdict: {
      ...envelope,
      mode: 'queued-stack',
      kind: 'WAITING',
      terminal: false,
      frontier: context(firstPrNumber),
      reason: { kind: 'merge-queue', unmergedCount: 1 }
    },
    expected: ['waiting for merge queue (1 PR unmerged)']
  },
  {
    name: 'several unmerged merge-queue PRs',
    verdict: {
      ...envelope,
      mode: 'queued-stack',
      kind: 'WAITING',
      terminal: false,
      frontier: context(firstPrNumber),
      reason: { kind: 'merge-queue', unmergedCount: 2 }
    },
    expected: ['waiting for merge queue (2 PRs unmerged)']
  },
  {
    name: 'an advance',
    verdict: {
      ...envelope,
      mode: 'queued-stack',
      kind: 'ADVANCE',
      terminal: false,
      merged: context(firstPrNumber),
      frontier: context(secondPrNumber),
      remaining: 1
    },
    expected: ['ADVANCE: merged #1; next=#2; remaining=1']
  },
  {
    name: 'a retry',
    verdict: {
      ...envelope,
      mode: 'single',
      kind: 'RETRY',
      terminal: false,
      failure: { kind: 'command-exit', retryable: true, code: 1, detail: 'rate limited' },
      consecutiveFailures: 1,
      retryInSeconds: 60
    },
    expected: ['RETRY: GitHub status query failed; retrying in 60s', 'detail=rate limited']
  }
]

const blockerCases: readonly PrettyCase[] = [
  {
    name: 'merge conflicts',
    verdict: {
      ...envelope,
      mode: 'single',
      kind: 'BLOCKER',
      terminal: true,
      exitCode: 2,
      blocker: conflictBlocker
    },
    expected: [
      'BLOCKER: merge-conflicts',
      'pr=1',
      `mergeable=${conflictingMergeable}`,
      `mergeStateStatus=${dirtyState}`,
      'action=resolve merge conflicts before waiting for CI'
    ]
  },
  {
    name: 'review threads',
    verdict: {
      ...envelope,
      mode: 'single',
      kind: 'BLOCKER',
      terminal: true,
      exitCode: 3,
      blocker: { kind: 'review-threads', pr: context(firstPrNumber), threads: [thread()] }
    },
    expected: [
      'BLOCKER: review-threads',
      'unresolved=1',
      'thread-1 a.ts 4 bugbot isBugBot=true bugbotReviewPasses=1 please fix'
    ]
  },
  {
    name: 'failing checks',
    verdict: {
      ...envelope,
      mode: 'single',
      kind: 'BLOCKER',
      terminal: true,
      exitCode: 4,
      blocker: { kind: 'failing-checks', pr: context(firstPrNumber), ci: ciFailing }
    },
    expected: ['BLOCKER: failing-checks', 'failed=1', 'ci FAILURE']
  },
  {
    name: 'GitHub-rejected checks',
    verdict: {
      ...envelope,
      mode: 'single',
      kind: 'BLOCKER',
      terminal: true,
      exitCode: 4,
      blocker: { kind: 'failing-checks', pr: context(firstPrNumber), ci: ciRejected }
    },
    expected: ['failed=0', `mergeStateStatus=${blockedState}`, `headRollupState=${failureRollup}`]
  },
  {
    name: 'a closed merge gate',
    verdict: {
      ...envelope,
      mode: 'queued-stack',
      kind: 'BLOCKER',
      terminal: true,
      exitCode: 6,
      blocker: { kind: 'merge-gate', pr: context(firstPrNumber), reason: 'closed-without-merge' }
    },
    expected: ['BLOCKER: closed-without-merge', 'action=restore or remove the closed PR from the queued stack']
  },
  {
    name: 'a draft merge gate',
    verdict: {
      ...envelope,
      mode: 'queued-stack',
      kind: 'BLOCKER',
      terminal: true,
      exitCode: 6,
      blocker: { kind: 'merge-gate', pr: context(firstPrNumber), reason: 'draft-pr' }
    },
    expected: ['action=mark the PR ready for review before waiting for the merge queue']
  },
  {
    name: 'a changes-requested merge gate',
    verdict: {
      ...envelope,
      mode: 'queued-stack',
      kind: 'BLOCKER',
      terminal: true,
      exitCode: 6,
      blocker: { kind: 'merge-gate', pr: context(firstPrNumber), reason: 'changes-requested' }
    },
    expected: ['action=resolve the changes-requested review before waiting for the merge queue']
  },
  {
    name: 'a status-query blocker',
    verdict: {
      ...envelope,
      mode: 'single',
      kind: 'BLOCKER',
      terminal: true,
      exitCode: 7,
      blocker: {
        kind: 'status-query',
        failures: 2,
        failure: { kind: 'json-parse', retryable: true, detail: 'bad JSON' }
      }
    },
    expected: ['BLOCKER: status-query', 'failures=2', 'detail=bad JSON']
  }
]

const terminalCases: readonly PrettyCase[] = [
  {
    name: 'a ready single PR',
    verdict: {
      ...envelope,
      mode: 'single',
      kind: 'READY',
      terminal: true,
      exitCode: 0,
      scope: { kind: 'single', pr: readyPr }
    },
    expected: [
      'READY: no merge conflicts',
      'mergeStateStatus=CLEAN',
      `reviewDecision=${approvedDecision}`,
      'isDraft=false'
    ]
  },
  {
    name: 'a ready draft PR',
    verdict: {
      ...envelope,
      mode: 'single',
      kind: 'READY',
      terminal: true,
      exitCode: 0,
      scope: { kind: 'single', pr: draftAllowedPr }
    },
    expected: ['isDraft=true', 'note=draft allowed (--allow-draft); leave draft']
  },
  {
    name: 'a ready stack',
    verdict: {
      ...envelope,
      mode: 'stack',
      kind: 'READY',
      terminal: true,
      exitCode: 0,
      scope: { kind: 'stack', prs: [readyPr] }
    },
    expected: ['READY: no merge conflicts, no unresolved review threads, no failing or pending checks\n']
  },
  {
    name: 'a complete stack',
    verdict: {
      ...envelope,
      mode: 'queued-stack',
      kind: 'COMPLETE',
      terminal: true,
      exitCode: 0,
      queue,
      merged: mergedPrs
    },
    expected: ['COMPLETE: queued stack merged (2 PRs)']
  },
  {
    name: 'a complete single-PR stack',
    verdict: {
      ...envelope,
      mode: 'queued-stack',
      kind: 'COMPLETE',
      terminal: true,
      exitCode: 0,
      queue: [context(firstPrNumber)],
      merged: [{ kind: 'merged-pr', context: context(firstPrNumber), mergedAt: 'now' }]
    },
    expected: ['COMPLETE: queued stack merged (1 PR)']
  },
  {
    name: 'a pending-check timeout',
    verdict: {
      ...envelope,
      mode: 'single',
      kind: 'TIMEOUT',
      terminal: true,
      exitCode: 5,
      reason: { kind: 'pending-checks', pending: [pending()] }
    },
    expected: ['TIMEOUT: checks still pending']
  },
  {
    name: 'a status-unavailable timeout',
    verdict: {
      ...envelope,
      mode: 'single',
      kind: 'TIMEOUT',
      terminal: true,
      exitCode: 5,
      reason: {
        kind: 'status-unavailable',
        failure: { kind: 'missing-key', retryable: true, detail: 'gone' }
      }
    },
    expected: ['TIMEOUT: GitHub status remained unavailable']
  },
  {
    name: 'a one-PR queued timeout',
    verdict: {
      ...envelope,
      mode: 'queued-stack',
      kind: 'TIMEOUT',
      terminal: true,
      exitCode: 5,
      reason: { kind: 'queued-stack', frontier: context(firstPrNumber), unmergedCount: 1 }
    },
    expected: ['TIMEOUT: queued stack still has 1 PR unmerged; frontier=#1']
  },
  {
    name: 'a several-PR queued timeout',
    verdict: {
      ...envelope,
      mode: 'queued-stack',
      kind: 'TIMEOUT',
      terminal: true,
      exitCode: 5,
      reason: { kind: 'queued-stack', frontier: context(firstPrNumber), unmergedCount: 2 }
    },
    expected: ['TIMEOUT: queued stack still has 2 PRs unmerged; frontier=#1']
  }
]

describe('JSON rendering', () => {
  it('serializes only the verdict with a trailing newline', () => {
    const verdict: T.WatcherVerdict = {
      ...envelope,
      mode: 'single',
      kind: 'READY',
      terminal: true,
      exitCode: 0,
      scope: { kind: 'single', pr: readyPr }
    }
    const rendered = renderJson(verdict)
    expect(rendered.endsWith('\n')).toBe(true)
    expect(JSON.parse(rendered)).toEqual(verdict)
  })
})

describe('status table cells', () => {
  it('marks merged and closed rows without cell detail', () => {
    const table = renderStatusTable([mergedRow, closedRow])
    expect(table).toContain('| \u2014 | \u2014 | ✅ merged |')
    expect(table).toContain('| \u2014 | \u2014 | ❌ closed |')
  })

  it('renders clean, pending, failing, and GitHub-rejected CI cells', () => {
    const table = renderStatusTable([
      openRow({ ci: ciClean }),
      openRow({ ci: ciPending }),
      openRow({ ci: { ...ciPending, hadPreviousPassingCi: true } }),
      openRow({ ci: ciFailing }),
      openRow({ ci: { ...ciFailing, pending: [pending()], hadPreviousPassingCi: true } }),
      openRow({ ci: ciRejected })
    ])
    expect(table).toContain('| ⏳ 1 pending |')
    expect(table).toContain('| ⏳ 1 pending, was ✅ |')
    expect(table).toContain('| ❌ 1 failed |')
    expect(table).toContain('| ❌ 1 failed, 1 pending, was ✅ |')
    expect(table).toContain('| ❌ GitHub reports failing checks, was ✅ |')
  })

  it('renders review automation and unresolved thread cells', () => {
    const table = renderStatusTable([
      openRow({ ci: ciClean, reviewAutomationRunning: true, threads: [thread()] }),
      openRow({ ci: ciClean, reviewAutomationRunning: true }),
      openRow({ ci: ciClean, threads: [thread()] })
    ])
    expect(table).toContain('| 🤖 running, 1 open |')
    expect(table).toContain('| 🤖 running |')
    expect(table).toContain('| 📝 1 open |')
  })

  it('renders draft, changes-requested, conflict, and clear merge cells', () => {
    const table = renderStatusTable([
      openRow({ ci: ciClean, facts: { isDraft: true } }),
      openRow({ ci: ciClean, facts: { reviewDecision: 'CHANGES_REQUESTED' } }),
      openRow({ ci: ciClean, facts: { mergeable: 'CONFLICTING' } }),
      openRow({ ci: ciClean, facts: { mergeStateStatus: 'DIRTY' } }),
      openRow({ ci: ciClean, facts: { mergeStateStatus: 'CONFLICTING' } }),
      openRow({ ci: ciClean })
    ])
    expect(table).toContain('| ⏸ draft |')
    expect(table).toContain('| ⚠️ changes requested |')
    expect(table.match(/\| ⚠️ conflict \|/g)).toHaveLength(conflictMergeCellCount)
    expect(table).toContain('| ✅ | ✅ | ✅ |')
  })
})

describe('pretty progress verdicts', () => {
  for (const testCase of progressCases)
    it(`renders ${testCase.name}`, () => {
      const rendered = renderPretty(testCase.verdict)
      for (const fragment of testCase.expected) expect(rendered).toContain(fragment)
    })
})

describe('pretty blockers', () => {
  for (const testCase of blockerCases)
    it(`renders ${testCase.name}`, () => {
      const rendered = renderPretty(testCase.verdict)
      for (const fragment of testCase.expected) expect(rendered).toContain(fragment)
    })

  it('renders empty and long review thread comments', () => {
    const rendered = renderPretty({
      ...envelope,
      mode: 'single',
      kind: 'BLOCKER',
      terminal: true,
      exitCode: 3,
      blocker: {
        kind: 'review-threads',
        pr: context(firstPrNumber),
        threads: [commentlessThread, thread({ firstComment: { ...reviewComment, body: 'x'.repeat(longBodyLength) } })]
      }
    })
    expect(rendered).toContain('thread-1 None None None isBugBot=true bugbotReviewPasses=1')
    expect(rendered).toContain('x'.repeat(truncatedBodyLength))
    expect(rendered).not.toContain('x'.repeat(truncatedBodyLength + 1))
  })
})

describe('pretty terminal verdicts', () => {
  for (const testCase of terminalCases)
    it(`renders ${testCase.name}`, () => {
      const rendered = renderPretty(testCase.verdict)
      for (const fragment of testCase.expected) expect(rendered).toContain(fragment)
    })
})
