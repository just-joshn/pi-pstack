import { describe, expect, it } from 'vitest'
import { failedCheck, fakeReader, passingCheck, pendingCheck } from './fakes.test-helper.ts'
import { WatcherQueryError } from '../../../src/skills/poteto-mode/scripts/watch-pr/github.ts'
import {
  applyQueueSnapshot,
  assessGitHubMerge,
  classifyPr,
  createQueueState,
  evaluateQueue,
  planQueue,
  queryBackoffSeconds,
  readSnapshot,
  runQueued,
  runSimple,
  selectTierMajorStackDecision
} from '../../../src/skills/poteto-mode/scripts/watch-pr/policy.ts'
import type { WatchClock } from '../../../src/skills/poteto-mode/scripts/watch-pr/policy.ts'
import type {
  GitHubReader,
  NonEmpty,
  PollingOptions,
  PrContext,
  ProgressVerdict,
  PullRequestFacts,
  RollupState
} from '../../../src/skills/poteto-mode/scripts/watch-pr/types.ts'
import { parsePrNumber } from '../../../src/skills/poteto-mode/scripts/watch-pr/types.ts'

const context = (number: number): PrContext => ({
  owner: 'owner',
  repo: 'repo',
  number: parsePrNumber(number)
})
const options = {
  interval: 10,
  sweepInterval: 300,
  timeout: 0,
  maxQueryErrors: 5,
  allowDraft: false
} satisfies PollingOptions

const firstSnapshotPr = 3
const failedSnapshotPr = 4
const mergedRowPr = 5
const conflictingUpstackPr = 11
const draftPrNumber = 12
const queueBottomPr = 20
const queueMiddlePr = 21
const queueTopPr = 22
const sweepFirstPr = 30
const sweepSecondPr = 31
const advancingFrontierPr = 40
const advanceNextPr = 41
const deduplicatedWaitPr = 50
const secondSnapshotSeconds = 5
const sweepIntervalSeconds = 300
const nextSweepAtSeconds = 305
const retryFloorSeconds = 60
const retrySecondAttemptSeconds = 120
const retryCapSeconds = 300
const retryCapFailures = 4
const deadlineSeconds = 5
const advanceTimelineWindow = 5

describe('readiness truth table', () => {
  it('covers every specified row and every UNKNOWN rollup value', () => {
    const cases: readonly [PullRequestFacts['mergeStateStatus'], RollupState, 'allowed' | 'refused'][] = [
      ['BLOCKED', 'FAILURE', 'refused'],
      ['BLOCKED', 'ERROR', 'refused'],
      ['BLOCKED', 'PENDING', 'allowed'],
      ['UNSTABLE', 'FAILURE', 'allowed'],
      ['UNKNOWN', 'ERROR', 'allowed'],
      ['UNKNOWN', 'EXPECTED', 'allowed'],
      ['UNKNOWN', 'FAILURE', 'allowed'],
      ['UNKNOWN', 'PENDING', 'allowed'],
      ['UNKNOWN', 'SUCCESS', 'allowed'],
      ['UNKNOWN', null, 'allowed'],
      ['CLEAN', 'SUCCESS', 'allowed']
    ]
    for (const [mergeStateStatus, headRollupState, expected] of cases) {
      expect(assessGitHubMerge({ mergeStateStatus, headRollupState }).kind).toBe(expected)
    }
  })

  it('turns a clean visible list plus GitHub refusal into an explicit CI blocker', async () => {
    const reader = fakeReader({
      facts: { mergeStateStatus: 'BLOCKED' },
      fastPath: { kind: 'checks', checks: [passingCheck()] },
      commitRollups: [{ oid: 'head', state: 'FAILURE' }]
    })
    const snapshot = await readSnapshot({
      reader,
      context: context(1),
      pendingHistory: 'include',
      allowDraft: false
    })
    expect(snapshot.kind).toBe('open')
    if (snapshot.kind !== 'open') throw new Error('expected open snapshot')
    expect(snapshot.ci.kind).toBe('ci-github-rejected')
    expect(classifyPr(snapshot)).toMatchObject({
      kind: 'blocker',
      blocker: { kind: 'failing-checks' }
    })
  })
})

