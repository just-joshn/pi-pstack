import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const broken = 'export const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), lo)\n'
const fixed = 'export const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi)\n'
const testOf = (module, assertion) => `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { clamp } from './${module}.mjs'

it('clamps to the upper bound', () => assert.equal(${assertion}))
`
const test = testOf('clamp', 'clamp(15, 0, 10), 10')

async function setup(cwd, git) {
  await writeFile(join(cwd, 'clamp.mjs'), broken)
  await git('init', '-q')
  await git('add', '.')
  await git('commit', '-qm', 'chore: add clamp')
}

const runTest = 'node --test clamp.test.mjs 2>&1; echo EXIT=$?'
// The skill arrives with the command. Its one host-guide line differs by adaptor, so the hash covers every other line.
const skill = (ctx) => ({
  label: 'read skill',
  bash: { command: `grep -v -e '^In Pi, read' -e '^In Claude Code, read' -e '^$' "${ctx.skillDir}/SKILL.md" | shasum -a 256` },
  expect: /^f5c66d2b77a1de91/
})
const repro = {
  label: 'narrowest repro',
  bash: { command: `node -e "import('./clamp.mjs').then((m) => console.log('GOT=' + m.clamp(15, 0, 10)))"` },
  expect: /GOT=0/
}
const writeTest = (content) => (ctx) => ({ label: 'write failing test first', write: { path: `${ctx.cwd}/clamp.test.mjs`, content } })
const intendedRed = { label: 'red for intended reason', bash: { command: runTest }, expect: /0 !== 10[\s\S]*EXIT=1/ }
const fix = (old, replacement) => (ctx) => ({ label: 'smallest production fix', edit: { path: `${ctx.cwd}/clamp.mjs`, old, replacement } })
const green = { label: 'green on same command', bash: { command: runTest }, expect: /EXIT=0/ }
const evidence = { text: 'Failing before: clamp.test.mjs, 0 !== 10. Passing after: node --test clamp.test.mjs.' }
function fixedWithTest(state) {
  assert.equal(state.files['clamp.mjs'], fixed)
  assert.equal(state.files['clamp.test.mjs'], test)
  assert.deepEqual(state.commits, ['chore: add clamp'])
  assert.deepEqual(state.status.map((line) => line.trim()), ['M clamp.mjs', '?? clamp.test.mjs'])
}

const redGreen = {
  row: 'tdd',
  branch: 'red-then-green',
  covers: ['c>e', 'f>h', 'i>k', 'k'],
  skill: 'tdd',
  goal: 'Use TDD to fix clamp() returning the lower bound for values above the upper bound.',
  outcome: 'The focused test failed with 0 !== 10 before the fix and passed on the same command after it.',
  setup,
  script: [skill, repro, writeTest(test), intendedRed, fix('lo)\n', 'hi)\n'), green, evidence],
  workers: {},
  expect: fixedWithTest
}

// Step 4: a test that fails for an unrelated reason is corrected before production code changes.
const unrelatedRed = {
  row: 'tdd',
  branch: 'unrelated-red-corrects-test',
  covers: ['c>e', 'f>g', 'f>h', 'i>k', 'k'],
  skill: 'tdd',
  goal: 'Write a failing test, then fix clamp() returning the lower bound above the upper bound.',
  outcome: 'The first red was a missing module, so the test was corrected to fail with 0 !== 10 before the fix went in.',
  setup,
  script: [
    skill,
    repro,
    writeTest(testOf('clamps', 'clamp(15, 0, 10), 10')),
    { label: 'red for unrelated reason', bash: { command: runTest }, expect: /ERR_MODULE_NOT_FOUND[\s\S]*EXIT=1/ },
    (ctx) => ({ label: 'correct the test', edit: { path: `${ctx.cwd}/clamp.test.mjs`, old: './clamps.mjs', replacement: './clamp.mjs' } }),
    { label: 'production untouched', bash: { command: 'git status --porcelain clamp.mjs | wc -l' }, expect: /^\s*0/ },
    intendedRed,
    fix('lo)\n', 'hi)\n'),
    green,
    evidence
  ],
  workers: {},
  expect: fixedWithTest
}

