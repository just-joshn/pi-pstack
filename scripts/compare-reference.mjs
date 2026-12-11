import assert from 'node:assert/strict'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fixture, piArgs, run } from './pi-fixture.mjs'

const checkout = process.argv[2]
assert.ok(checkout, 'Usage: node scripts/compare-reference.mjs /path/to/cursor/plugins')
const revision = '8b41f6814e682e6c9614ab8537724a0dc72bdc3a'
const result = 'PSTACK_REFERENCE_FIXTURE_RESPONSE'
const cases = [
  { skill: 'bro', goal: 'Restate the fixture result in plain words.', anchor: 'Restate your last message.' },
  { skill: 'in-your-own-words', goal: 'Confirm the acceptance gate before editing.', anchor: 'In your own words' },
  { skill: 'poteto-mode', goal: 'Investigate the reference fixture by reading the supplied file. Read only.', anchor: 'The Principles section below grounds every trigger.', file: 'state.txt' }
]
const fileMarker = 'PSTACK_FIXTURE_STATE_PRESENT'
const fx = await fixture((request) => {
  if (!JSON.stringify(request.messages).includes(cases[2].goal)) return { text: result }
  const toolResult = request.messages.at(-1)
  if (toolResult?.role === 'tool' || JSON.stringify(toolResult).includes('"type":"tool_result"')) {
    assert.ok(JSON.stringify(toolResult).includes(fileMarker), 'The read result did not contain the actual file marker.')
    return { text: result }
  }
  const reference = request.tools.some((tool) => tool.name === 'Read')
  return { calls: [{ name: reference ? 'Read' : 'read', args: reference
    ? { file_path: join(fx.cwd, 'state.txt') }
    : { path: join(fx.cwd, 'state.txt') }
  }] }
})
try {
  await writeFile(join(fx.cwd, 'state.txt'), fileMarker)
  const before = await readdir(fx.cwd)
  const { stdout: head } = await run('git', ['-C', resolve(checkout), 'rev-parse', 'HEAD'], { cwd: fx.cwd, env: fx.env })
  assert.equal(head.trim(), revision)
  const plugin = resolve(checkout, 'harness/pstack/claude-code')
  const installed = await run(process.execPath, [piArgs(fx)[0], '--agent-dir', fx.agent, 'install', process.cwd()], { cwd: fx.cwd, env: fx.env })
  assert.equal(installed.code, 0, installed.stderr)
  for (const { skill, goal, anchor, file } of cases) {
    const start = fx.requests.length
    const reference = await run('claude', [
      '--bare', '-p', '--plugin-dir', plugin, '--output-format', 'json', `/pstack:${skill} ${goal}`
    ], { cwd: fx.cwd, env: {
      ...fx.env, ANTHROPIC_BASE_URL: fx.url, ANTHROPIC_API_KEY: 'fixture-only', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
    } })
    assert.equal(reference.code, 0, reference.stderr || reference.stdout)
    const referenceOutput = JSON.parse(reference.stdout)
    const referenceRequest = fx.requests.slice(start).find((request) => JSON.stringify(request.messages).includes(goal))
    const piStart = fx.requests.length
    const candidate = await run(process.execPath, piArgs(fx, '--no-approve', '-p', `/skill:${skill} ${goal}`), { cwd: fx.cwd, env: fx.env })
    assert.equal(candidate.code, 0, candidate.stderr)
    const piRequest = fx.requests.slice(piStart).find((request) => JSON.stringify(request.messages).includes(goal))
    assert.ok(referenceRequest, `No Claude Code request carried the goal for ${skill}`)
    assert.ok(piRequest, `No Pi request carried the goal for ${skill}`)
    assert.ok(JSON.stringify(referenceRequest.messages).toLowerCase().includes(anchor.toLowerCase()), `Claude Code did not deliver ${skill}`)
    assert.ok(JSON.stringify(piRequest.messages).toLowerCase().includes(anchor.toLowerCase()), `Pi did not deliver ${skill}`)
    assert.equal(referenceOutput.result, result)
    assert.equal(candidate.stdout.trim(), result)
    if (file) {
      const read = (request) => JSON.stringify(request.messages.at(-1)).includes(fileMarker)
      assert.ok(fx.requests.slice(start, piStart).some(read), 'Claude Code read result missing')
      assert.ok(fx.requests.slice(piStart).some(read), 'Pi read result missing')
      assert.equal(await readFile(join(fx.cwd, file), 'utf8'), fileMarker)
    }
    assert.deepEqual(await readdir(fx.cwd), before)
    console.log(`${skill}: both hosts delivered the chosen skill body and goal and returned the fixture result${file ? ' after a real read' : ''}.`)
  }
} finally {
  await fx.close()
}
