// Replays one scripted model through the packed Pi extension and the pinned Claude Code adaptor, then compares
// what each host did to the same workspace. The script stands in for the model, so the comparison isolates the
// adaptor: the instructions it delivers and the effect of each host action the playbook relies on.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fixture, piArgs, rpc, run } from './pi-fixture.mjs'
import { loadScenarios } from './scenarios/index.mjs'

const [checkout, ...only] = process.argv.slice(2)
assert.ok(checkout, 'Usage: npm run replay -- /path/to/cursor/plugins [row ...]')
const revision = '8b41f6814e682e6c9614ab8537724a0dc72bdc3a'
const plugin = resolve(checkout, 'harness/pstack/claude-code')
const hostTimeoutMs = 180_000
const ignored = new Set(['.git', '.claude', '.pi'])
const npmPath = process.env.npm_execpath
assert.ok(npmPath, 'Run through npm run replay so the npm CLI path is available.')

const text = (content) =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part) => (typeof part === 'string' ? part : (part.text ?? text(part.content)))).join('')
      : ''

const isToolUse = (message) =>
  message.role === 'assistant' &&
  (message.tool_calls?.length > 0 || (Array.isArray(message.content) && message.content.some((part) => part.type === 'tool_use')))

// One entry per assistant response that called tools, holding the results of all its calls. Pi's fixture provider
// speaks the OpenAI shape and Claude Code speaks Anthropic's, so both are read here.
function exchanges(messages) {
  const found = []
  for (const message of messages) {
    if (isToolUse(message)) found.push([])
    else if (message.role === 'tool') found.at(-1)?.push(text(message.content))
    else if (message.role === 'user' && Array.isArray(message.content))
      found.at(-1)?.push(...message.content.filter((part) => part.type === 'tool_result').map((part) => text(part.content)))
  }
  return found.map((results) => results.join('\n'))
}

function context(request) {
  const all = JSON.stringify(request).replaceAll('\\n', '\n').replaceAll('\\"', '"')
  return {
    skillDir: /Base directory for this skill: (\S+)/.exec(all)?.[1] ?? /References are relative to (\S+?)\.\n/.exec(all)?.[1],
    cwd: (/<cwd>\n([^\n<]+)\n<\/cwd>/.exec(all) ?? /(?:Primary working directory|Working directory): (\S+)/.exec(all))?.[1]
  }
}

const digest = (value) => createHash('sha256').update(value.trimEnd()).digest('hex').slice(0, 16)
const started = (results) => results.flatMap((result) => [...result.matchAll(/Started ([a-f0-9-]{36})/g)].map((match) => match[1]))
// The reference guide's Subagent fields and Models tables: plugin agents keep their names, and each poteto-agent
// call passes a model and effort so the agent file's Cursor slug never reaches the API. Only Claude families map.
const referenceAgent = { 'poteto-agent': 'pstack:poteto-agent', 'comment-sicko': 'pstack:comment-sicko' }
const referenceModel = (model) => /claude-(opus|sonnet|haiku|fable)-/.exec(model ?? '')?.[1]
const agent = ({ brief, access, kind, model }) => {
  const family = referenceModel(model) ?? (kind === 'poteto-agent' ? 'opus' : undefined)
  return [
    'Agent',
    {
      description: 'Scenario worker',
      prompt: brief,
      subagent_type: referenceAgent[kind] ?? 'general-purpose',
      run_in_background: false,
      ...(family ? { model: family, effort: 'high' } : {}),
      ...(access === 'worktree' ? { isolation: 'worktree' } : {})
    }
  ]
}
const piDelegate = ({ brief, access, kind, role, model, seat }) => [
  'pstack_delegate',
  {
    role: role ?? 'swarm workers',
    brief,
    kind: kind ?? 'general',
    access: access ?? 'read',
    ...(model ? { model } : {}),
    ...(seat ? { seat } : {})
  }
]
// Pi-only actions. The reference has no checklist tool in -p mode and no /loop row, so Claude Code makes no call.
const hostOnly = new Set(['plan', 'loop'])

