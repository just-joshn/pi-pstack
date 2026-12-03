import { access, chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { delimiter, join, relative, sep } from 'node:path'

import { beforeAll, expect, onTestFinished, test, vi } from 'vitest'

import { checkJob, projectSkills, sharedSkills } from '../../src/jobs/job-check.ts'
import { packageRoot, srcDir } from '../../src/lib/resources.ts'
import { sandbox } from './host.ts'
import { spawned } from './support.ts'

vi.mock('node:fs/promises', { spy: true })

const fakePi = `const lines = require("node:readline").createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const { id } = JSON.parse(line);
  const scope = require("node:fs").existsSync(".pi/settings.json") ? "project" : "user";
  const commands = ${JSON.stringify(sharedSkills)}.map((s) => ({ name: "skill:" + s, sourceInfo: { scope, path: "/pstack/" + s + "/SKILL.md" } }));
  console.log(JSON.stringify({ type: "response", id: "other", success: true, data: {} }));
  console.log(JSON.stringify({ type: "response", id, success: true, data: { commands: [...commands, "noise"] } }));
});
setTimeout(() => {}, 60000);
`
const git = (cwd: string, ...args: string[]) => spawned('git', ['-C', cwd, ...args])
const pack = '.pi/automations/benny'
const piBinKey = 'PSTACK_PI_BIN'
const answerTimeoutMs = 300
const stallCeilingMs = 5000

async function target(files: string[], instructions = 'Read `.pi/benny/configuration.yaml`.') {
  const dir = await mkdtemp(join(sandbox, 'job-check-'))
  const origin = join(dir, 'origin')
  await git(dir, 'init', '--quiet', '--initial-branch=main', origin)
  await Promise.all(
    files.map(async (file) => {
      await mkdir(join(origin, file, '..'), { recursive: true })
      await writeFile(join(origin, file), 'x')
    })
  )
  await git(origin, 'add', '.')
  await git(origin, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'm')
  const clone = join(dir, 'clone')
  await git(dir, 'clone', '--quiet', origin, clone)
  const fake = join(dir, 'fake-pi.cjs')
  await writeFile(fake, fakePi)
  const job = join(dir, 'benny-triage.job.json')
  const config = { sourceChannel: 'C1', defaultBranch: 'main' }
  const fields = { kind: 'benny-triage', cwd: clone, tools: ['mcp__slack__*'], config }
  await writeFile(job, JSON.stringify({ version: 1, enabled: false, instructions, ...fields }))
  return { clone, fake, job }
}
const packFiles = (await readdir(join(packageRoot, 'automations', 'benny'), { recursive: true, withFileTypes: true }))
  .filter((e) => e.isFile())
  .map((e) =>
    [pack, ...relative(join(packageRoot, 'automations', 'benny'), join(e.parentPath, e.name)).split(sep)].join('/')
  )
const complete = ['.pi/settings.json', '.pi/benny/configuration.yaml', ...packFiles]

let positiveTarget: Awaited<ReturnType<typeof target>>
beforeAll(async () => {
  positiveTarget = await target(complete)
})

test('a committed pack whose checkout gets the shared skills from project scope passes', async () => {
  const { clone, fake, job } = positiveTarget
  const report = await checkJob(job, fake)
  expect(report).toStrictEqual({ ok: true, branch: 'origin/main', uncommitted: [], unresolved: [] })
  const trees = await git(clone, 'worktree', 'list', '--porcelain')
  expect(trees.stdout.match(/^worktree /gm)?.length, 'the check removes its checkout').toBe(1)
})

test('an uncommitted file the job needs, or a skill from outside the project, fails', async () => {
  const { fake, job } = await target(complete.filter((f) => !f.endsWith('configuration.yaml')))
  expect((await checkJob(job, fake)).uncommitted).toStrictEqual(['.pi/benny/configuration.yaml'])
  const bare = await target(complete.slice(1))
  const report = await checkJob(bare.job, bare.fake)
  expect(report.ok).toBe(false)
  expect(report.uncommitted).toStrictEqual(['.pi/settings.json'])
  expect(report.unresolved).toStrictEqual(sharedSkills)
})

test('the working-tree check reports skills not from project scope', async () => {
  const { clone, fake } = await target(['.pi/settings.json'])
  const found = await projectSkills(clone, fake)
  expect(found.unresolved).toStrictEqual([])
  expect(found.files.get('why')).toBe('/pstack/why/SKILL.md')
  expect((await projectSkills(join(clone, '.pi'), fake)).unresolved).toStrictEqual(sharedSkills)
})

test('only Benny jobs are checked', async () => {
  const { job, fake } = await target(complete)
  const custom = join(job, '..', 'custom.json')
  await writeFile(
    custom,
    JSON.stringify({ version: 1, kind: 'custom', cwd: '/tmp', tools: ['read'], instructions: 'x' })
  )
  await expect(checkJob(custom, fake)).rejects.toThrow(/Only Benny jobs are checked/)
})

test('a Pi that exits without answering fails, while a successful empty answer resolves nothing', async () => {
  const { clone, fake } = await target([])
  const silent = join(fake, '..', 'silent-pi.cjs')
  await writeFile(silent, 'process.exit(0);\n')
  await expect(projectSkills(clone, silent)).rejects.toThrow(/exited without answering get_commands/)
  const empty = join(fake, '..', 'empty-pi.cjs')
  const answer = JSON.stringify({ type: 'response', id: 'check', success: true, data: null })
  await writeFile(
    empty,
    `require("node:readline").createInterface({ input: process.stdin }).once("line", () => console.log(${JSON.stringify(answer)}));\n`
  )
  expect((await projectSkills(clone, empty)).unresolved).toStrictEqual(sharedSkills)
})

test('a Pi that emits invalid JSON, fails get_commands, exits non-zero, or exceeds the line cap fails fast', async () => {
  const { clone, fake } = await target([])
  const dir = join(fake, '..')
  const badJson = join(dir, 'bad-json-pi.cjs')
  await writeFile(badJson, 'console.log("not json");\n')
  await expect(projectSkills(clone, badJson)).rejects.toThrow(/Invalid JSON/)

  const failedRpc = join(dir, 'failed-rpc-pi.cjs')
  const failureAnswer = JSON.stringify({ type: 'response', id: 'check', success: false, error: 'boom' })
  await writeFile(failedRpc, `process.stderr.write("rpc stderr\\n"); console.log(${JSON.stringify(failureAnswer)});\n`)
  await expect(projectSkills(clone, failedRpc)).rejects.toThrow(/get_commands failed: boom: rpc stderr/)

  const crashed = join(dir, 'crashed-pi.cjs')
  await writeFile(crashed, 'process.stderr.write("fatal crash\\n"); process.exit(2);\n')
  await expect(projectSkills(clone, crashed)).rejects.toThrow(/exited with code 2.*fatal crash/)

  const hugeLine = join(dir, 'huge-line-pi.cjs')
  await writeFile(hugeLine, 'process.stdout.write("x".repeat(2_200_000) + "\\n");\n')
  await expect(projectSkills(clone, hugeLine)).rejects.toThrow(/exceeded .* bytes/)
})

test('a Pi that cannot start is an error, not an empty skill list', async () => {
  const { clone } = await target([])
  await expect(projectSkills(clone, join(clone, 'no-such-pi'))).rejects.toMatchObject({ code: 'ENOENT' })
})

test('the check requires every file of the pack, such as the control-adapter reference', async () => {
  const adapter = `${pack}/skills/reproduce-and-fix-issues/references/control-adapter.md`
  const { fake, job } = await target(complete.filter((f) => f !== adapter))
  expect((await checkJob(job, fake)).uncommitted).toStrictEqual([adapter])
})

test('a referenced path with spaces is checked whole, in backticks or on its own line', async () => {
  const instructions = 'Read `.pi/benny/my config.json`.\n\n```text\n.pi/benny/route map.md\n```\n'
  const { fake, job } = await target(complete, instructions)
  expect((await checkJob(job, fake)).uncommitted).toStrictEqual(['.pi/benny/my config.json', '.pi/benny/route map.md'])
})

test('a Pi that never answers fails the skill check instead of hanging it', async () => {
  const { clone } = await target([])
  const stalled = join(clone, '..', 'stalled-pi.cjs')
  await writeFile(stalled, 'setInterval(() => {}, 1000);\n')
  const started = Date.now()
  await expect(projectSkills(clone, stalled, process.env, answerTimeoutMs)).rejects.toThrow(
    /did not answer within 300 ms/
  )
  expect(Date.now() - started).toBeLessThan(stallCeilingMs)
})

test('check-benny.mjs runs the project check on a repository whose name ends in .json', async () => {
  const { clone, fake } = await target(['.pi/settings.json'])
  const named = join(clone, '..', 'project.json')
  await rename(clone, named)
  const cli = join(srcDir, 'jobs', 'check-benny.mjs')
  const run = await spawned(process.execPath, [cli, named], {
    env: { ...process.env, [piBinKey]: fake }
  })
  expect(run.status, run.stderr).toBe(0)
  expect(JSON.parse(run.stdout)).toStrictEqual({ ok: true, unresolved: [] })
})

test('a required file committed as a folder counts as missing', async () => {
  const files = complete.filter((f) => f !== '.pi/benny/configuration.yaml')
  const { fake, job } = await target([...files, '.pi/benny/configuration.yaml/child'])
  expect((await checkJob(job, fake)).uncommitted).toStrictEqual(['.pi/benny/configuration.yaml'])
})

test('the check removes only its own worktree', async () => {
  const { clone, fake, job } = await target(complete)
  const other = join(clone, '..', 'other-tree')
  await git(clone, 'worktree', 'add', '--quiet', '--detach', other)
  await rm(other, { recursive: true, force: true })
  await checkJob(job, fake)
  const listed = await git(clone, 'worktree', 'list', '--porcelain')
  expect(listed.stdout, 'an unrelated stale registration is left alone').toMatch(/other-tree/)
})

test('a Pi that ignores SIGTERM cannot hang the skill check', async () => {
  const { clone } = await target([])
  const stubborn = join(clone, '..', 'stubborn-pi.cjs')
  await writeFile(stubborn, 'process.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n')
  const started = Date.now()
  await expect(projectSkills(clone, stubborn, process.env, answerTimeoutMs)).rejects.toThrow(
    /did not answer within 300 ms/
  )
  expect(Date.now() - started).toBeLessThan(stallCeilingMs)
})

test('a required file committed as a symlink counts as missing', async () => {
  const operational = `${pack}/skills/triage-issue-reports/SKILL.md`
  const { clone, fake, job } = await target(complete.filter((f) => f !== operational))
  const origin = join(clone, '..', 'origin')
  const linkTarget = join(origin, 'link-target.txt')
  await writeFile(linkTarget, 'missing.md')
  const blob = (await git(origin, 'hash-object', '-w', linkTarget)).stdout.trim()
  await git(origin, 'update-index', '--add', '--cacheinfo', `120000,${blob},${operational}`)
  await git(origin, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'link')
  expect((await checkJob(job, fake)).uncommitted).toStrictEqual([operational])
})

const pipeHoldMs = 10_000
const fixtureReadyTimeoutMs = 2000
const multiByteCount = 1_100_000
const executableMode = 0o700

function killOnFinish(pidFile: string) {
  onTestFinished(async () => {
    const pid = Number((await readFile(pidFile, 'utf8').catch(() => '')).trim())
    if (!Number.isInteger(pid) || pid <= 1) return
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already exited.
    }
  })
}

