import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fixture, piArgs, rpc, run } from './pi-fixture.mjs'

const role = 'swarm workers'
const marker = 'PSTACK_FIXTURE_FILE_READ_ON_DISK'
const denied = 'PSTACK_PRIVATE_FILE_MUST_NOT_ESCAPE'
const workerPath = 'probe.txt'
const ancestor = process.cwd()
const installedVersion = JSON.parse(await readFile('node_modules/@earendil-works/pi-coding-agent/package.json')).version
// Usage: test:package -- [--tarball <tgz>] [--tarball-out <tgz>] [version ...]. Several versions share one packed
// tarball, which --tarball-out keeps for publishing.
const { values: options, positionals: versions } = parseArgs({
  allowPositionals: true,
  options: { tarball: { type: 'string' }, 'tarball-out': { type: 'string' } }
})
const requiredVersion = versions[0] ?? installedVersion
const npmArgs = process.env.npm_execpath
// Packing and installing the full package takes longer than 20 seconds on Windows runners.
const npmTimeoutMs = 300_000
let installedRoot
const tools = (name, args) => ({ calls: [{ name, args }] })
const resultText = (message) => typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content)
const isFixtureTask = (text) => text?.match(/PSTACK_CASE_[A-Z_]+/)?.[0] ?? ''

function respond({ messages, tools: declared }, response) {
  const user = messages.findLast((message) => message.role === 'user')
  const last = messages.at(-1)
  const task = isFixtureTask(resultText(user))
  if (task === 'PSTACK_CASE_ROUTE' && last.role !== 'tool') {
    const name = resultText(user).match(/PSTACK_CASE_ROUTE ([a-z-]+)/)?.[1]
    assert.ok(resultText(user).includes('The Principles section below grounds'), 'Mode instructions did not reach model')
    return tools('read', { path: join(installedRoot, 'skills', 'poteto-mode', 'playbooks', `${name}.md`) })
  }
  if (task === 'PSTACK_CASE_CHILD_STALL') {
    response.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders()
    return undefined
  }
  if (task === 'PSTACK_CASE_CHILD_FAIL') return { error: 'fixture provider rejected child' }
  if (task.startsWith('PSTACK_CASE_CHILD_')) {
    assert.deepEqual(declared?.map((entry) => entry.function.name), task === 'PSTACK_CASE_CHILD_WRITE'
      ? ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']
      : ['read'])
    if (last.role !== 'tool') {
      if (task === 'PSTACK_CASE_CHILD_WRITE') return tools('write', { path: 'worker-result.txt', content: marker })
      return tools('read', { path: task === 'PSTACK_CASE_CHILD_ESCAPE' ? 'symlink.txt' : workerPath })
    }
    return { text: `Child result: ${resultText(last)}` }
  }
  if (task === 'PSTACK_CASE_PLAN' && last.role !== 'tool') {
    return tools('pstack_plan', { items: [{ status: 'in_progress', content: 'Read the fixture' }] })
  }
  if (task === 'PSTACK_CASE_ASK' && last.role !== 'tool') {
    return tools('pstack_ask', { question: 'Include the optional check?', choices: ['Include', 'Decline'] })
  }
  if (task === 'PSTACK_CASE_SESSION' && last.role !== 'tool') return tools('pstack_session', { limit: 8 })
  if (task === 'PSTACK_CASE_LIST' && last.role !== 'tool') return tools('pstack_workers', { action: 'list' })
  if (last.role === 'user' && isFixtureTask(resultText(last)) === 'PSTACK_CASE_HEARTBEAT') return tools('pstack_loop_stop', {})
  if (['PSTACK_CASE_DELEGATE', 'PSTACK_CASE_ESCAPE', 'PSTACK_CASE_STALL', 'PSTACK_CASE_RETRY', 'PSTACK_CASE_WRITE', 'PSTACK_CASE_RESUME'].includes(task)) {
    return delegateReply(task, messages.slice(messages.lastIndexOf(user) + 1), last)
  }
  return { text: last.role === 'tool' ? `Parent observed: ${resultText(last)}` : 'fixture response' }
}

