import { fixture } from './fixture.ts'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

import { expect, test, vi } from 'vitest'

import { verifiedPrefix } from '../../src/internal/forge.ts'
import { type Host, type HostOptions, host, type Run, readResult, shipped } from './host.ts'

const readyProof = (n: number) => ({
  number: n,
  head: `sha${n}`,
  evidence: 'actual run',
  independent: true
})
const readyPr = (n: number) => ({
  number: n,
  url: `https://example.invalid/pull/${n}`,
  headRefOid: `sha${n}`,
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  baseRefName: 'main',
  statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }]
})

const SHA_LENGTH = 40
const PR_ONE = 1
const PR_TWO = 2
const PR_THREE = 3
const PR_CALLS = 4
const head = 'a'.repeat(SHA_LENGTH)
const changedHead = 'b'.repeat(SHA_LENGTH)
const baseUrl = 'https://example.invalid/team/project/pull/'
const proofs = [PR_ONE, PR_TWO, PR_THREE].map((number) => ({
  number,
  head,
  evidence: 'checked',
  independent: true
}))
const unavailable = { code: 0, truncated: true, stdout: '', stderr: '' }
const repoView = (name: string) => ({
  code: 0,
  stdout: JSON.stringify({ defaultBranchRef: { name } }),
  stderr: ''
})
const listed = (response: unknown) => fixture('{ number: number }[]', response).map((entry) => entry.number)
type Phase = 'preview' | 'recheck' | 'receipt'
interface Status {
  number: number
  url: string
  headRefOid: string
  state: string
  baseRefName: string
}
interface Forge {
  trunk?: string | (() => string)
  landed?: number[]
  base?: (number: number) => string
}

async function shipping(onRead: (number: number, phase: Phase, status: Status) => Run | undefined, forge: Forge = {}) {
  const attempts: number[] = []
  const offers: number[][] = []
  const repoReads: string[][] = []
  const h = host({
    confirm: (_, message) => {
      offers.push(listed(JSON.parse(message)))
      return true
    },
    execute: async (bin, args) => {
      assert(bin === 'gh', 'Expected gh execution')
      if (args[0] === 'repo') {
        repoReads.push(args)
        return repoView(typeof forge.trunk === 'function' ? forge.trunk() : (forge.trunk ?? 'main'))
      }
      const id = args[2] ?? ''
      const number = Number(id.split('/').at(-1))
      if (args[1] === 'merge') {
        attempts.push(number)
        return { code: 0, stdout: '', stderr: '' }
      }
      const merged = attempts.includes(number) || !!forge.landed?.includes(number)
      const phase = id === String(number) ? 'preview' : merged ? 'receipt' : 'recheck'
      const status = {
        number,
        url: `${baseUrl}${number}`,
        headRefOid: head,
        state: merged ? 'MERGED' : 'OPEN',
        isDraft: false,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        baseRefName: forge.base?.(number) ?? 'main',
        statusCheckRollup: [{ state: 'SUCCESS' }]
      }
      return onRead(number, phase, status) ?? { code: 0, stdout: JSON.stringify(status), stderr: '' }
    }
  })
  await startShipping(h, 'Merge checked heads')
  return {
    host: h,
    offers,
    attempts,
    repoReads,
    ship: async (signal?: AbortSignal) => {
      const response = await h.call('pstack_ship', { proofs }, signal)
      await h.emit('tool_result', { toolName: 'pstack_ship', isError: false, ...response })
      const { alreadyLanded } = fixture('{ alreadyLanded: { number: number }[] }', readResult(response))
      return { ...shipped(response), alreadyLanded: alreadyLanded.map((entry) => entry.number) }
    }
  }
}

async function startShipping(h: Host, goal: string) {
  const confirm = h.ctx.ui.confirm
  h.ctx.ui.confirm = async () => true
  try {
    await h.call('pstack_plan', { action: 'start', route: 'shipping', goal })
  } finally {
    h.ctx.ui.confirm = confirm
  }
}

async function completeTasks(h: Host) {
  for (const task of h.state().plan?.tasks ?? []) {
    await h.call('pstack_plan', {
      action: 'update',
      task: task.id,
      status: 'done',
      evidence: 'checked'
    })
  }
}

