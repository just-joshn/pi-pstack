import { fixture } from './fixture.ts'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'

import { expect, test } from 'vitest'

import { verifiedPrefix } from '../../src/forge.ts'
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
  statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }]
})

const SHA_LENGTH = 40
const PR_ONE = 1
const PR_TWO = 2
const PR_THREE = 3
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
type Phase = 'preview' | 'recheck' | 'receipt'
interface Status {
  number: number
  url: string
  headRefOid: string
  state: string
}

async function shipping(onRead: (number: number, phase: Phase, status: Status) => Run | undefined) {
  const attempts: number[] = []
  const offers: number[][] = []
  const h = host({
    confirm: (_, message) => {
      offers.push(fixture('{ number: number }[]', JSON.parse(message)).map((proof) => proof.number))
      return true
    },
    execute: async (bin, args) => {
      assert(bin === 'gh', 'Expected gh execution')
      const id = args[2] ?? ''
      const number = Number(id.split('/').at(-1))
      if (args[1] === 'merge') {
        attempts.push(number)
        return { code: 0, stdout: '', stderr: '' }
      }
      const merged = attempts.includes(number)
      const phase = id === String(number) ? 'preview' : merged ? 'receipt' : 'recheck'
      const status = {
        number,
        url: `${baseUrl}${number}`,
        headRefOid: head,
        state: merged ? 'MERGED' : 'OPEN',
        isDraft: false,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        statusCheckRollup: [{ state: 'SUCCESS' }]
      }
      return onRead(number, phase, status) ?? { code: 0, stdout: JSON.stringify(status), stderr: '' }
    }
  })
  await h.cmd('pstack-run', 'shipping Merge checked heads')
  return {
    host: h,
    offers,
    attempts,
    ship: async (signal?: AbortSignal) => shipped(await h.call('pstack_ship', { proofs }, signal))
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
      assert(args[0] === 'pr', 'Expected a pr command')
      const number = Number(args[2]?.split('/').at(-1))
      if (args[1] === 'merge') {
        const mergeArgs = ['pr', 'merge', `${url}1`, '--merge', '--match-head-commit', head]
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
        statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }]
      }
      return { code: 0, stdout: JSON.stringify(status), stderr: '' }
    }
  }
}

test('a finished shipping plan cannot preview a new stack, including after restore', async () => {
  const h = host()
  await h.cmd('pstack-run', 'shipping Close this stack')
  await completeTasks(h)
  await h.call('pstack_plan', { action: 'finish', evidence: 'stack closed' })
  const ship = () => h.call('pstack_ship', { proofs })
  await expect(ship).rejects.toThrow(/requires a shipping or autopilot-full plan/)
  h.emit('session_tree')
  await expect(ship).rejects.toThrow(/requires a shipping or autopilot-full plan/)
  expect(h.executions.length).toBe(0)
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
  await h.cmd('pstack-run', 'shipping Merge checked heads')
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
          statusCheckRollup: [{ state: 'SUCCESS' }]
        })
      }
    }
  })
  await h.cmd('pstack-run', 'shipping Merge reviewed head')
  const proof = { number: 1, head, independent: true, evidence: 'test passed' }
  await expect(() => h.call('pstack_ship', { proofs: [proof, proof] })).rejects.toThrow(/Duplicate PR/)
  expect(h.executions.length).toBe(0)
  await expect(() => h.call('pstack_ship', { proofs: [{ ...proof, evidence: '' }] })).rejects.toThrow(
    /No verified merge-ready prefix/
  )
  await expect(() => h.call('pstack_ship', { proofs: [proof] })).rejects.toThrow(/Merge not authorized/)
  expect(h.executions.length).toBe(2)
})

test('a malformed forge response is rejected rather than treated as merge-ready', async () => {
  const h = host({ execute: async () => ({ code: 0, stdout: '{"number":1}', stderr: '' }) })
  await expect(() => h.call('pstack_pr', { number: 1 })).rejects.toThrow(/Unexpected GitHub PR response/)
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
      return { code: 0, stdout: JSON.stringify(pr), stderr: '' }
    }
  })
  expect(readResult(await h.call('pstack_pr', { number: pr.number }))).toStrictEqual(pr)
  await h.cmd('pstack-run', 'shipping Merge reviewed head')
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
  expect(verifiedPrefix(ready, statuses).length).toBe(ready.length)
  for (const patch of [
    { headRefOid: 'changed' },
    { statusCheckRollup: [] },
    { mergeStateStatus: 'BLOCKED' },
    { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] },
    { isDraft: true }
  ])
    expect(verifiedPrefix(ready, [readyPr(PR_ONE), { ...readyPr(PR_TWO), ...patch }, readyPr(PR_THREE)]).length).toBe(1)
  expect(verifiedPrefix([{ ...readyProof(1), independent: false }], statuses).length).toBe(0)
  expect(verifiedPrefix([{ ...readyProof(1), evidence: '' }], statuses).length).toBe(0)
})