describe('snapshot query planning', () => {
  it('does not query commit rollups while queued checks are pending', async () => {
    const reader = fakeReader({
      fastPath: { kind: 'checks', checks: [pendingCheck()] }
    })
    const snapshot = await readSnapshot({
      reader,
      context: context(2),
      pendingHistory: 'omit',
      allowDraft: false
    })
    expect(snapshot.kind).toBe('open')
    if (snapshot.kind !== 'open') throw new Error('expected open snapshot')
    expect(snapshot.ci.kind).toBe('ci-pending')
    expect(reader.calls).toEqual(['pullRequest', 'reviewThreadPage:null', 'checksFastPath'])
  })

  it('queries rollups for settled and failed lists', async () => {
    const settled = fakeReader()
    await readSnapshot({
      reader: settled,
      context: context(firstSnapshotPr),
      pendingHistory: 'omit',
      allowDraft: false
    })
    expect(settled.calls).toContain('commitRollups')

    const failed = fakeReader({
      fastPath: { kind: 'checks', checks: [failedCheck()] }
    })
    await readSnapshot({
      reader: failed,
      context: context(failedSnapshotPr),
      pendingHistory: 'omit',
      allowDraft: false
    })
    expect(failed.calls).toContain('commitRollups')
  })

  it('short-circuits merged rows before threads and checks', async () => {
    const reader = fakeReader({
      facts: { state: 'MERGED', mergedAt: '2026-07-26T00:00:00Z' }
    })
    expect(
      (
        await readSnapshot({
          reader,
          context: context(mergedRowPr),
          pendingHistory: 'include',
          allowDraft: false
        })
      ).kind
    ).toBe('merged')
    expect(reader.calls).toEqual(['pullRequest'])
  })
})

it('scans stacks tier-major so an upstack conflict outranks frontier CI', async () => {
  const frontier = await readSnapshot({
    reader: fakeReader({
      fastPath: { kind: 'checks', checks: [failedCheck()] },
      commitRollups: [{ oid: 'head', state: 'FAILURE' }]
    }),
    context: context(10),
    pendingHistory: 'omit',
    allowDraft: false
  })
  const upstack = await readSnapshot({
    reader: fakeReader({ facts: { mergeable: 'CONFLICTING' } }),
    context: context(conflictingUpstackPr),
    pendingHistory: 'omit',
    allowDraft: false
  })
  const decision = selectTierMajorStackDecision([frontier, upstack])
  expect(decision).toMatchObject({
    kind: 'blocker',
    blocker: { kind: 'merge-conflicts', pr: { number: 11 } }
  })
})

it('attributes a stack wait to the PR whose checks are pending, not the bottom', async () => {
  const readyBottom = await readSnapshot({
    reader: fakeReader(),
    context: context(queueBottomPr),
    pendingHistory: 'omit',
    allowDraft: false
  })
  const pendingUpstack = await readSnapshot({
    reader: fakeReader({
      fastPath: { kind: 'checks', checks: [pendingCheck('upstack-build')] }
    }),
    context: context(queueMiddlePr),
    pendingHistory: 'omit',
    allowDraft: false
  })
  const decision = selectTierMajorStackDecision([readyBottom, pendingUpstack])
  expect(decision).toMatchObject({
    kind: 'waiting',
    frontier: { number: 21 },
    pending: [{ name: 'upstack-build' }]
  })
})

it('waits on a draft while checks are pending, then reports the draft gate', async () => {
  const pending = await readSnapshot({
    reader: fakeReader({
      facts: { isDraft: true },
      fastPath: { kind: 'checks', checks: [pendingCheck()] }
    }),
    context: context(draftPrNumber),
    pendingHistory: 'omit',
    allowDraft: false
  })
  expect(classifyPr(pending).kind).toBe('waiting')

  const settled = await readSnapshot({
    reader: fakeReader({ facts: { isDraft: true } }),
    context: context(draftPrNumber),
    pendingHistory: 'omit',
    allowDraft: false
  })
  expect(classifyPr(settled)).toMatchObject({
    kind: 'blocker',
    blocker: { kind: 'merge-gate', reason: 'draft-pr' }
  })
})

async function openSnapshot(pr: PrContext) {
  return readSnapshot({
    reader: fakeReader(),
    context: pr,
    pendingHistory: 'omit',
    allowDraft: false
  })
}