function changingForge(url: string): HostOptions {
  let approved = false
  const merged = new Set<number>()
  return {
    mode: 'rpc',
    confirm: (_, message) => {
      const offered = fixture('{ url: string }[]', JSON.parse(message)).map((proof) => proof.url)
      assert(isDeepStrictEqual(offered, [`${url}1`, `${url}2`]), 'Expected the advertised repository URLs')
      approved = true
      return true
    },
    execute: async (bin, args) => {
      assert(bin === 'gh', 'Expected gh execution')
      if (args[0] === 'repo') return repoView('main')
      assert(args[0] === 'pr', 'Expected a pr command')
      const number = Number(args[2]?.split('/').at(-1))
      if (args[1] === 'merge') {
        const mergeArgs = ['pr', 'merge', `${url}1`, '--squash', '--match-head-commit', head]
        if (!isDeepStrictEqual(args, mergeArgs)) throw new Error(`Unexpected merge arguments: ${args.join(' ')}`)
        merged.add(number)
        return { code: 0, stdout: '', stderr: '' }
      }
      assert(args[2] === (approved ? `${url}${number}` : String(number)), 'Expected the pinned PR URL after approval')
      const status = {
        number,
        url: `${url}${number}`,
        headRefOid: approved && number === PR_TWO ? changedHead : head,
        state: merged.has(number) ? 'MERGED' : 'OPEN',
        isDraft: false,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        baseRefName: 'main',
        statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }]
      }
      return { code: 0, stdout: JSON.stringify(status), stderr: '' }
    }
  }
}

test('a finished shipping plan cannot preview a new stack, including after restore', async () => {
  const h = host()
  await startShipping(h, 'Close this stack')
  await completeTasks(h)
  await h.call('pstack_plan', { action: 'finish', evidence: 'stack closed' })
  const ship = () => h.call('pstack_ship', { proofs })
  await expect(ship).rejects.toThrow(/requires a shipping or autopilot-full plan/)
  h.emit('session_tree')
  await expect(ship).rejects.toThrow(/requires a shipping or autopilot-full plan/)
  expect(h.executions.length).toBe(0)
})

test('approval for one Shipping run does not carry to another Shipping run', async () => {
  const stack = await shipping(() => undefined)
  const widget = vi.fn()
  stack.host.ctx.ui.setWidget = widget
  stack.host.ctx.ui.confirm = async () => {
    await startShipping(stack.host, 'Verify a different queue')
    return true
  }
  const outcome = await stack.ship()
  expect(stack.attempts).toEqual([])
  expect(outcome.unmerged).toEqual(proofs.map(({ number }) => number))
  expect(widget).toHaveBeenLastCalledWith('pstack-todos', expect.arrayContaining(['Verification: pending']))
  expect(
    stack.host.entries.some(
      ({ data }) => typeof data === 'object' && data !== null && 'action' in data && data.action === 'ship'
    )
  ).toBe(false)
})

test('finishing a plan while approval is pending stops the approved stack', async () => {
  const stack = await shipping(() => undefined)
  await completeTasks(stack.host)
  stack.host.ctx.ui.confirm = async () => {
    await stack.host.call('pstack_plan', { action: 'finish', evidence: 'stack closed' })
    return true
  }
  const result = await stack.ship()
  expect(stack.attempts).toStrictEqual([])
  expect(result.unmerged).toStrictEqual(proofs.map((p) => p.number))
  expect(result.stopped).toBe(1)
})

test('an initial lookup failure ends the approval prefix at the last verified PR', async () => {
  const h = await shipping((n, phase) => (n === 2 && phase === 'preview' ? unavailable : undefined))
  const result = await h.ship()
  expect(h.offers).toStrictEqual([[1]])
  expect(h.attempts).toStrictEqual([1])
  expect(result.merged).toStrictEqual([{ number: 1, head, url: `${baseUrl}1` }])
  expect(result.unmerged).toStrictEqual([PR_TWO, PR_THREE])
  expect(result.lookupFailure?.number).toBe(PR_TWO)
  expect(result.lookupFailure?.error).toMatch(/gh pr view failed/)
})

test('a lookup failure at the first PR never offers later PRs', async () => {
  const h = await shipping((n) => (n === 1 ? unavailable : undefined))
  await expect(() => h.ship()).rejects.toThrow(/gh pr view failed/)
  expect(h.offers).toStrictEqual([])
  expect(h.attempts).toStrictEqual([])
})