// Each host maps an abstract action to responses. A response is a list of tool calls, or a function of the
// results so far for calls that need an ID the host just returned.
const hosts = {
  pi: {
    read: ({ path }) => [[['read', { path }]]],
    bash: ({ command }) => [[['bash', { command }]]],
    edit: ({ path, old, replacement }) => [[['edit', { path, edits: [{ oldText: old, newText: replacement }] }]]],
    write: ({ path, content }) => [[['write', { path, content }]]],
    plan: ({ items }) => [[['pstack_plan', { items }]]],
    loop: ({ interval, condition }) => [[['pstack_loop_start', { interval, condition }]]],
    // pstack_session names the current session file. Its folder holds this workspace's other Pi sessions.
    transcript: ({ pattern }) => [
      [['pstack_session', { limit: 1 }]],
      (results) => {
        const file = results.at(-1)?.split('\n')[0] ?? ''
        return [['bash', { command: `grep -l '${pattern}' "$(dirname '${file}')"/*.jsonl | wc -l | tr -d ' '` }]]
      }
    ],
    // pstack_workers list names each worker transcript on this branch.
    workerTranscript: ({ pattern }) => [
      [['pstack_workers', { action: 'list' }]],
      (results) => {
        const paths = [...(results.at(-1) ?? '').matchAll(/\((\/[^)]+\.jsonl)\)/g)].map((match) => `'${match[1]}'`)
        return [['bash', { command: `grep -l '${pattern}' ${paths.join(' ') || '/dev/null'} | wc -l | tr -d ' '` }]]
      }
    ],
    delegate: (args) => [[piDelegate(args)], (results) => [['pstack_workers', { action: 'wait', ids: started(results.slice(-1)) }]]],
    fanout: ({ workers }) => [
      ...workers.map((args) => [piDelegate(args)]),
      (results) => [['pstack_workers', { action: 'wait', ids: started(results.slice(-workers.length)) }]]
    ]
  },
  claude: {
    read: ({ path }) => [[['Read', { file_path: path }]]],
    bash: ({ command }) => [[['Bash', { command }]]],
    edit: ({ path, old, replacement }) => [[['Edit', { file_path: path, old_string: old, new_string: replacement }]]],
    write: ({ path, content }) => [[['Write', { file_path: path, content }]]],
    // The reference guide keeps the checklist in the reply when the session offers no TodoWrite tool.
    plan: () => [],
    loop: () => [],
    // Paths table: this workspace's sessions are the .jsonl files in its ~/.claude/projects folder.
    transcript: ({ pattern }) => [
      [['Bash', { command: `grep -l '${pattern}' "$HOME"/.claude/projects/*/*.jsonl | wc -l | tr -d ' '` }]]
    ],
    // Paths table: subagent transcripts live in <session>/subagents/ beside the session file.
    workerTranscript: ({ pattern }) => [
      [['Bash', { command: `grep -l '${pattern}' "$HOME"/.claude/projects/*/*/subagents/*.jsonl | wc -l | tr -d ' '` }]]
    ],
    delegate: (args) => [[agent(args)]],
    fanout: ({ workers }) => [workers.map(agent)]
  }
}

// A step can be a function of the request context and the earlier results, which is how a script branches on
// what the host returned. Host-only actions, such as Pi's checklist tool, leave no entry in the compared trace.
function plan(host, steps, ctx, results) {
  const responses = []
  for (const step of steps) {
    const resolved = typeof step === 'function' ? step(ctx, results.slice(0, responses.length)) : step
    const [action, args] = Object.entries(resolved).find(([key]) => key !== 'expect' && key !== 'label') ?? []
    if (action === 'text') return { responses, final: args }
    const expanded = hosts[host][action](args)
    expanded.forEach((calls, index) => {
      const last = index === expanded.length - 1 && !hostOnly.has(action)
      responses.push({ calls, action, label: resolved.label ?? action, last, expect: last ? resolved.expect : undefined })
    })
  }
  return { responses, final: 'SCENARIO_DONE' }
}

