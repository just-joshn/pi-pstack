// Every model decision in pstack, such as which route, skill, or principle leaf to consult, is made from the same
// inputs on both hosts: the invoked skill's body and the list of skills the model may load on its own. This script
// invokes each pinned skill on Pi and on the Claude Code reference and compares those inputs.
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fixture, piArgs, run } from './pi-fixture.mjs'

const checkout = process.argv[2]
assert.ok(checkout, 'Usage: node scripts/compare-instructions.mjs /path/to/cursor/plugins')
const revision = '8b41f6814e682e6c9614ab8537724a0dc72bdc3a'
const plugin = resolve(checkout, 'harness/pstack/claude-code')
// poteto-mode names deslop, control-cli, and control-ui from cursor-team-kit. The Pi package bundles those three.
const teamKit = resolve(checkout, 'cursor-team-kit')
const bundled = ['control-cli', 'control-ui', 'deslop']
const concurrency = 4
// The one deliberate rewrite. Pi runs setup as a native command, which test/integration/setup.test.ts checks
// against each upstream setup-pstack step, so the model gets a pointer to it instead of the file-writing steps.
const adapted = { 'setup-pstack': /^# Setup pstack\n\nRun `\/setup-pstack` in Pi to discover models and confirm the role table\./ }

// Pi lists skills as XML, so it escapes quotes in descriptions.
const xmlText = (value) =>
  value.replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
const unescape = (value) => JSON.stringify(value).replaceAll('\\n', '\n').replaceAll('\\"', '"')
// Each host adds one paragraph that points at its own adaptor guide. Everything else must match.
const body = (value) =>
  value
    .replace(/^In (?:Pi|Claude Code|OpenCode), read \[the [^\]]+\]\([^)]+\)[^\n]*\n+/gm, '')
    .replace(/\s+$/, '')

function delivered(request, host, skill) {
  const all = unescape(request.messages)
  if (host === 'pi') return body(new RegExp(`<skill name="${skill}" location="[^"]+">\\nReferences are relative to [^\\n]+\\.\\n\\n([\\s\\S]*?)\\n</skill>`).exec(all)?.[1] ?? '')
  return body(/Base directory for this skill: [^\n]+\n\n([\s\S]*?)\n*ARGUMENTS: /.exec(all)?.[1] ?? '')
}

function visible(request, host) {
  const all = unescape(request)
  if (host === 'pi')
    return Object.fromEntries(
      [...all.matchAll(/<name>([^<]+)<\/name>\s*<description>([^<]*)<\/description>/g)].map((m) => [m[1], xmlText(m[2].trim())])
    )
  const listing = all.slice(all.indexOf('The following skills are available for use with the Skill tool:'))
  return Object.fromEntries(
    [...listing.matchAll(/^- (?:pstack|cursor-team-kit):([a-z0-9-]+): ([^\n]*)/gm)]
      .filter((m) => m[0].startsWith('- pstack:') || bundled.includes(m[1]))
      .map((m) => [m[1], m[2].trim()])
  )
}

const { stdout: head } = await run('git', ['-C', resolve(checkout), 'rev-parse', 'HEAD'], { cwd: process.cwd(), env: process.env })
assert.equal(head.trim(), revision)
const skills = (await readdir(join(plugin, 'skills'), { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
const fx = await fixture(() => ({ text: 'PSTACK_INSTRUCTIONS_FIXTURE' }))
const failures = []
try {
  const installed = await run(process.execPath, [piArgs(fx)[0], '--agent-dir', fx.agent, 'install', process.cwd()], { cwd: fx.cwd, env: fx.env })
  assert.equal(installed.code, 0, installed.stderr)
  const env = { ...fx.env, ANTHROPIC_BASE_URL: fx.url, ANTHROPIC_API_KEY: 'fixture-only', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
  const request = (marker) => fx.requests.find((item) => unescape(item.messages).includes(marker))
  let catalog
  const compare = async (skill) => {
    const marker = `PSTACK_INSTRUCTIONS_${skill}`
    const reference = await run('claude', ['-p', '--plugin-dir', plugin, '--plugin-dir', teamKit, '--dangerously-skip-permissions', `/pstack:${skill} ${marker}`], { cwd: fx.cwd, env })
    const candidate = await run(process.execPath, piArgs(fx, '--no-approve', '-p', `/skill:${skill} ${marker}`), { cwd: fx.cwd, env: fx.env })
    const sent = { claude: request(`ARGUMENTS: ${marker}`), pi: fx.requests.find((item) => unescape(item.messages).includes(`</skill>\n\n${marker}`)) }
    if (reference.code !== 0 || candidate.code !== 0 || !sent.claude || !sent.pi) {
      failures.push(`${skill}: a host did not deliver the skill (${reference.stderr || candidate.stderr})`)
      return
    }
    const [expected, actual] = [delivered(sent.claude, 'claude', skill), delivered(sent.pi, 'pi', skill)]
    if (adapted[skill]) {
      if (!adapted[skill].test(actual)) failures.push(`${skill}: the adapted body changed`)
    } else if (!expected || expected !== actual) {
      const [left, right] = [expected.split('\n'), actual.split('\n')]
      const line = left.findIndex((value, index) => value !== right[index])
      failures.push(`${skill}: delivered bodies differ at line ${line + 1}:\n  Claude Code: ${left[line]}\n  Pi: ${right[line]}`)
    }
    catalog ??= { claude: visible(sent.claude, 'claude'), pi: visible(sent.pi, 'pi') }
  }
  for (let index = 0; index < skills.length; index += concurrency) await Promise.all(skills.slice(index, index + concurrency).map(compare))
  assert.deepEqual(catalog.pi, catalog.claude, 'The model-visible pstack skills or their descriptions differ.')
  assert.deepEqual(failures, [])
  console.log(`${skills.length} skills: identical bodies on both hosts. Model-visible skills on both hosts: ${Object.keys(catalog.pi).join(', ')}.`)
} finally {
  await fx.close()
}
