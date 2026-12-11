import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const test = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { add } from './math.mjs'

it('adds two numbers', () => assert.equal(add(2, 3), 5))
`
const runTests = 'node --test 2>&1; echo EXIT=$?'
// Step 3 names the configured bug-fix model, which is the `bug-fix` role line.
const role = 'bug-fix'
const commit = (results) => /COMMIT=([0-9a-f]{40})/.exec(results.at(-1) ?? '')?.[1]

const fixed = {
  row: 'bug-fix',
  branch: 'fixed',
  covers: ['c>e', 'h>j', 'k>m'],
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
      delegate: { access: 'worktree', kind: 'poteto-agent', role, brief: 'WORKER_fixer Fix add() in math.mjs so math.test.mjs passes, then commit.' },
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
  covers: ['c>d'],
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

const price = `export const parse = (text) => Number(text.replace(',', ''))
export const total = (texts) => texts.reduce((sum, text) => sum + parse(text), 0)
`
const instrumented = `export const parse = (text) => {
  console.error('PARSE ' + text + ' -> ' + text.replace(',', ''))
  return Number(text.replace(',', ''))
}
`
const priceTest = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { total } from './price.mjs'

it('totals a price with two separators', () => assert.equal(total(['1,000,000', '5']), 1000005))
`
const totalOf = (...texts) => `node -e "import('./price.mjs').then((m) => console.log('GOT=' + m.total(${JSON.stringify(texts).replaceAll('"', "'")})))" 2>&1`
const inWorktree = (command) => `cd ../price-wt && ${command}`
const sha = (results, name) => new RegExp(`${name} COMMIT=([0-9a-f]{40})`).exec(results.join('\n'))?.[1]
const head = { label: 'worker head', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ }
const report = (name) => (_ctx, results) => ({ text: `${name} COMMIT=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]}` })
const prLog = /^fix\(price\): strip every separator\ntest\(price\): reproduce NaN total\n?$/
const prBody = `## Why

\`total()\` returns \`NaN\` for a price with two separators, such as \`1,000,000\`.

## What changed

\`parse()\` strips every separator. The regression test lands in the commit before the fix.

## Verification

\`total(['1,000,000', '5'])\` printed \`NaN\` before the fix and \`1000005\` after it.
`

