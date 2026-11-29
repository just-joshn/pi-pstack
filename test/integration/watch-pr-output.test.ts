import { expect, test } from 'vitest'
import { renderJson, renderPretty } from '../../src/skills/poteto-mode/scripts/watch-pr/render.ts'
import {
  type Check,
  type CiClean,
  type PullRequestFacts,
  parsePrNumber,
  type WatcherVerdict
} from '../../src/skills/poteto-mode/scripts/watch-pr/types.ts'

const prNumber = 42
const nextPrNumber = 43
const conflictingMergeable = 'CONFLICTING'
const approvedReview = 'APPROVED'
const renderLines = (...lines: readonly string[]): string => `${lines.join('\n')}\n`

const pr = { owner: 'acme', repo: 'widgets', number: parsePrNumber(prNumber) }
const next = { ...pr, number: parsePrNumber(nextPrNumber) }
const facts: PullRequestFacts = {
  context: pr,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED',
  headRefOid: 'abc',
  headRefName: 'feature',
  baseRefName: 'main',
  state: 'OPEN',
  mergedAt: null,
  isDraft: false
}
const passed: Extract<Check, { kind: 'passed' }> = {
  kind: 'passed',
  name: 'build',
  reportedState: 'SUCCESS',
  description: 'ok',
  link: 'https://ci/build',
  workflow: 'CI'
}
const pending: Extract<Check, { kind: 'pending' }> = {
  ...passed,
  kind: 'pending',
  name: 'test',
  reportedState: 'PENDING'
}
const failed: Extract<Check, { kind: 'failed' }> = {
  ...passed,
  kind: 'failed',
  name: 'test',
  reportedState: 'FAILURE',
  description: 'tests failed',
  link: 'https://ci/test'
}
const github = {
  kind: 'allowed',
  basis: 'merge-state',
  mergeStateStatus: 'CLEAN',
  headRollupState: 'SUCCESS'
} as const
const clean: CiClean = {
  kind: 'ci-clean',
  source: 'gh-pr-checks',
  all: [passed],
  failed: [],
  pending: [],
  hadPreviousPassingCi: false,
  github
}
const failure = { kind: 'checks-unavailable', retryable: true, detail: 'API unavailable' } as const
const thread = {
  id: 'thread-1',
  isBugbot: true,
  bugbotReviewPasses: 2,
  firstComment: {
    authorLogin: 'reviewer',
    body: 'Fix the race\nmore detail',
    path: 'src/a.ts',
    line: 17,
    createdAt: '2025-01-01T00:00:00Z'
  }
} as const
const base = { schemaVersion: 1, sequence: 3, observedAt: '2025-01-01T00:00:00Z' } as const
const statusVerdict: WatcherVerdict = {
  ...base,
  kind: 'STATUS',
  mode: 'stack',
  terminal: false,
  reason: 'poll',
  rows: [
    {
      kind: 'open',
      context: pr,
      facts,
      threads: [thread],
      reviewAutomationRunning: true,
      ci: {
        kind: 'ci-failing',
        source: 'gh-pr-checks',
        all: [failed, pending],
        failed: [failed],
        pending: [pending],
        hadPreviousPassingCi: true,
        github
      }
    },
    { kind: 'merged', context: next, facts: { ...facts, context: next, state: 'MERGED' } }
  ]
}
const blockerCases: ReadonlyArray<readonly [WatcherVerdict, string]> = [
  [
    {
      ...base,
      kind: 'BLOCKER',
      mode: 'single',
      terminal: true,
      exitCode: 2,
      blocker: {
        kind: 'merge-conflicts',
        pr,
        facts: { ...facts, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }
      }
    },
    renderLines(
      'BLOCKER: merge-conflicts',
      'pr=42',
      `mergeable=${conflictingMergeable}`,
      'mergeStateStatus=DIRTY',
      'action=resolve merge conflicts before waiting for CI'
    )
  ],
  [
    {
      ...base,
      kind: 'BLOCKER',
      mode: 'stack',
      terminal: true,
      exitCode: 3,
      blocker: { kind: 'review-threads', pr, threads: [thread] }
    },
    renderLines(
      'BLOCKER: review-threads',
      'pr=42',
      'unresolved=1',
      'thread-1 src/a.ts 17 reviewer isBugBot=true bugbotReviewPasses=2 Fix the race'
    )
  ],
  [
    {
      ...base,
      kind: 'BLOCKER',
      mode: 'single',
      terminal: true,
      exitCode: 4,
      blocker: {
        kind: 'failing-checks',
        pr,
        ci: {
          kind: 'ci-failing',
          source: 'gh-pr-checks',
          all: [failed],
          failed: [failed],
          pending: [],
          hadPreviousPassingCi: false,
          github
        }
      }
    },
    renderLines('BLOCKER: failing-checks', 'pr=42', 'failed=1', 'test FAILURE tests failed https://ci/test')
  ],
  [
    {
      ...base,
      kind: 'BLOCKER',
      mode: 'queued-stack',
      terminal: true,
      exitCode: 6,
      blocker: { kind: 'merge-gate', pr, reason: 'draft-pr' }
    },
    renderLines('BLOCKER: draft-pr', 'pr=42', 'action=mark the PR ready for review before waiting for the merge queue')
  ],
  [
    {
      ...base,
      kind: 'BLOCKER',
      mode: 'single',
      terminal: true,
      exitCode: 7,
      blocker: { kind: 'status-query', failures: 3, failure }
    },
    renderLines(
      'BLOCKER: status-query',
      'failures=3',
      'detail=API unavailable',
      'action=verify current PR context, GitHub authentication, and API availability, then rearm'
    )
  ]
]
const progressCases: ReadonlyArray<readonly [WatcherVerdict, string]> = [
  [
    { ...base, kind: 'QUEUE', mode: 'queued-stack', terminal: false, queue: [pr, next] },
    'QUEUE: captured 2 PRs bottom-to-top: #42,#43\n'
  ],
  [
    {
      ...base,
      kind: 'WAITING',
      mode: 'single',
      terminal: false,
      frontier: pr,
      reason: { kind: 'pending-checks', pending: [pending] }
    },
    'WAITING: frontier=#42; 1 check pending\n'
  ],
  [
    {
      ...base,
      kind: 'WAITING',
      mode: 'queued-stack',
      terminal: false,
      frontier: next,
      reason: { kind: 'merge-queue', unmergedCount: 2 }
    },
    'WAITING: frontier=#43 is blocker-free; waiting for merge queue (2 PRs unmerged)\n'
  ],
  [
    {
      ...base,
      kind: 'ADVANCE',
      mode: 'queued-stack',
      terminal: false,
      merged: pr,
      frontier: next,
      remaining: 1
    },
    'ADVANCE: merged #42; next=#43; remaining=1\n'
  ],
  [
    {
      ...base,
      kind: 'RETRY',
      mode: 'single',
      terminal: false,
      failure,
      consecutiveFailures: 1,
      retryInSeconds: 10
    },
    renderLines('RETRY: GitHub status query failed; retrying in 10s', 'detail=API unavailable')
  ],
  [
    {
      ...base,
      kind: 'READY',
      mode: 'single',
      terminal: true,
      exitCode: 0,
      scope: {
        kind: 'single',
        pr: {
          kind: 'ready-pr',
          context: pr,
          proof: {
            mergeability: 'clear',
            threads: [],
            ci: clean,
            gate: { state: 'OPEN', reviewDecision: 'APPROVED', draft: 'draft-allowed' }
          }
        }
      }
    },
    renderLines(
      'READY: no merge conflicts, no unresolved review threads, no failing or pending checks',
      'mergeStateStatus=CLEAN',
      `reviewDecision=${approvedReview}`,
      'isDraft=true',
      'note=draft allowed (--allow-draft); leave draft — do not mark ready'
    )
  ],
  [
    {
      ...base,
      kind: 'TIMEOUT',
      mode: 'queued-stack',
      terminal: true,
      exitCode: 5,
      reason: { kind: 'queued-stack', frontier: next, unmergedCount: 1 }
    },
    `TIMEOUT: queued stack still has 1 PR unmerged; frontier=#${nextPrNumber}\n`
  ],
  [
    {
      ...base,
      kind: 'COMPLETE',
      mode: 'queued-stack',
      terminal: true,
      exitCode: 0,
      queue: [pr],
      merged: [{ kind: 'merged-pr', context: pr, mergedAt: null }]
    },
    'COMPLETE: queued stack merged (1 PR)\n'
  ]
]
const statusQueryBlocker: WatcherVerdict = {
  ...base,
  kind: 'BLOCKER',
  mode: 'single',
  terminal: true,
  exitCode: 7,
  blocker: { kind: 'status-query', failures: 3, failure }
}