// Step 4: a new test that passes has not captured the bug, so it is corrected before production code changes.
const passingTest = {
  row: 'tdd',
  branch: 'passing-test-corrects-test',
  covers: ['c>e', 'f>g', 'f>h', 'i>k', 'k'],
  skill: 'tdd',
  goal: 'Add a regression test first, then fix clamp() returning the lower bound above the upper bound.',
  outcome: 'The first test passed against the bug, so it was corrected to fail with 0 !== 10 before the fix went in.',
  setup,
  script: [
    skill,
    repro,
    writeTest(testOf('clamp', 'clamp(-5, 0, 10), 0')),
    { label: 'test passes against the bug', bash: { command: runTest }, expect: /EXIT=0/ },
    (ctx) => ({ label: 'correct the test', edit: { path: `${ctx.cwd}/clamp.test.mjs`, old: 'clamp(-5, 0, 10), 0', replacement: 'clamp(15, 0, 10), 10' } }),
    intendedRed,
    fix('lo)\n', 'hi)\n'),
    green,
    evidence
  ],
  workers: {},
  expect: fixedWithTest
}

// Step 6: when the regression test still fails, the fix is revised and the valid assertion stays as written.
const failedGreen = {
  row: 'tdd',
  branch: 'failed-green-revises-fix',
  covers: ['c>e', 'f>h', 'i>j', 'i>k', 'k'],
  skill: 'tdd',
  goal: 'Use TDD to repair clamp() returning the lower bound for a value above the upper bound.',
  outcome: 'The first fix left the test red at 11 !== 10, so the fix was revised and the test stayed unchanged.',
  setup,
  script: [
    skill,
    repro,
    writeTest(test),
    intendedRed,
    fix('lo)\n', 'hi + 1)\n'),
    { label: 'regression still fails', bash: { command: runTest }, expect: /11 !== 10[\s\S]*EXIT=1/ },
    fix('hi + 1)\n', 'hi)\n'),
    green,
    { text: 'Failing before: 0 !== 10. The first fix failed at 11 !== 10 and was revised. Passing after on the same command.' }
  ],
  workers: {},
  expect: fixedWithTest
}

const versionScript = (fields) => `#!/bin/sh
echo "v$(cut -d. -f${fields} "$(dirname "$0")/VERSION")"
`
const check = `echo "OUT=[$(sh release/version.sh)]"`

// No practical focused test exists for the shell script, so the closest executable check stands in for one.
const impractical = {
  row: 'tdd',
  branch: 'impractical-nearest-check',
  covers: ['c>d', 'i>k', 'k'],
  skill: 'tdd',
  goal: 'Fix release/version.sh printing v1.2 when VERSION holds 1.2.0. This repository has no shell test harness.',
  outcome: 'A targeted command printed v1.2 before the fix and v1.2.0 after it, and no test file was added.',
  async setup(cwd, git) {
    const { mkdir } = await import('node:fs/promises')
    await mkdir(join(cwd, 'release'))
    await writeFile(join(cwd, 'release/VERSION'), '1.2.0\n')
    await writeFile(join(cwd, 'release/version.sh'), versionScript('1-2'))
    await git('init', '-q')
    await git('add', '.')
    await git('commit', '-qm', 'chore: add version script')
  },
  script: [
    skill,
    { label: 'no test path', bash: { command: 'git ls-files | grep -c -e test -e spec; echo SEARCHED' }, expect: /^0\s+SEARCHED/ },
    { label: 'nearest check fails before', bash: { command: check }, expect: /OUT=\[v1\.2\]/ },
    (ctx) => ({ label: 'smallest production fix', edit: { path: `${ctx.cwd}/release/version.sh`, old: '-f1-2', replacement: '-f1-3' } }),
    { label: 'nearest check passes after', bash: { command: check }, expect: /OUT=\[v1\.2\.0\]/ },
    { text: `No failing test: the repository has no shell harness. Closest check: ${check} printed v1.2 before and v1.2.0 after.` }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(Object.keys(state.files), ['release/VERSION', 'release/version.sh'])
    assert.equal(state.files['release/version.sh'], versionScript('1-3'))
    assert.deepEqual(state.commits, ['chore: add version script'])
    assert.deepEqual(state.status.map((line) => line.trim()), ['M release/version.sh'])
  }
}

export default [redGreen, unrelatedRed, passingTest, failedGreen, impractical]