function pipeHolderScript(pidFile: string, body: string) {
  return `const fs = require("node:fs");
const { spawn } = require("node:child_process");
const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, ${pipeHoldMs})"], { detached: true, stdio: "inherit" });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid));
holder.unref();
${body}`
}

async function withFakeGit<T>(failPattern: string, run: () => Promise<T>) {
  const realGit = (await spawned('which', ['git'])).stdout.trim()
  const binDir = await mkdtemp(join(sandbox, 'fake-git-'))
  onTestFinished(() => rm(binDir, { recursive: true, force: true }))
  const wrapper = join(binDir, 'git')
  const script = `#!/bin/sh
if printf '%s\\n' "$*" | grep -q -- ${JSON.stringify(failPattern)}; then
  echo "simulated git failure: ${failPattern}" >&2
  exit 1
fi
exec ${JSON.stringify(realGit)} "$@"
`
  await writeFile(wrapper, script)
  await chmod(wrapper, executableMode)
  const previousPath = process.env.PATH
  process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`
  try {
    return await run()
  } finally {
    if (previousPath === undefined) delete process.env.PATH
    else process.env.PATH = previousPath
  }
}

async function secondaryWorktrees(repo: string) {
  const listed = (await git(repo, 'worktree', 'list', '--porcelain')).stdout
  return listed
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
    .slice(1)
}

async function removeWorktreesAndParents(repo: string, paths: string[]) {
  for (const checkout of paths) {
    await git(repo, 'worktree', 'remove', '--force', checkout).catch(() => undefined)
    await rm(join(checkout, '..'), { recursive: true, force: true })
  }
}

test('projectSkills returns promptly when a fake Pi leaves an inherited pipe open after answering', async () => {
  const { clone, fake } = await target(['.pi/settings.json'])
  const dir = join(fake, '..')
  const pidFile = join(dir, 'child.pid')
  killOnFinish(pidFile)
  const leaker = join(dir, 'leaker-pi.cjs')
  const commands = sharedSkills.map((s) => ({ name: `skill:${s}`, sourceInfo: { scope: 'project', path: `/p/${s}` } }))
  const answer = JSON.stringify({ type: 'response', id: 'check', success: true, data: { commands } })
  await writeFile(leaker, pipeHolderScript(pidFile, `console.log(${JSON.stringify(answer)});\n`))

  const found = await projectSkills(clone, leaker, process.env, pipeHoldMs)
  expect(found.unresolved).toStrictEqual([])
  expect(found.files.get('why')).toBe('/p/why')
})

test('projectSkills aborts and times out promptly when an inherited pipe stays open', async () => {
  const { clone, fake } = await target([])
  const dir = join(fake, '..')
  const pidFile = join(dir, 'child.pid')
  killOnFinish(pidFile)
  const silentLeaker = join(dir, 'silent-leaker-pi.cjs')
  await writeFile(silentLeaker, pipeHolderScript(pidFile, 'process.exit(0);\n'))

  await expect(projectSkills(clone, silentLeaker, process.env, answerTimeoutMs)).rejects.toThrow(
    /did not answer within 300 ms/
  )

  const controller = new AbortController()
  const ready = join(dir, 'ready')
  const abortPidFile = join(dir, 'abort-child.pid')
  killOnFinish(abortPidFile)
  const abortLeaker = join(dir, 'abort-leaker-pi.cjs')
  await writeFile(
    abortLeaker,
    pipeHolderScript(
      abortPidFile,
      `fs.writeFileSync(${JSON.stringify(ready)}, "ok"); setTimeout(() => {}, ${pipeHoldMs});\n`
    )
  )
  const pending = expect(projectSkills(clone, abortLeaker, process.env, pipeHoldMs, controller.signal)).rejects.toThrow(
    /cancelled probe/
  )
  try {
    await expect.poll(() => readdir(dir), { timeout: fixtureReadyTimeoutMs }).toContain('ready')
  } finally {
    controller.abort(new Error('cancelled probe'))
    await pending
  }
})

test('projectSkills decodes split multi-byte UTF-8 responses and bounds bytes', async () => {
  const { clone, fake } = await target(['.pi/settings.json'])
  const dir = join(fake, '..')
  const splitUtf8 = join(dir, 'utf8-pi.cjs')
  const commands = sharedSkills.map((s) => ({
    name: `skill:${s}`,
    sourceInfo: { scope: 'project', path: `/pstack/café-${s}/SKILL.md` }
  }))
  const line = `${JSON.stringify({ type: 'response', id: 'check', success: true, data: { commands } })}\n`
  const splitAt = line.indexOf('café') + Buffer.from('caf').length + 1
  await writeFile(
    splitUtf8,
    `const buf = Buffer.from(${JSON.stringify(line)});
process.stdout.write(buf.subarray(0, ${splitAt}));
setTimeout(() => process.stdout.write(buf.subarray(${splitAt})), 10);
`
  )
  const decoded = await projectSkills(clone, splitUtf8)
  expect(decoded.files.get('why')).toBe('/pstack/café-why/SKILL.md')

  const multiByteOverflow = join(dir, 'multibyte-overflow-pi.cjs')
  await writeFile(multiByteOverflow, `process.stdout.write("é".repeat(${multiByteCount}) + "\\n");\n`)
  await expect(projectSkills(clone, multiByteOverflow)).rejects.toThrow(/exceeded .* bytes/)
})

if (process.platform !== 'win32')
  test('checkJob reports cleanup failures, preserves primary errors, and keeps rejected worktree checkouts', async () => {
    const { clone, fake, job } = await target(complete)
    await withFakeGit('worktree remove', async () => {
      await expect(checkJob(job, fake)).rejects.toThrow(/Benny check cleanup failed.*worktree removal/)
    })
    const kept = await secondaryWorktrees(clone)
    expect(kept).toHaveLength(1)
    await access(kept[0] ?? '')
    await removeWorktreesAndParents(clone, kept)
    expect((await git(clone, 'for-each-ref', 'refs/pstack')).stdout).toBe('')

    const badJson = join(fake, '..', 'bad-json-pi.cjs')
    await writeFile(badJson, 'console.log("not json");\n')
    await withFakeGit('worktree remove', async () => {
      const failure = await checkJob(job, badJson).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(AggregateError)
      expect(failure).toMatchObject({ message: expect.stringMatching(/Invalid JSON.*worktree removal/) })
    })
    expect((await git(clone, 'for-each-ref', 'refs/pstack')).stdout).toBe('')
    const keptOnFailure = await secondaryWorktrees(clone)
    expect(keptOnFailure).toHaveLength(1)
    await access(keptOnFailure[0] ?? '')
    await removeWorktreesAndParents(clone, keptOnFailure)
  })

if (process.platform !== 'win32')
  test('checkJob reports ref and temp cleanup failures and preserves worktree add failure', async () => {
    const { clone, fake, job } = await target(complete)
    await withFakeGit('worktree add', async () => {
      await expect(checkJob(job, fake)).rejects.toThrow(/simulated git failure: worktree add/)
    })
    await withFakeGit('update-ref -d', async () => {
      await expect(checkJob(job, fake)).rejects.toThrow(/Benny check cleanup failed.*ref deletion/)
    })
    const refs = (await git(clone, 'for-each-ref', '--format=%(refname)', 'refs/pstack')).stdout.trim().split('\n')
    for (const ref of refs) if (ref) await git(clone, 'update-ref', '-d', ref)

    vi.mocked(rm).mockRejectedValueOnce(new Error('temp rm denied'))
    await expect(checkJob(job, fake)).rejects.toThrow(
      /Benny check cleanup failed.*temp directory removal: temp rm denied/
    )
  })