test('cancelling preview does not offer an already verified prefix', async () => {
  const controller = new AbortController()
  const h = await shipping((n) => {
    if (n !== 2) return undefined
    controller.abort(new Error('review cancelled'))
    return unavailable
  })
  await expect(() => h.ship(controller.signal)).rejects.toThrow(/review cancelled/)
  expect(h.offers).toStrictEqual([])
  expect(h.attempts).toStrictEqual([])
})
for (const phase of ['recheck', 'receipt'] as const)
  test(`a failed ${phase} for an approved PR preserves confirmed progress`, async () => {
    const h = await shipping((n, stage) => (n === 2 && phase === stage ? unavailable : undefined))
    const result = await h.ship()
    expect(result.merged).toStrictEqual([{ number: 1, head, url: `${baseUrl}1` }])
    expect(result.stopped).toBe(2)
    expect(result.error ?? '').toMatch(/gh pr view failed/)
    const receipt = phase === 'receipt'
    expect(result.unconfirmed).toBe(receipt ? PR_TWO : undefined)
    expect(result.reason ?? '').toMatch(receipt ? /inspect forge state/ : /readiness/)
    expect(result.unmerged).toStrictEqual(receipt ? [PR_THREE] : [PR_TWO, PR_THREE])
    expect(h.attempts).toStrictEqual(receipt ? [PR_ONE, PR_TWO] : [PR_ONE])
  })
test('a MERGED receipt for a different head stops the stack as unconfirmed', async () => {
  const h = await shipping((n, phase, status) => {
    if (n !== 2 || phase !== 'receipt') return undefined
    return {
      code: 0,
      stdout: JSON.stringify({ ...status, headRefOid: changedHead }),
      stderr: ''
    }
  })
  const result = await h.ship()
  expect(result.merged).toStrictEqual([{ number: 1, head, url: `${baseUrl}1` }])
  expect(result.unconfirmed).toBe(PR_TWO)
  expect(result.unmerged).toStrictEqual([PR_THREE])
  expect(h.attempts).toStrictEqual([PR_ONE, PR_TWO])
})

test('RPC shipping pins approved repository URLs and stops before merging a changed head', async () => {
  const url = 'https://github.com/team/project/pull/'
  const h = host(changingForge(url))
  await startShipping(h, 'Merge checked heads')
  const pinned = [1, 2].map((number) => ({
    number,
    head,
    evidence: 'local check',
    independent: true
  }))
  const outcome = shipped(await h.call('pstack_ship', { proofs: pinned }))
  expect(outcome.merged.map((entry) => entry.number)).toStrictEqual([1])
  expect(outcome.unmerged).toStrictEqual([2])
  expect(outcome.stopped).toBe(2)
})

test('RPC shipping refuses duplicates, missing evidence and a declined confirmation without merging', async () => {
  const h = host({
    mode: 'rpc',
    execute: async (_, args) => {
      expect(args[1]).toBe('view')
      if (args[0] === 'repo') return repoView('main')
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          number: 1,
          url: 'https://github.com/team/project/pull/1',
          headRefOid: head,
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          baseRefName: 'main',
          statusCheckRollup: [{ state: 'SUCCESS' }]
        })
      }
    }
  })
  await startShipping(h, 'Merge reviewed head')
  const proof = { number: 1, head, independent: true, evidence: 'test passed' }
  await expect(() => h.call('pstack_ship', { proofs: [proof, proof] })).rejects.toThrow(/Duplicate PR/)
  expect(h.executions.length).toBe(0)
  await expect(() => h.call('pstack_ship', { proofs: [{ ...proof, evidence: '' }] })).rejects.toThrow(
    /No verified merge-ready prefix/
  )
  await expect(() => h.call('pstack_ship', { proofs: [proof] })).rejects.toThrow(/Merge not authorized/)
  expect(h.executions.length).toBe(PR_CALLS)
})

test('a malformed forge response is rejected rather than treated as merge-ready', async () => {
  const h = host({ execute: async () => ({ code: 0, stdout: '{"number":1}', stderr: '' }) })
  await expect(() => h.call('pstack_pr', { number: 1 })).rejects.toThrow(/Unexpected GitHub PR response/)
})

const originPr = (overrides: Record<string, unknown> = {}) => ({
  number: 7,
  url: 'https://review.example/team/project/pull/7',
  status: 'open',
  headRef: 'feature',
  baseRef: 'main',
  headSha: head,
  baseSha: changedHead,
  mergeCommitSha: null,
  ...overrides
})

