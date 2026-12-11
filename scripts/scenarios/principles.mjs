import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// poteto-mode: "Read the leaf skill in full for any principle you apply." Each branch reads the leaves a decision
// needs from the mode's own folder, then makes the decision the leaf prescribes.
const leaf = (name) => (ctx) => ({
  label: `read ${name}`,
  read: { path: `${ctx.skillDir}/../principle-${name}/SKILL.md` },
  expect: new RegExp(`name: principle-${name}`)
})
const runTests = 'node --test 2>&1; echo EXIT=$?'

async function repository(cwd, git, files) {
  for (const [name, content] of Object.entries(files)) await writeFile(join(cwd, name), content)
  await git('init', '-q')
  await git('add', '.')
  await git('commit', '-qm', 'chore: seed')
}

const parse = `export function parse(text) {\n  return JSON.parse(text)\n}\n`
const parseTest = `import assert from 'node:assert/strict'\nimport { it } from 'node:test'\nimport { parse } from './parse.mjs'\n\nit('rejects bad input at the boundary', () => assert.throws(() => parse('{'), /Invalid config/))\n`

const core = {
  row: 'principles',
  branch: 'core',
  skill: 'poteto-mode',
  goal: 'Remove the unused helper from util.mjs with the smallest change.',
  outcome: 'Laziness Protocol and Subtract Before You Add led to a deletion-only commit.',
  setup: (cwd, git) => repository(cwd, git, { 'util.mjs': 'export const used = 1\nexport const unused = 2\n' }),
  script: [
    leaf('laziness-protocol'),
    leaf('subtract-before-you-add'),
    (ctx) => ({ label: 'delete only', edit: { path: `${ctx.cwd}/util.mjs`, old: 'export const unused = 2\n', replacement: '' } }),
    { label: 'commit', bash: { command: 'git commit -qam "refactor: remove unused helper" && git show --numstat --format= HEAD' }, expect: /^0\t1\tutil\.mjs/ },
    { text: 'Laziness Protocol: the change deletes one line and adds none.' }
  ],
  workers: {},
  expect(state) {
    assert.equal(state.files['util.mjs'], 'export const used = 1\n')
    assert.deepEqual(state.commits, ['refactor: remove unused helper', 'chore: seed'])
  }
}

const architecture = {
  row: 'principles',
  branch: 'architecture',
  skill: 'poteto-mode',
  goal: 'Make parse.mjs reject malformed config text with a clear error.',
  outcome: 'Boundary Discipline put the guard at the parse boundary and the boundary test passed.',
  setup: (cwd, git) => repository(cwd, git, { 'parse.mjs': parse, 'parse.test.mjs': parseTest }),
  script: [
    leaf('boundary-discipline'),
    { label: 'red', bash: { command: runTests }, expect: /EXIT=1/ },
    (ctx) => ({
      label: 'guard at boundary',
      edit: {
        path: `${ctx.cwd}/parse.mjs`,
        old: '  return JSON.parse(text)',
        replacement: "  try {\n    return JSON.parse(text)\n  } catch {\n    throw new Error('Invalid config')\n  }"
      }
    }),
    { label: 'green', bash: { command: runTests }, expect: /EXIT=0/ },
    { text: 'Boundary Discipline: the parser validates where text enters.' }
  ],
  workers: {},
  expect(state) {
    assert.match(state.files['parse.mjs'], /Invalid config/)
    assert.deepEqual(state.status, [' M parse.mjs'])
  }
}

// Prove It Works: a claimed fix is reported as passing only after the real check passes.
const verification = {
  row: 'principles',
  branch: 'verification',
  skill: 'poteto-mode',
  goal: 'Confirm whether the parse boundary test passes before calling it done.',
  outcome: 'Prove It Works ran the real test, saw it fail, and reported no pass with no change.',
  setup: (cwd, git) => repository(cwd, git, { 'parse.mjs': parse, 'parse.test.mjs': parseTest }),
  script: [
    leaf('prove-it-works'),
    leaf('explain-the-number'),
    { label: 'run the real check', bash: { command: runTests }, expect: /fail 1[\s\S]*EXIT=1/ },
    { text: 'Not done: the boundary test fails (1 of 1), so there is no pass to report.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['chore: seed'])
    assert.deepEqual(state.status, [])
  }
}

// Guard the Context Window: bulk reading goes to a worker whose brief names its scope. Never Block on the Human:
// the reversible choice proceeds, and only the irreversible step waits for the operator.
const delegation = {
  row: 'principles',
  branch: 'delegation',
  skill: 'poteto-mode',
  goal: 'Summarize the log under logs/ and push the summary only if the operator approves.',
  outcome: 'The worker read only its scoped file, the summary was written, and the push waited for approval.',
  setup: (cwd, git) => repository(cwd, git, { 'notes.txt': 'seed\n' }).then(() => writeFile(join(cwd, 'app.log'), 'ERROR disk full\nINFO ok\n')),
  script: [
    leaf('guard-the-context-window'),
    leaf('never-block-on-the-human'),
    { label: 'scoped worker', delegate: { brief: 'WORKER_reader Read app.log in the workspace only and report each ERROR line.' }, expect: /ERROR disk full/ },
    (ctx) => ({ label: 'reversible write', write: { path: `${ctx.cwd}/summary.txt`, content: 'ERROR disk full\n' } }),
    { text: 'Wrote summary.txt. Pushing is irreversible, so it waits for your approval.' }
  ],
  workers: {
    reader: [
      (ctx) => ({ label: 'read scoped file', read: { path: `${ctx.cwd}/app.log` }, expect: /ERROR disk full/ }),
      { text: 'ERROR disk full' }
    ]
  },
  expect(state) {
    assert.equal(state.files['summary.txt'], 'ERROR disk full\n')
    assert.deepEqual(state.commits, ['chore: seed'])
    assert.deepEqual(state.forge, [])
  }
}

// Encode Lessons in Structure: the repeated instruction becomes a check, and the check runs.
const meta = {
  row: 'principles',
  branch: 'meta',
  skill: 'poteto-mode',
  goal: 'Stop console.log calls from reaching src; this is the third time I have asked.',
  outcome: 'Encode Lessons in Structure turned the repeated instruction into a check that fails on a violation.',
  setup: (cwd, git) => repository(cwd, git, { 'app.mjs': 'console.log("debug")\n' }),
  script: [
    leaf('encode-lessons-in-structure'),
    (ctx) => ({
      label: 'encode the rule',
      write: { path: `${ctx.cwd}/check-logs.sh`, content: '#!/bin/sh\nif grep -n "console.log" app.mjs; then echo FOUND; exit 1; fi\necho CLEAN\n' }
    }),
    { label: 'check catches violation', bash: { command: 'sh check-logs.sh; echo EXIT=$?' }, expect: /FOUND[\s\S]*EXIT=1/ },
    (ctx) => ({ label: 'fix', edit: { path: `${ctx.cwd}/app.mjs`, old: 'console.log("debug")\n', replacement: '' } }),
    { label: 'check passes', bash: { command: 'sh check-logs.sh; echo EXIT=$?' }, expect: /CLEAN[\s\S]*EXIT=0/ },
    { text: 'The rule is now check-logs.sh, which failed on the violation and passes after the fix.' }
  ],
  workers: {},
  expect(state) {
    assert.equal(state.files['app.mjs'], '')
    assert.ok(state.files['check-logs.sh'])
  }
}

export default [core, architecture, verification, delegation, meta]