function delegateReply(task, messages, last) {
  const brief = {
    PSTACK_CASE_DELEGATE: 'PSTACK_CASE_CHILD_READ',
    PSTACK_CASE_ESCAPE: 'PSTACK_CASE_CHILD_ESCAPE',
    PSTACK_CASE_STALL: 'PSTACK_CASE_CHILD_STALL',
    PSTACK_CASE_RETRY: 'PSTACK_CASE_CHILD_FAIL',
    PSTACK_CASE_WRITE: 'PSTACK_CASE_CHILD_WRITE',
    PSTACK_CASE_RESUME: 'PSTACK_CASE_CHILD_RESUME'
  }[task]
  if (last.role === 'user') {
    const resume = resultText(last).match(/resume ([0-9a-f-]{36})/)?.[1]
    return tools('pstack_delegate', { role, brief, ...(task === 'PSTACK_CASE_WRITE' ? { access: 'worktree' } : {}), ...(resume ? { resume } : {}) })
  }
  const content = resultText(last)
  const id = content?.match(/Started ([0-9a-f-]{36})/)?.[1]
  if (id) return tools('pstack_workers', { action: 'wait', ids: [id] })
  if (task === 'PSTACK_CASE_RETRY' && content.includes(' failed:') &&
    !messages.some((message) => message.tool_calls?.some((call) => call.function.arguments.includes('PSTACK_CASE_CHILD_READ')))) {
    return tools('pstack_delegate', { role, brief: 'PSTACK_CASE_CHILD_READ' })
  }
  return { text: `Parent observed: ${content}` }
}

function toolEvents(records, tool) {
  return records.filter((record) => record.type === 'tool_execution_end' && (tool === undefined || record.toolName === tool))
}
const toolText = (records, tool) => JSON.stringify(toolEvents(records, tool))

async function pack(npm, directory) {
  const packed = await npm(['pack', '--ignore-scripts', '--pack-destination', directory], ancestor)
  assert.equal(packed.code, 0, packed.stderr)
  const archives = (await readdir(directory)).filter((file) => file.endsWith('.tgz'))
  assert.equal(archives.length, 1, 'Expected exactly one tarball in the pack directory.')
  return join(directory, archives[0])
}