test('renders a status table with CI, review and merge state for each PR', () => {
  expect(renderPretty(statusVerdict)).toBe(
    renderLines(
      '| PR | CI | Review | Merge |',
      '| --- | --- | --- | --- |',
      '| [#42](https://github.com/acme/widgets/pull/42) | ❌ 1 failed, 1 pending, was ✅ | 🤖 running, 1 open | ✅ |',
      '| [#43](https://github.com/acme/widgets/pull/43) | — | — | ✅ merged |'
    )
  )
})

test('renders actionable blockers without losing their details', () => {
  for (const [verdict, expected] of blockerCases) expect(renderPretty(verdict)).toBe(expected)
})

test('reports progress and terminal outcomes', () => {
  for (const [verdict, expected] of progressCases) expect(renderPretty(verdict)).toBe(expected)
})

test('emits one newline-delimited JSON object with the complete event', () => {
  const output = renderJson(statusQueryBlocker)
  expect(output.endsWith('\n')).toBe(true)
  expect(output.trim().split('\n')).toHaveLength(1)
  expect(JSON.parse(output)).toEqual({
    schemaVersion: 1,
    sequence: 3,
    observedAt: '2025-01-01T00:00:00Z',
    kind: 'BLOCKER',
    mode: 'single',
    terminal: true,
    exitCode: 7,
    blocker: {
      kind: 'status-query',
      failures: 3,
      failure: { kind: 'checks-unavailable', retryable: true, detail: 'API unavailable' }
    }
  })
})