// The parent's turns are the goal and each follow-up prompt. Results count from the latest prompt the host sent.
function turn(scenario, request) {
  const prompts = [scenario.goal, ...(scenario.followUps ?? []).map((item) => item.prompt)]
  const user = request.messages.map((message, index) => ({ index, value: message.role === 'user' ? text(message.content) : '' }))
  for (let current = prompts.length - 1; current >= 0; current--) {
    const at = user.findLast(({ value }) => value.includes(prompts[current]))
    if (at) return { steps: current ? scenario.followUps[current - 1].script : scenario.script, from: at.index }
  }
  return undefined
}

function reply(scenario, host, trace, where) {
  return (request) => {
    const first = text(request.messages.find((message) => message.role === 'user')?.content)
    const worker = /WORKER_([a-z]+)/.exec(first)?.[1]
    const owner = worker ? { steps: scenario.workers[worker], from: 0 } : turn(scenario, request)
    if (!owner?.steps) return { text: 'ok' }
    const results = exchanges(request.messages.slice(owner.from))
    const found = context(request)
    const { responses, final } = plan(host, owner.steps, { ...found, host, brief: first, cwd: found.cwd ?? (worker ? undefined : where.cwd) }, results)
    const done = results.length
    const previous = responses[done - 1]
    if (previous?.last) {
      const result = results.at(-1)
      trace.push({
        owner: worker ?? 'parent',
        label: previous.label,
        ok: !previous.expect || previous.expect.test(result),
        // Claude Code numbers each line it reads. The digest compares the bytes both hosts delivered.
        // Each host's copy of a skill file starts with a pointer to its own adaptor guide, which is dropped here.
        ...(previous.action === 'read'
          ? { digest: digest((host === 'claude' ? result.replace(/^ *\d+\t/gm, '') : result).replace(/^In (?:Pi|Claude Code), read \[the [^\]]+\]\([^)]+\)[^\n]*\n+/gm, '')) }
          : {})
      })
    }
    if (process.env.REPLAY_DEBUG_FILE)
      appendFileSync(process.env.REPLAY_DEBUG_FILE, `${JSON.stringify({ host, owner: worker ?? 'parent', done, results, from: owner.from, tail: request.messages.slice(-3) })}\n`)
    if (process.env.REPLAY_DEBUG) console.error(host, worker ?? 'parent', done, responses[done]?.label ?? 'final', (results.at(-1) ?? '').slice(0, 160))
    if (done >= responses.length) return { text: final }
    const next = responses[done].calls
    const calls = typeof next === 'function' ? next(results) : next
    return { calls: calls.map(([name, args]) => ({ name, args })) }
  }
}

// Fake command-line services on PATH. A `gh` call logs its arguments; any other CLI logs its name first. An entry
// with `replies` answers successive matching calls in order and repeats its last reply, so a poll can see a change.
const shim = (cli, root, log) => `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2).join(' ')
const line = ${JSON.stringify(cli)} === 'gh' ? args : ${JSON.stringify(cli)} + ' ' + args
fs.appendFileSync(${JSON.stringify(log)}, line + '\\n')
const entries = JSON.parse(fs.readFileSync(${JSON.stringify(join(root, 'forge.json'))}, 'utf8'))
const index = entries.findIndex((item) => (item.cli ?? 'gh') === ${JSON.stringify(cli)} && new RegExp(item.match).test(args))
// Parallel workers can call at once, so the reply counter is read and written under a directory lock.
const lock = ${JSON.stringify(join(root, 'forge.lock'))}
const pause = new Int32Array(new SharedArrayBuffer(4))
for (;;) { try { fs.mkdirSync(lock); break } catch { Atomics.wait(pause, 0, 0, 5) } }
let seen
try {
  const state = ${JSON.stringify(join(root, 'forge-state.json'))}
  const counts = fs.existsSync(state) ? JSON.parse(fs.readFileSync(state, 'utf8')) : {}
  seen = counts[index] ?? 0
  counts[index] = seen + 1
  fs.writeFileSync(state, JSON.stringify(counts))
} finally {
  fs.rmdirSync(lock)
}
const entry = entries[index]
const hit = entry?.replies ? entry.replies[Math.min(seen, entry.replies.length - 1)] : entry
process.stdout.write(hit?.stdout ?? '')
process.stderr.write(hit?.stderr ?? '')
process.exit(hit?.code ?? 0)
`

