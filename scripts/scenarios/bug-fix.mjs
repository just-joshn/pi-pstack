import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const test = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { add } from './math.mjs'

it('adds two numbers', () => assert.equal(add(2, 3), 5))
`
const runTests = 'node --test 2>&1; echo EXIT=$?'
const commit = (results) => /COMMIT=([0-9a-f]{40})/.exec(results.at(-1) ?? '')?.[1]

const fixed = {
  row: 'bug-fix',
  branch: 'fixed',
  skill: 'poteto-mode',
  goal: 'Fix the wrong sum from add() in math.mjs.',
  outcome: 'The repro failed, the regression commit landed before the delegated fix, and the tests then passed.',
  async setup(cwd, git) {
    await writeFile(join(cwd, 'math.mjs'), 'export const add = (a, b) => a - b\n')
    await git('init', '-q')
    await git('add', 'math.mjs')
    await git('commit', '-qm', 'chore: add math module')
  },
  script: [
    (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/bug-fix.md` }, expect: /### Bug fix/ }),
    (ctx) => ({ label: 'write repro', write: { path: `${ctx.cwd}/math.test.mjs`, content: test } }),
    { label: 'reproduce', bash: { command: runTests }, expect: /EXIT=1/ },
    { label: 'history', bash: { command: 'git log --format=%s -- math.mjs' }, expect: /add math module/ },
    {
      label: 'commit repro first',
      bash: { command: 'git add math.test.mjs && git commit -qm "test(math): reproduce wrong sum" && git log -1 --format=%s' },
      expect: /reproduce wrong sum/
    },
    {
      label: 'delegate fix',
      delegate: { access: 'worktree', brief: 'WORKER_fixer Fix add() in math.mjs so math.test.mjs passes, then commit.' },
      expect: /COMMIT=[0-9a-f]{40}/
    },
    (_ctx, results) => ({
      label: 'apply fix',
      bash: { command: `git cherry-pick ${commit(results)} >/dev/null && git log -1 --format=%s` },
      expect: /fix\(math\): add operands/
    }),
    { label: 'verify', bash: { command: runTests }, expect: /EXIT=0/ },
    { text: 'Fixed add(). The failing regression commit precedes the fix.' }
  ],
  workers: {
    fixer: [
      (ctx) => ({ label: 'fix', edit: { path: `${ctx.cwd}/math.mjs`, old: 'a - b', replacement: 'a + b' } }),
      { label: 'worker verify', bash: { command: runTests }, expect: /EXIT=0/ },
      // Claude Code refuses compound Git commands in an isolated worktree, so each Git call stands alone.
      { label: 'worker commit', bash: { command: 'git commit -qam "fix(math): add operands"' } },
      { label: 'worker head', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ },
      (_ctx, results) => ({ text: `COMMIT=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]}` })
    ]
  },
  expect(state) {
    assert.deepEqual(state.commits, ['fix(math): add operands', 'test(math): reproduce wrong sum', 'chore: add math module'])
    assert.match(state.files['math.mjs'], /a \+ b/)
    assert.deepEqual(state.status, [])
  }
}

// Step 4 of the playbook: a repro that will not fire is inconclusive, so nothing ships.
const inconclusive = {
  row: 'bug-fix',
  branch: 'inconclusive',
  skill: 'poteto-mode',
  goal: 'Fix the wrong sum that a user reported from add() in math.mjs.',
  outcome: 'The reported bug did not reproduce, so the run reported inconclusive with no source change or commit.',
  async setup(cwd, git) {
    await writeFile(join(cwd, 'math.mjs'), 'export const add = (a, b) => a + b\n')
    await git('init', '-q')
    await git('add', 'math.mjs')
    await git('commit', '-qm', 'chore: add math module')
  },
  script: [
    (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/bug-fix.md` }, expect: /Inconclusive/ }),
    (ctx) => ({ label: 'write repro', write: { path: `${ctx.cwd}/math.test.mjs`, content: test } }),
    { label: 'reproduce', bash: { command: runTests }, expect: /EXIT=0/ },
    { label: 'discard probe', bash: { command: 'rm math.test.mjs && git status --porcelain' } },
    { text: 'Inconclusive: add(2, 3) returns 5 here, so the report did not reproduce and no fix ships.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['chore: add math module'])
    assert.deepEqual(state.status, [])
  }
}

export default [fixed, inconclusive]
