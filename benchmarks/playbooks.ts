import { performance } from 'node:perf_hooks'
import { ensure, ensureEqual } from '../scripts/guards.ts'
import { startPlan } from '../src/lib/state.ts'

const WARMUP = 200
const SAMPLES = 25
const ITERATIONS = 200
const P95 = 0.95
const PRECISION = 3
const FEATURE_STEPS = 8
const AUTOPILOT_STEPS = 7

for (const [route, taskCount] of [
  ['feature', FEATURE_STEPS],
  ['autopilot-full', AUTOPILOT_STEPS]
] as const) {
  const run = () => startPlan(route, 'Verify the work').tasks.length === taskCount
  for (let i = 0; i < WARMUP; i++) ensure(run(), `${route} workload failed during warmup`)
  const samples = Array.from({ length: SAMPLES }, () => {
    let successes = 0
    const start = performance.now()
    for (let i = 0; i < ITERATIONS; i++) successes += Number(run())
    const elapsed = performance.now() - start
    ensureEqual(successes, ITERATIONS, `${route} workload did not succeed on every iteration`)
    return elapsed / ITERATIONS
  }).sort((a, b) => a - b)
  const median = samples.at(Math.floor(SAMPLES / 2))
  const p95 = samples.at(Math.ceil(SAMPLES * P95) - 1)
  ensure(median !== undefined && p95 !== undefined, `${route} workload produced no timing samples`)
  process.stdout.write(
    `${route} plan: median ${median.toFixed(PRECISION)} ms, p95 ${p95.toFixed(PRECISION)} ms (${SAMPLES} × ${ITERATIONS})\n`
  )
}
