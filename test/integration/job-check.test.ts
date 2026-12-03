import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'

import { beforeAll, expect, test } from 'vitest'

import { checkJob, projectSkills, sharedSkills } from '../../src/jobs/job-check.ts'
import { packageRoot, srcDir } from '../../src/lib/resources.ts'
import { sandbox } from './host.ts'
import { spawned } from './support.ts'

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
  await expect(projectSkills(clone, hugeLine)).rejects.toThrow(/exceeded .* characters/)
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