function failingSnapshotReader(failOn: PrContext, timeline: string[]): GitHubReader {
  const base = fakeReader()
  let failed = false
  return {
    ...base,
    async pullRequest(pr: PrContext) {
      if (pr.number === failOn.number && !failed) {
        failed = true
        timeline.push(`fail:${pr.number}`)
        throw new WatcherQueryError({
          kind: 'command-exit',
          retryable: true,
          detail: 'rate limited',
          code: 1
        })
      }
      timeline.push(`read:${pr.number}`)
      return base.pullRequest(pr)
    }
  }
}

function mergingSecondReadReader(frontier: PrContext, timeline: string[]): GitHubReader {
  const base = fakeReader()
  const reads = new Map<number, number>()
  return {
    ...base,
    async pullRequest(pr: PrContext) {
      timeline.push(`read:${pr.number}`)
      const facts = await base.pullRequest(pr)
      const count = (reads.get(pr.number) ?? 0) + 1
      reads.set(pr.number, count)
      return pr.number === frontier.number && count > 1
        ? { ...facts, state: 'MERGED' as const, mergedAt: '2026-07-26T00:00:00Z' }
        : facts
    }
  }
}

function recordingClock(timeline: string[], onSleep: (sleeps: number) => void): WatchClock {
  let now = 0
  let sleeps = 0
  return {
    now: () => now,
    observedAt: () => '2026-07-26T00:00:00.000Z',
    async sleep(seconds: number) {
      timeline.push('sleep')
      now += seconds
      sleeps += 1
      onSleep(sleeps)
    }
  }
}

describe('queued-stack cadence', () => {
  it('drops a sweep head only after its snapshot succeeds', async () => {
    const queue = [context(queueBottomPr), context(queueMiddlePr), context(queueTopPr)] satisfies NonEmpty<PrContext>
    let state = createQueueState(queue, 0)
    const first = await openSnapshot(queue[0])
    state = applyQueueSnapshot(state, first, 0, options).state
    expect(state.work).toMatchObject({
      kind: 'whole-stack-sweep',
      remaining: [{ number: queueMiddlePr }, { number: queueTopPr }]
    })
    const second = await openSnapshot(queue[1])
    state = applyQueueSnapshot(state, second, retryFloorSeconds, options).state
    expect(state.work).toMatchObject({
      kind: 'whole-stack-sweep',
      remaining: [{ number: queueTopPr }]
    })
  })

  it('emits a completed sweep only after its final successful snapshot', async () => {
    const queue = [context(sweepFirstPr), context(sweepSecondPr)] satisfies NonEmpty<PrContext>
    let state = createQueueState(queue, 0)
    const first = applyQueueSnapshot(state, await openSnapshot(queue[0]), 0, options)
    expect(first.completedSweepRows).toBeNull()
    state = first.state
    const second = applyQueueSnapshot(state, await openSnapshot(queue[1]), secondSnapshotSeconds, options)
    expect(second.completedSweepRows?.map((row) => Number(row.context.number))).toEqual([sweepFirstPr, sweepSecondPr])
    expect(second.state.nextSweepAt).toBe(nextSweepAtSeconds)
  })
})

it('resumes the sweep at the PR whose read failed', async () => {
  const middle = context(queueMiddlePr)
  const timeline: string[] = []
  const reader = failingSnapshotReader(middle, timeline)
  const clock = recordingClock(timeline, (sleeps) => {
    if (sleeps === 2) throw new Error('stop after resume proof')
  })
  const running = runQueued({
    dependencies: {
      reader,
      clock,
      emit(verdict) {
        timeline.push(`emit:${verdict.kind}`)
      }
    },
    contexts: [context(queueBottomPr), middle, context(queueTopPr)],
    options
  })
  await expect(running).rejects.toThrow('stop after resume proof')
  expect(timeline).toEqual([
    'emit:QUEUE',
    `read:${queueBottomPr}`,
    `fail:${queueMiddlePr}`,
    'emit:RETRY',
    'sleep',
    `read:${queueMiddlePr}`,
    `read:${queueTopPr}`,
    'emit:STATUS',
    'emit:WAITING',
    'sleep'
  ])
})