test('an Origin PR read runs one read-only origin command and returns the validated head', async () => {
  const h = host({ execute: async () => ({ code: 0, stdout: JSON.stringify(originPr()), stderr: '' }) })
  const response = await h.call('pstack_pr', { number: 7, forge: 'origin' })
  expect(readResult(response)).toStrictEqual({ forge: 'origin', ...originPr() })
  expect(h.executions.map(([bin, args]) => [bin, args])).toStrictEqual([
    [
      'origin',
      ['pr', 'view', '7', '--json=number,url,status,headRef,baseRef,headSha,baseSha,mergeCommitSha', '--color=never']
    ]
  ])
})

test.each([
  ['another change', originPr({ number: 8 })],
  ['a short head', originPr({ headSha: 'abc' })],
  ['an unknown status', originPr({ status: 'unspecified' })]
])('an Origin PR read with %s is rejected rather than trusted', async (_label, payload) => {
  const h = host({ execute: async () => ({ code: 0, stdout: JSON.stringify(payload), stderr: '' }) })
  await expect(() => h.call('pstack_pr', { number: 7, forge: 'origin' })).rejects.toThrow(
    'Unexpected Origin PR response for #7'
  )
})

test('an Origin PR read fails clearly when the CLI fails, is cut off or prints something else', async () => {
  const failing = host({
    execute: async () => ({ code: 1, stdout: '', stderr: 'Error: Not authenticated.\u001b[31m token' })
  })
  await expect(() => failing.call('pstack_pr', { number: 7, forge: 'origin' })).rejects.toThrow(
    'origin pr view failed: Error: Not authenticated. token'
  )
  const cut = host({ execute: async () => ({ code: 0, stdout: '{', stderr: '', truncated: true }) })
  await expect(() => cut.call('pstack_pr', { number: 7, forge: 'origin' })).rejects.toThrow(
    'origin pr view failed: output truncated or process stopped'
  )
  const text = host({ execute: async () => ({ code: 0, stdout: 'merged!', stderr: '' }) })
  await expect(() => text.call('pstack_pr', { number: 7, forge: 'origin' })).rejects.toThrow(
    'Invalid JSON in origin pr response'
  )
})

test('PR reads default to GitHub and never reach Origin', async () => {
  const h = host({
    execute: async (bin) => {
      expect(bin).toBe('gh')
      return { code: 0, stdout: JSON.stringify(readyPr(1)), stderr: '' }
    }
  })
  await expect(() => h.call('pstack_pr', { number: 1 })).rejects.toThrow(/Unexpected GitHub PR response/)
  await expect(() => h.call('pstack_pr', { number: 1, forge: 'github' })).rejects.toThrow(
    /Unexpected GitHub PR response/
  )
})

test('PR inspection preserves a null check rollup, but shipping still requires checks', async () => {
  const pr = {
    number: 1,
    url: 'https://github.com/team/project/pull/1',
    headRefOid: head,
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    baseRefName: 'main',
    statusCheckRollup: null
  }
  const confirmations: string[] = []
  const h = host({
    confirm: (title) => {
      confirmations.push(title)
      return true
    },
    execute: async (bin, args) => {
      expect(bin).toBe('gh')
      expect(args[1]).toBe('view')
      if (args[0] === 'repo') return repoView('main')
      return { code: 0, stdout: JSON.stringify(pr), stderr: '' }
    }
  })
  expect(readResult(await h.call('pstack_pr', { number: pr.number }))).toStrictEqual(pr)
  await startShipping(h, 'Merge reviewed head')
  const proof = {
    number: pr.number,
    head: pr.headRefOid,
    independent: true,
    evidence: 'test passed'
  }
  await expect(() => h.call('pstack_ship', { proofs: [proof] })).rejects.toThrow(/No verified merge-ready prefix/)
  expect(confirmations).toStrictEqual([])
})