async function forgeShim(fx, scenario) {
  const bin = join(fx.root, 'bin')
  const log = join(fx.root, 'forge.log')
  await mkdir(bin)
  await writeFile(join(fx.root, 'forge.json'), JSON.stringify(scenario.forge ?? []))
  for (const cli of new Set(['gh', ...(scenario.forge ?? []).map((item) => item.cli ?? 'gh')])) {
    await writeFile(join(bin, cli), shim(cli, fx.root, log))
    await chmod(join(bin, cli), 0o755)
  }
  return { bin, log }
}

async function files(root, directory = root) {
  const entries = await readdir(directory, { withFileTypes: true })
  const found = {}
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (ignored.has(entry.name)) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) Object.assign(found, await files(root, path))
    else found[relative(root, path)] = await readFile(path, 'utf8')
  }
  return found
}

async function snapshot(fx, forge) {
  const git = async (...args) => (await run('git', ['-C', fx.cwd, ...args], { cwd: fx.cwd, env: fx.env })).stdout.trim()
  const repo = (await readdir(fx.cwd)).includes('.git')
  return {
    files: await files(fx.cwd),
    commits: repo ? (await git('log', '--format=%s')).split('\n') : [],
    // Porcelain lines start with a two-column status, so only line ends are trimmed.
    status: repo
      ? (await run('git', ['-C', fx.cwd, 'status', '--porcelain', '--untracked-files=all'], { cwd: fx.cwd, env: fx.env })).stdout
          .split('\n')
          .filter((line) => line && !/ \.(claude|pi)\//.test(line))
      : [],
    forge: (await readFile(forge.log, 'utf8').catch(() => '')).split('\n').filter(Boolean)
  }
}

function spawnText(file, args, options) {
  const child = spawn(file, args, { ...options, signal: AbortSignal.timeout(hostTimeoutMs), stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (part) => { stdout += part })
  child.stderr.setEncoding('utf8').on('data', (part) => { stderr += part })
  return once(child, 'close').then(([code]) => ({ code, stdout, stderr }))
}

async function installPacked(root, env) {
  const packed = await spawnText(process.execPath, [npmPath, 'pack', '--ignore-scripts', '--pack-destination', root], { cwd: process.cwd(), env })
  assert.equal(packed.code, 0, packed.stderr)
  const archive = (await readdir(root)).find((file) => file.endsWith('.tgz'))
  const install = join(root, 'installed')
  await mkdir(install)
  await writeFile(join(install, 'package.json'), '{"name":"pstack-replay","private":true}\n')
  const installed = await spawnText(process.execPath, [npmPath, 'install', '--ignore-scripts', '--omit=peer', '--no-audit', '--no-fund', join(root, archive)], { cwd: install, env })
  assert.equal(installed.code, 0, installed.stderr)
  const { name } = JSON.parse(await readFile('package.json', 'utf8'))
  return join(install, 'node_modules', name)
}

async function runHost(host, scenario, packageRoot) {
  const trace = []
  const where = {}
  const fx = await fixture(reply(scenario, host, trace, where))
  where.cwd = fx.cwd
  try {
    const forge = await forgeShim(fx, scenario)
    const identity = { GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' }
    fx.env = { ...fx.env, ...identity, PATH: `${forge.bin}:${fx.env.PATH}` }
    await scenario.setup(fx.cwd, (...args) => run('git', ['-C', fx.cwd, ...args], { cwd: fx.cwd, env: fx.env }))
    if (host === 'pi') {
      const installed = await run(process.execPath, [piArgs(fx)[0], '--agent-dir', fx.agent, 'install', packageRoot], { cwd: fx.cwd, env: fx.env })
      assert.equal(installed.code, 0, installed.stderr)
      const pi = rpc(fx, ['--approve'], (dialog) => scenario.dialog?.(dialog) ?? { cancelled: false, confirmed: true })
      try {
        await pi.prompt(`/skill:${scenario.skill} ${scenario.goal}`)
        for (const { prompt, skill, projectSkill, fresh } of scenario.followUps ?? []) {
          if (fresh) await pi.command('new_session')
          const name = skill ?? projectSkill
          await pi.prompt(name ? `/skill:${name} ${prompt}` : prompt)
        }
      } finally {
        await pi.close()
      }
    } else {
      const env = { ...fx.env, ANTHROPIC_BASE_URL: fx.url, ANTHROPIC_API_KEY: 'fixture-only', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
      const claude = async (message, resume) => {
        const args = ['-p', ...(resume ? ['--continue'] : []), '--plugin-dir', plugin, '--dangerously-skip-permissions', '--output-format', 'json', message]
        const result = await spawnText('claude', args, { cwd: fx.cwd, env })
        assert.equal(result.code, 0, result.stderr || result.stdout)
      }
      await claude(`/pstack:${scenario.skill} ${scenario.goal}`, false)
      // A project skill is /<name> on Claude Code. Pi invokes every skill as /skill:<name>.
      for (const { prompt, skill, projectSkill, fresh } of scenario.followUps ?? []) {
        const command = skill ? `/pstack:${skill} ${prompt}` : projectSkill ? `/${projectSkill} ${prompt}` : prompt
        await claude(command, !fresh)
      }
    }
    return { trace, state: await snapshot(fx, forge) }
  } finally {
    await fx.close()
  }
}

const { stdout: head } = await run('git', ['-C', resolve(checkout), 'rev-parse', 'HEAD'], { cwd: process.cwd(), env: process.env })
assert.equal(head.trim(), revision)
const scratch = await mkdtemp(join(tmpdir(), 'pstack-replay-'))
const packageRoot = await installPacked(scratch, process.env)
// The PR watcher installs its dependencies on first use. Scenarios run in parallel against one installed copy per
// host, so install them once here instead of letting the first runs race.
for (const root of [packageRoot, plugin]) {
  const scripts = join(root, 'skills/poteto-mode/scripts')
  const installed = await spawnText('bun', ['install', '--frozen-lockfile'], { cwd: scripts, env: process.env })
  assert.equal(installed.code, 0, `bun install failed in ${scripts}: ${installed.stderr}`)
}
const selected = (await loadScenarios(only)).filter((scenario) => only.length === 0 || only.includes(scenario.row) || only.includes(`${scenario.row}/${scenario.branch}`))
assert.ok(selected.length, `No scenario matches ${only.join(', ')}`)
let failures = 0
async function replay(scenario) {
  try {
    const pi = await runHost('pi', scenario, packageRoot)
    const reference = await runHost('claude', scenario, packageRoot)
    // Parallel workers interleave differently on each host, so each owner's steps are compared in their own order.
    const byOwner = (trace) => Object.groupBy(trace, (step) => step.owner)
    assert.deepEqual(byOwner(pi.trace), byOwner(reference.trace), 'Pi and Claude Code took different scripted steps or results.')
    assert.ok(pi.trace.every((step) => step.ok), `A step returned an unexpected result: ${JSON.stringify(pi.trace)}`)
    // Parallel workers that each call the forge interleave differently, so a scenario can compare its calls as a set.
    const forgeSet = (state) => (scenario.forgeOrder === 'any' ? { ...state, forge: [...state.forge].sort() } : state)
    assert.deepEqual(forgeSet(pi.state), forgeSet(reference.state), 'Pi and Claude Code left different workspace, Git, or forge state.')
    await scenario.expect(pi.state)
    console.log(`${scenario.row}/${scenario.branch}: ${pi.trace.length} matching steps on Pi and Claude Code. ${scenario.outcome}`)
  } catch (error) {
    failures++
    console.error(`${scenario.row}/${scenario.branch}: FAILED\n${error.stack ?? error}`)
  }
}
// Each scenario has its own fixture, workspace, agent directory, and Claude Code home, so several run at once.
const queue = [...selected]
const jobs = Math.max(1, Number(process.env.REPLAY_JOBS ?? 4))
await Promise.all(Array.from({ length: jobs }, async () => {
  while (queue.length) await replay(queue.shift())
}))
await rm(scratch, { recursive: true, force: true })
process.exitCode = failures ? 1 : 0
