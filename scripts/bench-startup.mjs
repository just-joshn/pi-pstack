import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { fixture, piArgs, run } from './pi-fixture.mjs'

const fx = await fixture(() => ({ text: 'startup fixture completed' }))
try {
  const options = { cwd: fx.cwd, env: fx.env }
  const installed = await run(process.execPath, [piArgs(fx)[0], '--agent-dir', fx.agent, 'install', process.cwd()], options)
  assert.equal(installed.code, 0, installed.stderr)
  const left = []
  const right = []
  async function sample(enabled) {
    const settings = enabled ? [] : ['--no-extensions', '--no-skills']
    const prior = fx.requests.length
    const start = performance.now()
    const result = await run(process.execPath,
      piArgs(fx, '--no-approve', '--no-session', '-p', ...settings, 'Measure a fresh startup'), options)
    const elapsed = performance.now() - start
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.stdout.trim(), 'startup fixture completed')
    assert.equal(fx.requests.length, prior + 1)
    const names = fx.requests.at(-1).tools.map((tool) => tool.function.name)
    assert.equal(names.includes('pstack_delegate'), enabled)
    return Math.round(elapsed)
  }
  await sample(false)
  await sample(true)
  for (let index = 0; index < 7; index++) {
    left.push(await sample(false))
    right.push(await sample(true))
  }
  const statistics = (values) => {
    const sorted = values.toSorted((a, b) => a - b)
    return { median: sorted[Math.floor(sorted.length / 2)], range: [sorted[0], sorted.at(-1)], samples: values }
  }
  console.log(JSON.stringify({ milliseconds: { disabled: statistics(left), enabled: statistics(right) }, failed: 0 }))
} finally {
  await fx.close()
}