test('shipping stops at stale head, missing proof, failing checks or noncontiguous prefix', () => {
  const ready = [readyProof(PR_ONE), readyProof(PR_TWO), readyProof(PR_THREE)],
    statuses = [readyPr(PR_ONE), readyPr(PR_TWO), readyPr(PR_THREE)]
  expect(verifiedPrefix(ready, statuses, 'main').length).toBe(ready.length)
  for (const patch of [
    { headRefOid: 'changed' },
    { statusCheckRollup: [] },
    { mergeStateStatus: 'BLOCKED' },
    { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] },
    { isDraft: true },
    { baseRefName: 'release' }
  ])
    expect(
      verifiedPrefix(ready, [readyPr(PR_ONE), { ...readyPr(PR_TWO), ...patch }, readyPr(PR_THREE)], 'main').length
    ).toBe(1)
  expect(verifiedPrefix([{ ...readyProof(1), independent: false }], statuses, 'main').length).toBe(0)
  expect(verifiedPrefix([{ ...readyProof(1), evidence: '' }], statuses, 'main').length).toBe(0)
})

test('a PR whose base is not the default branch is not merge-ready, even when stacked on a verified PR', () => {
  const ready = [readyProof(PR_ONE), readyProof(PR_TWO)]
  const statuses = [readyPr(PR_ONE), { ...readyPr(PR_TWO), baseRefName: 'feature-1' }]
  expect(verifiedPrefix(ready, statuses, 'main').map((entry) => entry.number)).toStrictEqual([PR_ONE])
  expect(verifiedPrefix(ready, [readyPr(PR_ONE), readyPr(PR_TWO)], 'develop')).toStrictEqual([])
})

test('only a MERGED PR on trunk at the approved head counts as landed, and only below open PRs', () => {
  const ready = [readyProof(PR_ONE), readyProof(PR_TWO), readyProof(PR_THREE)]
  const merged = (n: number, patch = {}) => ({ ...readyPr(n), state: 'MERGED', ...patch })
  const landedOf = (statuses: ReturnType<typeof readyPr>[]) =>
    verifiedPrefix(ready, statuses, 'main').map((entry) => [entry.number, entry.landed])
  expect(landedOf([merged(PR_ONE), readyPr(PR_TWO), readyPr(PR_THREE)])).toStrictEqual([
    [PR_ONE, true],
    [PR_TWO, false],
    [PR_THREE, false]
  ])
  expect(landedOf([merged(PR_ONE, { baseRefName: 'feature' }), readyPr(PR_TWO)])).toStrictEqual([])
  expect(landedOf([merged(PR_ONE, { headRefOid: 'changed' }), readyPr(PR_TWO)])).toStrictEqual([])
  expect(landedOf([merged(PR_ONE, { state: 'CLOSED' })])).toStrictEqual([])
  expect(landedOf([readyPr(PR_ONE), merged(PR_TWO)])).toStrictEqual([[PR_ONE, false]])
})

test('shipping reads the default branch from the PR repository and offers only trunk-based PRs', async () => {
  const h = await shipping(() => undefined, { base: (n) => (n === PR_TWO ? 'feature-1' : 'main') })
  const result = await h.ship()
  expect(h.repoReads[0]).toStrictEqual([
    'repo',
    'view',
    'https://example.invalid/team/project',
    '--json',
    'defaultBranchRef'
  ])
  expect(h.offers).toStrictEqual([[PR_ONE]])
  expect(h.attempts).toStrictEqual([PR_ONE])
  expect(result.merged.map((entry) => entry.number)).toStrictEqual([PR_ONE])
  expect(result.unmerged).toStrictEqual([PR_TWO, PR_THREE])
})

test('a PR based on a non-default branch is never merged', async () => {
  const h = await shipping(() => undefined, { trunk: 'develop' })
  await expect(() => h.ship()).rejects.toThrow(/No verified merge-ready prefix/)
  expect(h.offers).toStrictEqual([])
  expect(h.attempts).toStrictEqual([])
})

test('a base that stops matching trunk after approval blocks the merge', async () => {
  let approved = false
  const h = await shipping((n, phase, status) => {
    if (phase === 'preview') return undefined
    approved = true
    return n === PR_ONE
      ? { code: 0, stdout: JSON.stringify({ ...status, baseRefName: 'feature' }), stderr: '' }
      : undefined
  }, {})
  const widget = vi.fn()
  h.host.ctx.ui.setWidget = widget
  const result = await h.ship()
  expect(widget).toHaveBeenLastCalledWith('pstack-todos', expect.arrayContaining(['Verification: stopped']))
  expect(approved).toBe(true)
  expect(h.attempts).toStrictEqual([])
  expect(result.stopped).toBe(PR_ONE)
  expect(result.reason).toMatch(/readiness changed/)
})