async function installPacked(fx) {
  assert.ok(npmArgs, 'Run through npm run test:package so the npm CLI path is available.')
  const npm = (args, cwd) => run(process.execPath, [npmArgs, ...args], { cwd, env: fx.env, timeout: npmTimeoutMs })
  const archive = options.tarball ?? (await pack(npm, fx.root))
  if (options['tarball-out']) await copyFile(archive, resolve(options['tarball-out']))
  const { name } = JSON.parse(await readFile(join(ancestor, 'package.json'), 'utf8'))
  const install = join(fx.root, 'installed')
  await mkdir(install)
  await writeFile(join(install, 'package.json'), '{"name":"pstack-package-test","private":true}\n')
  const installed = await npm(['install', '--ignore-scripts', '--omit=peer', '--no-audit', '--no-fund', archive], install)
  assert.equal(installed.code, 0, installed.stderr)
  if (requiredVersion !== installedVersion) {
    const host = join(fx.root, 'pi-host')
    await mkdir(host)
    await writeFile(join(host, 'package.json'), '{"name":"pi-host-test","private":true}\n')
    const result = await npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', `@earendil-works/pi-coding-agent@${requiredVersion}`], host)
    assert.equal(result.code, 0, result.stderr)
    fx.cli = join(host, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')
  }
  const packageRoot = join(install, 'node_modules', name)
  const piInstall = await run(process.execPath, [piArgs(fx)[0], '--agent-dir', fx.agent, 'install', packageRoot], { cwd: fx.cwd, env: fx.env })
  assert.equal(piInstall.code, 0, piInstall.stderr)
  return packageRoot
}

async function checkDiscovery(pi, packageRoot) {
  const { commands } = await pi.command('get_commands')
  const names = new Set(commands.filter((item) => item.sourceInfo.baseDir === packageRoot).map((item) => item.name))
  const atlasCommands = 'poteto-mode setup-pstack poteto-help in-your-own-words sharpen reframe how why recall ketchup ketchup-video blast-radius architect arena swarm interrogate automate-me make-bot-ui reflect correct no-prose teach tdd benchmark-checklist no-comments typescript-best-practices figure-it-out show-me-your-work create-verification-skill maintain-verification-skill create-formal-verification-skill maintain-formal-verification-skill statechart unslop bro technical-writing'
  for (const name of atlasCommands.split(' ')) assert.ok(names.has(`skill:${name}`), `Missing ${name}`)
  assert.equal([...names].filter((name) => name.startsWith('skill:principle-')).length, 24)
  for (const name of ['pstack-mode', 'setup-pstack', 'pstack-loop']) assert.ok(names.has(name), name)
}

async function checkPlaybookInstructions(pi) {
  const playbooks = new Map(Object.entries({
    investigation: 'No PR', 'bug-fix': 'Reproduce', 'perf-issue': 'baseline', hillclimb: 'hypothesis',
    'runtime-forensics': 'live', 'trace-forensics': 'trace', feature: 'architect', refactoring: 'pin',
    prototype: 'throwaway', 'visual-parity': 'baseline', 'authoring-a-skill': 'create-skill', eval: 'blind',
    babysit: 'threads-only', shipping: 'contiguous', 'autonomous-run': 'predicate', 'autopilot-full': 'merge',
    'autopilot-stack': 'do not merge', 'session-pickup': 'resume point', 'pause-safely': 'wip:',
    'multi-phase-plan': 'explicit', 'worktree-cleanup': 'uncommitted edits', 'opening-a-pr': 'draft: false'
  }))
  for (const [name, expected] of playbooks) {
    const records = await pi.prompt(`/poteto-mode PSTACK_CASE_ROUTE ${name}`)
    const read = toolEvents(records, 'read')
    assert.equal(read.length, 1, name)
    assert.equal(read[0].isError, false, name)
    assert.ok(toolText(records, 'read').toLowerCase().includes(expected.toLowerCase()), `Missing reference instruction in ${name}: ${expected}`)
  }
}

async function checkMode(pi, fx) {
  await pi.prompt('ordinary turn before activation')
  assert.doesNotMatch(JSON.stringify(fx.requests.at(-1)), /The Principles section below grounds/)
  await pi.prompt('/pstack-mode on')
  await pi.prompt('persistent mode goal')
  assert.match(JSON.stringify(fx.requests.at(-1)), /The Principles section below grounds/)
  const { sessionFile } = await pi.command('get_state')
  await pi.command('new_session')
  await pi.prompt('new session goal')
  assert.doesNotMatch(JSON.stringify(fx.requests.at(-1)), /The Principles section below grounds/)
  await pi.command('switch_session', { sessionPath: sessionFile })
  await pi.prompt('resumed mode goal')
  assert.match(JSON.stringify(fx.requests.at(-1)), /The Principles section below grounds/)
  await pi.prompt('/pstack-mode off')
  await pi.prompt('disabled mode goal')
  assert.doesNotMatch(JSON.stringify(fx.requests.at(-1)), /The Principles section below grounds/)
  await pi.prompt('/poteto-mode one-shot workflow goal')
  const request = JSON.stringify(fx.requests.at(-1))
  assert.match(request, /The Principles section below grounds/)
  assert.match(request, /one-shot workflow goal/)
}

async function checkSetup(pi, fx, answer) {
  const path = join(fx.agent, 'pstack', 'role-settings.json')
  await pi.prompt('/setup-pstack')
  await assert.rejects(access(path), { code: 'ENOENT' })
  answer.setup = true
  await pi.prompt('/skill:setup-pstack')
  const value = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(value.budget, 'small')
  assert.deepEqual(value.roles[role], ['fixture/claude-opus-5-5:off'])
  assert.equal(answer.invalidEdits, 1)
  assert.equal(answer.keptEdit, true, 'Setup must reopen the editor with the submitted text after an invalid value.')
  answer.setup = false
}

async function resumeReaches(pi, id) {
  const records = await pi.prompt(`PSTACK_CASE_RESUME resume ${id}`)
  const started = toolEvents(records, 'pstack_delegate')[0]
  assert.equal(started?.isError, false, toolText(records, 'pstack_delegate'))
  assert.match(toolText(records, 'pstack_workers'), new RegExp(marker))
  assert.match(await readFile(started.result.details.file, 'utf8'), /PSTACK_CASE_CHILD_READ/)
}

// A worker started before /clone or /fork stays resumable. Legacy v1 refs carry no session field and resolve
// through Pi's parentSession chain, but only for parents inside this workspace's session directory.
async function checkLineage(pi, fx, id, sessionFile) {
  await pi.command('clone')
  await resumeReaches(pi, id)
  const listed = toolEvents(await pi.prompt('PSTACK_CASE_LIST'), 'pstack_workers')[0]?.result?.content?.[0]?.text ?? ''
  const path = listed.match(new RegExp(`${id} read: [a-z ]+ \\(([^)]+)\\)`))?.[1]
  assert.ok(path && (await access(path).then(() => true, () => false)), listed)
  await pi.command('switch_session', { sessionPath: sessionFile })
  const { messages } = await pi.command('get_fork_messages')
  await pi.command('fork', { entryId: messages.find((message) => message.text.startsWith('PSTACK_CASE_RESUME')).entryId })
  await resumeReaches(pi, id)
  const lines = (await readFile(sessionFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
  const legacy = lines.map((entry) => {
    if (entry.customType !== 'pstack.worker.v2') return entry
    const { session, ...data } = entry.data
    assert.ok(session)
    return { ...entry, customType: 'pstack.worker.v1', data }
  })
  assert.ok(legacy.some((entry) => entry.customType === 'pstack.worker.v1'))
  const save = async (path, entries) => {
    await writeFile(path, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`)
    return path
  }
  const legacyFile = await save(sessionFile.replace(/\.jsonl$/, '-legacy.jsonl'), legacy)
  await pi.command('switch_session', { sessionPath: legacyFile })
  await resumeReaches(pi, id)
  await pi.command('switch_session', { sessionPath: legacyFile })
  await pi.command('clone')
  await resumeReaches(pi, id)
  const [header, ...entries] = legacy
  const outside = await save(join(fx.root, 'outside-session.jsonl'), legacy)
  const stranger = { ...header, id: '01a00000-0000-7000-8000-000000000000', parentSession: outside }
  await pi.command('switch_session', { sessionPath: await save(sessionFile.replace(/\.jsonl$/, '-stranger.jsonl'), [stranger, ...entries]) })
  const refused = await pi.prompt(`PSTACK_CASE_RESUME resume ${id}`)
  assert.match(toolText(refused, 'pstack_delegate'), /not reachable/)
  await pi.command('switch_session', { sessionPath: sessionFile })
}

async function checkDelegation(pi, fx, packageRoot, answer) {
  const completed = await pi.prompt('PSTACK_CASE_DELEGATE')
  assert.match(toolText(completed, 'pstack_workers'), new RegExp(marker))
  const initial = toolEvents(completed, 'pstack_delegate')[0]?.result.details
  assert.ok(initial?.id)
  const transcript = await readFile(initial.file, 'utf8')
  assert.match(transcript, /Read .*worker\.md before anything else\./)
  // The transcript is JSON lines, so a Windows path appears with each backslash escaped.
  assert.ok(transcript.includes(JSON.stringify(packageRoot).slice(1, -1)))
  const { sessionFile } = await pi.command('get_state')
  await pi.command('new_session')
  await pi.command('switch_session', { sessionPath: sessionFile })
  const resumed = await pi.prompt(`PSTACK_CASE_RESUME resume ${initial.id}`)
  assert.match(toolText(resumed, 'pstack_workers'), new RegExp(marker))
  assert.match(await readFile(toolEvents(resumed, 'pstack_delegate')[0].result.details.file, 'utf8'), /PSTACK_CASE_CHILD_READ/)
  await checkLineage(pi, fx, initial.id, sessionFile)
  if (process.platform !== 'win32') {
    const escape = await pi.prompt('PSTACK_CASE_ESCAPE')
    assert.match(toolText(escape, 'pstack_workers'), /outside the delegate scope/)
    assert.doesNotMatch(toolText(escape), new RegExp(denied))
  }
  const retried = await pi.prompt('PSTACK_CASE_RETRY')
  assert.deepEqual(toolEvents(retried, 'pstack_workers').flatMap((event) => event.result.details.jobs.map((job) => job.state)), ['failed', 'complete'])
  const cursor = pi.records.length
  const turn = pi.prompt('PSTACK_CASE_STALL')
  await pi.wait((record) => record.type === 'tool_execution_start' && record.toolName === 'pstack_workers', cursor)
  await pi.command('abort')
  const cancelled = await turn
  assert.ok(cancelled.some((record) => record.type === 'agent_settled' && record.aborted))
  const refused = await pi.prompt('PSTACK_CASE_WRITE')
  assert.match(toolText(refused, 'pstack_delegate'), /did not approve/)
  answer.write = true
  const written = await pi.prompt('PSTACK_CASE_WRITE')
  const target = toolEvents(written, 'pstack_delegate')[0].result.details.cwd
  assert.equal(await readFile(join(target, 'worker-result.txt'), 'utf8'), marker)
  await assert.rejects(access(join(fx.cwd, 'worker-result.txt')), { code: 'ENOENT' })
  answer.write = false
}

async function main() {
  const fx = await fixture(respond)
  const answer = { setup: false, invalidEdits: 0, write: false }
  let pi
  try {
    await writeFile(join(fx.cwd, workerPath), marker)
    await writeFile(join(fx.root, 'private.txt'), denied)
    if (process.platform !== 'win32') await symlink(join(fx.root, 'private.txt'), join(fx.cwd, 'symlink.txt'))
    const git = async (...args) => {
      const result = await run('git', args, { cwd: fx.cwd, env: fx.env })
      assert.equal(result.code, 0, result.stderr)
    }
    await git('init', '-q')
    await git('add', workerPath)
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')
    installedRoot = await installPacked(fx)
    pi = rpc(fx, ['--approve'], (dialog) => {
      if (dialog.method === 'select' && dialog.title.startsWith('Pstack reasoning')) {
        return answer.setup ? { cancelled: false, value: dialog.options[2] } : {}
      }
      if (dialog.method === 'editor') {
        if (answer.invalidEdits === 0) {
          answer.invalidEdits++
          const value = JSON.parse(dialog.prefill)
          value.roles[role] = ['fixture/not-a-model:xhigh']
          return { cancelled: false, value: JSON.stringify(value) }
        }
        const value = JSON.parse(dialog.prefill)
        if (value.roles[role]?.[0] !== 'fixture/not-a-model:xhigh') return { cancelled: false, value: dialog.prefill }
        answer.keptEdit = true
        value.roles[role] = ['fixture/claude-opus-5-5:off']
        return { cancelled: false, value: JSON.stringify(value) }
      }
      if (dialog.method === 'select') return { cancelled: false, value: 'Decline' }
      return { cancelled: false, confirmed: dialog.title === 'Save pstack models?' ||
        (dialog.title.startsWith('Allow a writable') && answer.write) }
    })
    await checkDiscovery(pi, installedRoot)
    await checkMode(pi, fx)
    await pi.command('new_session')
    await checkPlaybookInstructions(pi)
    await pi.command('new_session')
    await checkSetup(pi, fx, answer)
    assert.match(toolText(await pi.prompt('PSTACK_CASE_PLAN'), 'pstack_plan'), /Read the fixture/)
    assert.match(toolText(await pi.prompt('PSTACK_CASE_ASK'), 'pstack_ask'), /Decline/)
    assert.match(toolText(await pi.prompt('PSTACK_CASE_SESSION'), 'pstack_session'), /Active branch/)
    await checkDelegation(pi, fx, installedRoot, answer)
    const cursor = pi.records.length
    await pi.prompt('/pstack-loop 1s PSTACK_CASE_HEARTBEAT')
    await pi.wait((record) => record.type === 'tool_execution_end' && record.toolName === 'pstack_loop_stop', cursor)
    await pi.wait((record) => record.type === 'agent_settled', cursor)
    assert.match(JSON.stringify(await pi.prompt('/pstack-loop status')), /heartbeat is stopped/)
    const json = await run(process.execPath, piArgs(fx, '--mode', 'json', '--no-approve', '/skill:bro PSTACK_PRINT'), { cwd: fx.cwd, env: fx.env })
    assert.equal(json.code, 0, json.stderr)
    assert.ok(json.stdout.split('\n').filter(Boolean).map(JSON.parse).some((entry) => entry.type === 'agent_settled'))
    const print = await run(process.execPath, piArgs(fx, '-p', '--no-approve', '/setup-pstack'), { cwd: fx.cwd, env: fx.env })
    assert.equal(print.code, 0, print.stderr)
    assert.match(print.stderr, /Setup needs an interactive Pi session with model and approval dialogs\. No model settings were written\./)
    console.log(`Pi ${requiredVersion}: packed discovery, mode, 22 playbook reads, setup, checklist, operator choice, session, delegation, retry, abort, worktree, heartbeat, JSON and print checks passed.`)
  } finally {
    try { await pi?.close() } finally { await fx.close() }
  }
}

if (versions.length > 1) {
  assert.ok(npmArgs, 'Run through npm run test:package so the npm CLI path is available.')
  const directory = await mkdtemp(join(tmpdir(), 'pstack-pack-'))
  try {
    const npm = (args, cwd) => run(process.execPath, [npmArgs, ...args], { cwd, env: process.env, timeout: npmTimeoutMs })
    const archive = options.tarball ? resolve(options.tarball) : await pack(npm, directory)
    if (options['tarball-out']) await copyFile(archive, resolve(options['tarball-out']))
    for (const version of versions) {
      const child = spawnSync(process.execPath, [process.argv[1], '--tarball', archive, version], { stdio: 'inherit' })
      assert.equal(child.status, 0, `The packed replay failed on Pi ${version}.`)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
} else {
  await main()
}
