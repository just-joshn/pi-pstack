import { expect, test } from 'vitest'

import { addUsage, emptyUsage } from '../../src/lib/usage.ts'

const message = (usage: unknown) => ({ role: 'assistant', usage })

test('sums native token and cost fields across turns and keeps the latest context size', () => {
  const first = addUsage(
    emptyUsage(),
    message({
      input: 100,
      output: 10,
      cacheRead: 5,
      cacheWrite: 2,
      totalTokens: 117,
      cost: { input: 0.004, output: 0.006, cacheRead: 0, cacheWrite: 0, total: 0.01 }
    })
  )
  const second = addUsage(
    first,
    message({ input: 50, output: 20, cacheRead: 7, cacheWrite: 0, totalTokens: 70, cost: { total: 0.02 } })
  )
  expect(second).toStrictEqual({
    turns: 2,
    input: 150,
    output: 30,
    cacheRead: 12,
    cacheWrite: 2,
    cost: 0.03,
    missingCost: false,
    contextTokens: 70
  })
})

test('a reported zero cost stays zero, and an unreported cost stays unknown', () => {
  const zero = addUsage(emptyUsage(), message({ input: 1, totalTokens: 1, cost: { total: 0 } }))
  expect(zero.cost).toBe(0)
  const absent = addUsage(emptyUsage(), message({ input: 1, totalTokens: 1 }))
  expect(absent.cost).toBe(null)
  expect(addUsage(absent, message({ cost: { total: 0 } })).missingCost).toBe(true)
  expect(addUsage(zero, message({})).missingCost).toBe(true)
})

test('counts a turn whose usage is absent without inventing tokens or context', () => {
  const usage = addUsage(emptyUsage(), { role: 'assistant', content: [] })
  expect(usage).toStrictEqual({
    turns: 1,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    missingCost: true,
    cost: null,
    contextTokens: null
  })
})

test('ignores invalid or negative usage fields instead of failing or reporting zero context', () => {
  const usage = addUsage(
    emptyUsage(),
    message({ input: '100', output: -5, cacheRead: null, cacheWrite: 3, totalTokens: 'many', cost: { total: -1 } })
  )
  expect(usage).toStrictEqual({
    turns: 1,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 3,
    missingCost: true,
    cost: null,
    contextTokens: null
  })
  expect(addUsage(emptyUsage(), message('not a record'))).toStrictEqual({
    missingCost: true,
    turns: 1,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: null,
    contextTokens: null
  })
})

test('leaves the running total it was given untouched', () => {
  const reportedInput = 4
  const before = Object.freeze(emptyUsage())
  const after = addUsage(before, message({ input: reportedInput, totalTokens: reportedInput }))
  expect(before).toStrictEqual(emptyUsage())
  expect(after.input).toBe(reportedInput)
})