test('a replacement default branch is not covered by approval for the original one', async () => {
  let trunk = 'main'
  const h = await shipping(() => undefined, { trunk: () => trunk, base: () => trunk })
  h.host.ctx.ui.confirm = async (_, message) => {
    expect(message).toContain('"base": "main"')
    trunk = 'other-trunk'
    return true
  }
  const result = await h.ship()
  expect(h.attempts).toStrictEqual([])
  expect(result.stopped).toBe(PR_ONE)
  expect(h.host.entries.at(-1)).toMatchObject({ customType: 'pstack.authorization', data: { base: 'main' } })
})

test('a MERGED receipt whose base is not trunk stops the stack as unconfirmed', async () => {
  const h = await shipping((n, phase, status) =>
    n === PR_TWO && phase === 'receipt'
      ? { code: 0, stdout: JSON.stringify({ ...status, baseRefName: 'feature-1' }), stderr: '' }
      : undefined
  )
  const result = await h.ship()
  expect(result.merged.map((entry) => entry.number)).toStrictEqual([PR_ONE])
  expect(result.unconfirmed).toBe(PR_TWO)
  expect(result.unmerged).toStrictEqual([PR_THREE])
})

test('a failed default-branch lookup fails closed before anything is offered', async () => {
  const h = host({
    execute: async (_, args) =>
      args[0] === 'repo'
        ? { code: 1, stdout: '', stderr: 'repo unavailable' }
        : { code: 0, stdout: JSON.stringify({ ...readyPr(1), url: `${baseUrl}1`, headRefOid: head }), stderr: '' }
  })
  await startShipping(h, 'Merge checked heads')
  await expect(() => h.call('pstack_ship', { proofs: [proofs[0]] })).rejects.toThrow(/gh repo view failed/)
  expect(h.executions.some((run) => run[1][1] === 'merge')).toBe(false)
})

test('a retry recognizes an approved prefix that already landed and merges only the remainder', async () => {
  const h = await shipping(() => undefined, { landed: [PR_ONE] })
  const result = await h.ship()
  expect(h.offers).toStrictEqual([[PR_TWO, PR_THREE]])
  expect(h.attempts).toStrictEqual([PR_TWO, PR_THREE])
  expect(result.alreadyLanded).toStrictEqual([PR_ONE])
  expect(result.merged.map((entry) => entry.number)).toStrictEqual([PR_TWO, PR_THREE])
  expect(result.unmerged).toStrictEqual([])
})

test('a retry with every approved PR already landed reports them without asking or merging', async () => {
  const h = await shipping(() => undefined, { landed: [PR_ONE, PR_TWO, PR_THREE] })
  const result = await h.ship()
  expect(h.offers).toStrictEqual([])
  expect(h.attempts).toStrictEqual([])
  expect(result.merged).toStrictEqual([])
  expect(result.alreadyLanded).toStrictEqual([PR_ONE, PR_TWO, PR_THREE])
  expect(result.unmerged).toStrictEqual([])
})

test('a PR merged into a non-trunk base is not recognized as landed on retry', async () => {
  const h = await shipping(() => undefined, { landed: [PR_ONE], base: (n) => (n === PR_ONE ? 'feature-0' : 'main') })
  await expect(() => h.ship()).rejects.toThrow(/No verified merge-ready prefix/)
  expect(h.attempts).toStrictEqual([])
})

test('preview bounds concurrent PR lookups', async () => {
  let inFlight = 0
  let peak = 0
  const many = Array.from({ length: 10 }, (_, i) => ({
    number: i + 1,
    head,
    evidence: 'checked',
    independent: true
  }))
  const h = host({
    confirm: () => false,
    execute: async (_bin, args) => {
      if (args[0] === 'repo') return repoView('main')
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((done) => setTimeout(done, 10))
      inFlight -= 1
      const number = Number(args[2])
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          ...readyPr(number),
          url: `${baseUrl}${number}`,
          headRefOid: head
        })
      }
    }
  })
  await startShipping(h, 'Merge bounded stack')
  await expect(() => h.call('pstack_ship', { proofs: many })).rejects.toThrow(/Merge not authorized/)
  expect(peak).toBeLessThanOrEqual(PR_CALLS)
})