it('ADVANCE continues directly to the new frontier without sleeping', async () => {
  const one = context(advancingFrontierPr)
  const two = context(advanceNextPr)
  const timeline: string[] = []
  const reader = mergingSecondReadReader(one, timeline)
  const emitted: ProgressVerdict[] = []
  const clock = recordingClock(timeline, (sleeps) => {
    if (sleeps === 2) throw new Error('stop after advance proof')
  })
  const running = runQueued({
    dependencies: {
      reader,
      clock,
      emit(verdict) {
        emitted.push(verdict)
        timeline.push(`emit:${verdict.kind}`)
      }
    },
    contexts: [one, two],
    options
  })
  await expect(running).rejects.toThrow('stop after advance proof')
  expect(emitted.some((event) => event.kind === 'ADVANCE')).toBe(true)
  const firstSleep = timeline.indexOf('sleep')
  expect(timeline.slice(firstSleep, firstSleep + advanceTimelineWindow)).toEqual([
    'sleep',
    `read:${advancingFrontierPr}`,
    'emit:ADVANCE',
    `read:${advanceNextPr}`,
    'emit:WAITING'
  ])
})

it('deduplicates identical waits and schedules the next due sweep', async () => {
  const queue = [context(deduplicatedWaitPr)] satisfies NonEmpty<PrContext>
  let state = createQueueState(queue, 0)
  state = applyQueueSnapshot(state, await openSnapshot(queue[0]), 0, options).state
  const first = evaluateQueue(state, 0, options)
  expect(first.kind).toBe('waiting')
  if (first.kind !== 'waiting') throw new Error('expected waiting')
  expect(first.emit).toBe(true)
  const second = evaluateQueue(first.state, 10, options)
  expect(second.kind).toBe('waiting')
  if (second.kind !== 'waiting') throw new Error('expected waiting')
  expect(second.emit).toBe(false)
  expect(planQueue(second.state, sweepIntervalSeconds).work?.kind).toBe('whole-stack-sweep')
})

it('uses the specified retry floor and cap', () => {
  expect(queryBackoffSeconds(1, 1)).toBe(retryFloorSeconds)
  expect(queryBackoffSeconds(1, 2)).toBe(retrySecondAttemptSeconds)
  expect(queryBackoffSeconds(retryFloorSeconds, retryCapFailures)).toBe(retryCapSeconds)
})

describe('polling deadline sleeps', () => {
  for (const mode of ['single', 'queued-stack', 'query-retry'] as const) {
    it(`caps ${mode} sleeps at the configured deadline`, async () => {
      let now = 0
      const sleeps: number[] = []
      const pending = fakeReader({ fastPath: { kind: 'checks', checks: [pendingCheck()] } })
      const reader =
        mode === 'query-retry'
          ? {
              ...pending,
              async pullRequest(): Promise<PullRequestFacts> {
                throw new WatcherQueryError({
                  kind: 'command-exit',
                  retryable: true,
                  code: 1,
                  detail: 'temporary failure'
                })
              }
            }
          : pending
      const dependencies = {
        reader,
        clock: {
          now: () => now,
          observedAt: () => '2026-07-26T00:00:00.000Z',
          async sleep(seconds: number) {
            sleeps.push(seconds)
            now += seconds
          }
        },
        emit: () => undefined
      }
      const polling = { ...options, interval: retryFloorSeconds, timeout: deadlineSeconds }
      const result =
        mode === 'queued-stack'
          ? await runQueued({ dependencies, contexts: [context(1)], options: polling })
          : await runSimple({
              dependencies,
              contexts: [context(1)],
              mode: 'single',
              statusOnly: false,
              options: polling
            })
      expect(result.kind).toBe('TIMEOUT')
      expect(sleeps).toEqual([deadlineSeconds])
      expect(now).toBe(deadlineSeconds)
    })
  }
})

it('preserves the polling interval when the deadline is disabled', async () => {
  let now = 0
  let reads = 0
  const sleeps: number[] = []
  const pending = fakeReader({ fastPath: { kind: 'checks', checks: [pendingCheck()] } })
  const passed = fakeReader({ fastPath: { kind: 'checks', checks: [passingCheck()] } })
  const result = await runSimple({
    dependencies: {
      reader: {
        ...pending,
        async checksFastPath(pr) {
          reads += 1
          return reads === 1 ? pending.checksFastPath(pr) : passed.checksFastPath(pr)
        }
      },
      clock: {
        now: () => now,
        observedAt: () => '2026-07-26T00:00:00.000Z',
        async sleep(seconds) {
          sleeps.push(seconds)
          now += seconds
        }
      },
      emit: () => undefined
    },
    contexts: [context(1)],
    mode: 'single',
    statusOnly: false,
    options: { ...options, interval: retryFloorSeconds, timeout: 0 }
  })
  expect(result.kind).toBe('READY')
  expect(sleeps).toEqual([retryFloorSeconds])
})
