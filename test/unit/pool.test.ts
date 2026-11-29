import { expect, test } from 'vitest'

import { pool } from '../../src/lib/pool.ts'

const concurrency = 2
const taskDelayMs = 3
const failingTask = 3
const tasks = [1, 2, failingTask, failingTask + 1, failingTask + 2]
const doubled = (task: number) => task * 2

test('parallel pool limits concurrency, keeps input order and isolates failures', async () => {
  let active = 0
  let peak = 0
  let calls = 0
  const output = await pool(tasks, concurrency, async (task) => {
    calls++
    active++
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, taskDelayMs))
    active--
    if (task === failingTask) throw Error('bad')
    return doubled(task)
  })
  expect(peak).toBe(concurrency)
  expect(calls).toBe(tasks.length)
  expect(output.map((outcome) => (outcome.status === 'fulfilled' ? outcome.value : outcome.reason))).toStrictEqual([
    doubled(1),
    doubled(2),
    'bad',
    doubled(failingTask + 1),
    doubled(failingTask + 2)
  ])
})