// Steps 1 to 6 when the report does not fire as given: the trigger is synthesized, one hypothesis is ruled out by
// runtime evidence, instrumentation confirms the survivor, and the fix stays inside one function.
const hunted = {
  row: 'bug-fix',
  branch: 'synthesized-trigger-refuted-hypothesis-opens-pr',
  covers: ['c>d', 'c>e', 'f>g', 'f>h', 'h>j', 'k>m', 'o'],
  skill: 'poteto-mode',
  goal: 'Fix total() in price.mjs sometimes returning NaN for comma-separated prices, and open a PR for the fix.',
  outcome: 'The reported input passed, a two-separator input fired, the accumulator hypothesis was ruled out, instrumentation confirmed parse(), and the repro commit preceded the delegated fix in one ready PR.',
  async setup(cwd, git) {
    await writeFile(join(cwd, 'price.mjs'), price)
    await git('init', '-q', '-b', 'main')
    await git('add', '.')
    await git('commit', '-qm', 'chore: add price totals')
    await git('init', '-q', '--bare', join(cwd, '..', 'origin.git'))
    await git('remote', 'add', 'origin', join(cwd, '..', 'origin.git'))
    await git('push', '-q', 'origin', 'main')
  },
  forge: [
    { match: '^pr create ', stdout: 'https://github.com/acme/widgets/pull/23\n' },
    { match: '^pr view 23 --json isDraft,state,baseRefName', stdout: JSON.stringify({ isDraft: false, state: 'OPEN', baseRefName: 'main' }) }
  ],
  script: [
    (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/bug-fix.md` }, expect: /synthesize the trigger, tighten conditions, or instrument until it fires/ }),
    { label: 'reported input does not reproduce', bash: { command: totalOf('1,000', '5') }, expect: /GOT=1005/ },
    { label: 'synthesized trigger reproduces', bash: { command: totalOf('1,000,000', '5') }, expect: /GOT=NaN/ },
    { label: 'trace subsystem and history', bash: { command: 'grep -c -e replace -e reduce price.mjs; git log --format=%s -- price.mjs' }, expect: /^2\nchore: add price totals/ },
    { label: 'accumulator hypothesis ruled out', bash: { command: totalOf('1000000', '5') }, expect: /GOT=1000005/ },
    (ctx) => ({ label: 'instrument parse', edit: { path: `${ctx.cwd}/price.mjs`, old: "export const parse = (text) => Number(text.replace(',', ''))\n", replacement: instrumented } }),
    { label: 'runtime evidence confirms mechanism', bash: { command: totalOf('1,000,000', '5') }, expect: /PARSE 1,000,000 -> 1000,000[\s\S]*GOT=NaN/ },
    { label: 'remove instrumentation', bash: { command: 'git checkout -q -- price.mjs && git status --porcelain | wc -l' }, expect: /^\s*0/ },
    {
      label: 'worktree off trunk',
      bash: { command: 'git worktree add -q ../price-wt -b fix/price-separators main && git -C ../price-wt branch --show-current' },
      expect: /^fix\/price-separators/
    },
    (ctx) => ({ label: 'write repro', write: { path: `${ctx.cwd}/../price-wt/price.test.mjs`, content: priceTest } }),
    { label: 'repro fails', bash: { command: inWorktree(runTests) }, expect: /NaN !== 1000005[\s\S]*EXIT=1/ },
    {
      label: 'commit repro first',
      bash: { command: 'git -C ../price-wt add price.test.mjs && git -C ../price-wt commit -qm "test(price): reproduce NaN total" && git -C ../price-wt log -1 --format=%s' },
      expect: /reproduce NaN total/
    },
    {
      label: 'delegate fix',
      delegate: {
        access: 'worktree',
        kind: 'poteto-agent',
        role,
        brief: `WORKER_parser Goal: total() never returns NaN for comma-separated prices. Scope: parse() in price.mjs only. Cause: replace(',', '') strips one separator, so 1,000,000 becomes 1000,000. Success: ${totalOf('1,000,000', '5')} prints GOT=1000005. Commit and report "parser COMMIT=<sha>".`
      },
      expect: /parser COMMIT=[0-9a-f]{40}/
    },
    (_ctx, results) => ({
      label: 'apply fix on top of the repro',
      bash: { command: `git -C ../price-wt cherry-pick ${sha(results, 'parser')} >/dev/null && git -C ../price-wt log --format=%s main..HEAD` },
      expect: prLog
    }),
    { label: 'original repro passes on the same surface', bash: { command: inWorktree(totalOf('1,000,000', '5')) }, expect: /GOT=1000005/ },
    { label: 'regression passes', bash: { command: inWorktree(runTests) }, expect: /EXIT=0/ },
    (ctx) => ({ label: 'read opening-a-pr', read: { path: `${ctx.skillDir}/playbooks/opening-a-pr.md` }, expect: /### Opening a PR/ }),
    {
      label: 'push branch',
      bash: { command: 'git -C ../price-wt push -q -u origin fix/price-separators && git --git-dir=../origin.git log --format=%s main..fix/price-separators' },
      expect: prLog
    },
    (ctx) => ({ label: 'write body', write: { path: `${ctx.cwd}/../pr-body.md`, content: prBody } }),
    {
      label: 'check body',
      bash: { command: 'grep "^## " ../pr-body.md | tr "\\n" " "; test "$(wc -l < ../pr-body.md)" -lt 40 && echo UNDER_40' },
      expect: /^## Why ## What changed ## Verification UNDER_40/
    },
    {
      label: 'open ready PR',
      bash: { command: 'gh pr create --base main --head fix/price-separators --title "fix(price): strip every separator in parse()" --body-file ../pr-body.md' },
      expect: /github\.com\/acme\/widgets\/pull\/23/
    },
    { label: 'read back', bash: { command: 'gh pr view 23 --json isDraft,state,baseRefName' }, expect: /"isDraft":false,"state":"OPEN","baseRefName":"main"/ },
    { text: 'Broken: total() gave NaN for two separators. Root cause: parse() stripped one. Fix: replaceAll. Before: GOT=NaN. After: GOT=1000005. PR: https://github.com/acme/widgets/pull/23.' }
  ],
  workers: {
    parser: [
      (ctx) => ({ label: 'fix', edit: { path: `${ctx.cwd}/price.mjs`, old: "replace(',', '')", replacement: "replaceAll(',', '')" } }),
      { label: 'worker verify', bash: { command: totalOf('1,000,000', '5') }, expect: /GOT=1000005/ },
      { label: 'worker commit', bash: { command: 'git commit -qam "fix(price): strip every separator"' } },
      head,
      report('parser')
    ]
  },
  expect(state) {
    assert.deepEqual(state.forge, [
      'pr create --base main --head fix/price-separators --title fix(price): strip every separator in parse() --body-file ../pr-body.md',
      'pr view 23 --json isDraft,state,baseRefName'
    ])
    assert.deepEqual(state.commits, ['chore: add price totals'])
    assert.equal(state.files['price.mjs'], price)
    assert.deepEqual(state.status, [])
  }
}

const parseLib = "export const parse = (text) => Number(text.replace(',', ''))\n"
const parseFixed = "export const parse = (text) => Number(text.replaceAll(',', ''))\n"
const sumCli = `const toNumber = (text) => Number(text.replace(',', ''))

console.log('SUM=' + process.argv.slice(2).reduce((sum, text) => sum + toNumber(text), 0))
`
const sumCliFixed = `import { parse } from './parse.mjs'

console.log('SUM=' + process.argv.slice(2).reduce((sum, text) => sum + parse(text), 0))
`
const parseTest = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { parse } from './parse.mjs'

it('parses a price with two separators', () => assert.equal(parse('1,000,000'), 1000000))
`
const cliRepro = 'node cli.mjs 1,000,000 5'
const land = (name, subject) => (_ctx, results) => ({
  label: `land ${name}`,
  bash: { command: `git merge -q --ff-only ${sha(results, name)} && git log -1 --format=%s` },
  expect: subject
})
const fixBrief = (name, task) =>
  `WORKER_${name} Goal: ${cliRepro} prints SUM=1000005. Shape: parse() in parse.mjs owns separator stripping and cli.mjs calls it. ${task} Commit and report "${name} COMMIT=<sha>".`

// Steps 3 and 4: the fix crosses a function boundary, so architect shapes it. A fix proven only by its unit test is
// wrong-surface, so it is flagged and the run returns to evidence before a fresh delegate finishes it.
const wrongSurface = {
  row: 'bug-fix',
  branch: 'crosses-boundary-wrong-surface-returns-to-evidence',
  covers: ['c>e', 'f>h', 'h>i', 'k>l', 'k>m'],
  skill: 'poteto-mode',
  goal: 'Fix the sum CLI printing NaN for node cli.mjs 1,000,000 5.',
  outcome: 'The unit test passed while the CLI still printed NaN, so the parent flagged the wrong surface, found the duplicate parser, and a fresh delegate moved the CLI to parse().',
  async setup(cwd, git) {
    await writeFile(join(cwd, 'parse.mjs'), parseLib)
    await writeFile(join(cwd, 'cli.mjs'), sumCli)
    await git('init', '-q')
    await git('add', '.')
    await git('commit', '-qm', 'chore: add sum cli')
  },
  script: [
    (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/bug-fix.md` }, expect: /Unit tests show branch behavior, not bug absence/ }),
    { label: 'reproduce on the cli', bash: { command: cliRepro }, expect: /SUM=NaN/ },
    { label: 'runtime evidence confirms mechanism', bash: { command: `node -e "console.log('STRIPPED=' + '1,000,000'.replace(',', ''))"` }, expect: /STRIPPED=1000,000/ },
    (ctx) => ({
      label: 'read architect skill',
      bash: { command: `grep -v -e '^In Pi, read' -e '^In Claude Code, read' -e '^$' "${ctx.skillDir}/../architect/SKILL.md" | shasum -a 256` },
      expect: /^28b17c1a9246a155/
    }),
    (ctx) => ({ label: 'write repro', write: { path: `${ctx.cwd}/parse.test.mjs`, content: parseTest } }),
    { label: 'repro fails', bash: { command: runTests }, expect: /NaN !== 1000000[\s\S]*EXIT=1/ },
    {
      label: 'commit repro first',
      bash: { command: 'git add parse.test.mjs && git commit -qm "test(parse): reproduce a kept separator" && git log -1 --format=%s' },
      expect: /reproduce a kept separator/
    },
    { label: 'delegate fix', delegate: { access: 'worktree', kind: 'poteto-agent', role, brief: fixBrief('parser', 'Scope: parse.mjs and cli.mjs.') }, expect: /parser COMMIT=[0-9a-f]{40}/ },
    land('parser', /fix\(parse\): strip every separator/),
    { label: 'unit test passes', bash: { command: runTests }, expect: /EXIT=0/ },
    { label: 'original repro still fails', bash: { command: cliRepro }, expect: /SUM=NaN/ },
    { label: 'return to evidence', bash: { command: `echo CLI_CALLS_PARSE=$(grep -c "from './parse.mjs'" cli.mjs) CLI_OWN_REPLACE=$(grep -c "replace(" cli.mjs)` }, expect: /CLI_CALLS_PARSE=0 CLI_OWN_REPLACE=1/ },
    {
      label: 'fresh delegate',
      delegate: {
        access: 'worktree',
        kind: 'poteto-agent',
        role,
        brief: fixBrief('caller', `Scope: cli.mjs. Prior delegate report: parse.test.mjs passes. Parent check failed: ${cliRepro} still printed SUM=NaN, because cli.mjs strips separators with its own toNumber() and never calls parse().`)
      },
      expect: /caller COMMIT=[0-9a-f]{40}/
    },
    land('caller', /fix\(cli\): parse arguments with parse\(\)/),
    { label: 'original repro passes on the same surface', bash: { command: cliRepro }, expect: /SUM=1000005/ },
    { text: 'Broken: the CLI printed SUM=NaN. Root cause: two parsers that each stripped one separator. The first fix passed only its unit test and was flagged. After: SUM=1000005.' }
  ],
  workers: {
    parser: [
      (ctx) => ({ label: 'fix parse', write: { path: `${ctx.cwd}/parse.mjs`, content: parseFixed } }),
      { label: 'worker verify', bash: { command: runTests }, expect: /EXIT=0/ },
      { label: 'worker commit', bash: { command: 'git commit -qam "fix(parse): strip every separator"' } },
      head,
      report('parser')
    ],
    caller: [
      (ctx) => ({ label: 'move cli to parse', write: { path: `${ctx.cwd}/cli.mjs`, content: sumCliFixed } }),
      { label: 'worker verify', bash: { command: cliRepro }, expect: /SUM=1000005/ },
      { label: 'worker commit', bash: { command: 'git commit -qam "fix(cli): parse arguments with parse()"' } },
      head,
      report('caller')
    ]
  },
  expect(state) {
    assert.deepEqual(state.commits, [
      'fix(cli): parse arguments with parse()',
      'fix(parse): strip every separator',
      'test(parse): reproduce a kept separator',
      'chore: add sum cli'
    ])
    assert.equal(state.files['cli.mjs'], sumCliFixed)
    assert.equal(state.files['parse.mjs'], parseFixed)
    assert.deepEqual(state.status, [])
  }
}

export default [fixed, inconclusive, hunted, wrongSurface]

// Source-level steps the atlas does not draw as branches.
export const sourceLevel = [
  {
    branch: 'Step 2: drive a stubborn hunt with /loop',
    status: 'difference',
    approved: 'D6',
    evidence:
      'Pi arms the in-session heartbeat with `pstack_loop_start` (`test/integration/agent-wakes.test.ts`). The reference guide has no `/loop` row, so the reference model drops the step and says so.'
  }
]
