import { performance } from 'node:perf_hooks'
import { ensure, ensureEqual } from '../scripts/guards.ts'
import { lookup, view } from '../src/lib/catalog.ts'

const WARMUP = 200
const SAMPLES = 25
const ITERATIONS = 200
const medianQuantile = 0.5
const p95Quantile = 0.95
const minDependencyNodes = 100
const precision = 3
const workloads = [
  {
    name: 'Catalog search',
    run: () => lookup('refactoring').some((node) => node.id === 'pb-refactoring')
  },
  {
    name: 'Full dependency view',
    run: () => view('all-dependencies').nodes.length >= minDependencyNodes
  }
]

for (const { name, run } of workloads) {
  for (let i = 0; i < WARMUP; i++) ensure(run(), `${name} workload failed during warmup`)
  const samples = Array.from({ length: SAMPLES }, () => {
    let successes = 0
    const start = performance.now()
    for (let i = 0; i < ITERATIONS; i++) successes += Number(run())
    const elapsed = performance.now() - start
    ensureEqual(successes, ITERATIONS, `${name} workload did not succeed on every iteration`)
    return elapsed / ITERATIONS
  }).sort((a, b) => a - b)
  const median = samples.at(Math.ceil(SAMPLES * medianQuantile) - 1)
  const p95 = samples.at(Math.ceil(SAMPLES * p95Quantile) - 1)
  ensure(median !== undefined && p95 !== undefined, `${name} workload produced no timing samples`)
  process.stdout.write(
    `${name}: median ${median.toFixed(precision)} ms, p95 ${p95.toFixed(precision)} ms (${SAMPLES} × ${ITERATIONS})\n`
  )
}
