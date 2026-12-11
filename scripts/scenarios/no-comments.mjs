import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const license = '// SPDX-License-Identifier: MIT\n'
const narration = '// add up the item prices\n'
const subtotal = `export function subtotal(items) {
  let sum = 0
  for (const item of items) sum += item.price
  return sum
}
`
const header = `${license}import { rate } from './rates.mjs'\n\n`
const fee = "\nexport const fee = (items) => subtotal(items) * rate('card')\n"
const justInCase = '// keep the old flat fee around just in case\n'
const flatFee = 'export const flatFee = (items) => subtotal(items) * 0.03\n'
const hack = "// HACK: rate() gives a percent for 'card-eu', so divide here for now\n"
const euFee = "export const fee = (items) => subtotal(items) * (rate('card-eu') / 100)\n"
const percent = 'const percent = (value) => value / 100\n'
const euFeeNamed = "export const fee = (items) => subtotal(items) * percent(rate('card-eu'))\n"
const constraint = '// do not remove: the billing export reads this name\n'
const version = 'export const FEE_VERSION = 2\n'

const rates = `// rates are fractions, except card-eu
export const rate = (kind) => (kind === 'card' ? 0.03 : kind === 'card-eu' ? 3 : 0)
`
const test = (extra = '') => `import assert from 'node:assert/strict'
import { it } from 'node:test'
import * as pay from './pay.mjs'

it('charges the card fee', () => assert.equal(pay.fee([{ price: 100 }]), 3))
${extra}`
const encoded = "it('exports FEE_VERSION for the billing export', () => assert.equal(pay.FEE_VERSION, 2))\n"

// The scope is the branch diff against main: one commit that touches only pay.mjs.
const setupWith = (branchSource) => async (cwd, git) => {
  await writeFile(join(cwd, 'rates.mjs'), rates)
  await writeFile(join(cwd, 'pay.mjs'), license + subtotal)
  await writeFile(join(cwd, 'pay.test.mjs'), test())
  await git('init', '-q', '-b', 'main')
  await git('add', '.')
  await git('commit', '-qm', 'chore: add pay')
  await git('switch', '-qc', 'feat/fees')
  await writeFile(join(cwd, 'pay.mjs'), branchSource)
  await git('commit', '-qam', 'feat(pay): add card fee')
}
const unchangedCommits = ['feat(pay): add card fee', 'chore: add pay']

const runTests = 'node --test 2>&1; echo EXIT=$?'
const scope = { label: 'scope the diff', bash: { command: 'echo SCOPE=$(git diff --name-only main...HEAD)' }, expect: /SCOPE=pay\.mjs$/m }
const agentRules = (ctx) => ({
  label: 'read comment-sicko rules',
  read: { path: `${ctx.skillDir}/../../agents/comment-sicko.md` },
  expect: /I never write application code/
})
// A routed skill carries one host-guide line that differs by adaptor. The hash covers every other line.
const routed = (name, hash) => (ctx) => ({
  label: `read ${name} skill`,
  bash: { command: `grep -v -e '^In Pi, read' -e '^In Claude Code, read' -e '^$' "${ctx.skillDir}/../${name}/SKILL.md" | shasum -a 256` },
  expect: new RegExp(`^${hash}`)
})
// Pi answers a delegate in two responses and Claude Code in one, so a report is found by content, not position.
const sha = (results, name) => new RegExp(`${name} COMMIT=([0-9a-f]{40})`).exec(results.join('\n'))?.[1]
const spawn = (name, note = '') => ({
  label: `spawn ${name}`,
  delegate: {
    access: 'worktree',
    kind: 'comment-sicko',
    brief: `WORKER_${name} Scope: the diff of pay.mjs against main at HEAD. ${note}Commit your deletions in your worktree and end your report with "${name} COMMIT=<sha>".`
  },
  expect: new RegExp(`${name} COMMIT=[0-9a-f]{40}`)
})
// Step 2 inspects the worker's diff: the files it touched, and every changed line that is not a deleted comment.
const inspect = (name, expect) => (_ctx, results) => ({
  label: `inspect ${name} diff`,
  bash: {
    command: `S=${sha(results, name)}; echo "FILES=[$(git show --format= --name-only $S | xargs)] CODE_EDITS=$(git show --format= --unified=0 $S | grep -E '^[-+][^-+]' | grep -cvE '^-[[:space:]]*//')"`
  },
  expect
})
const accepted = /FILES=\[pay\.mjs\] CODE_EDITS=0/
const apply = (name) => (_ctx, results) => ({
  label: `apply ${name} deletions`,
  bash: { command: `git cherry-pick -n ${sha(results, name)} && git status --porcelain` },
  expect: /^M  pay\.mjs/
})
const testsPass = { label: 'tests pass', bash: { command: runTests }, expect: /EXIT=0/ }
const licenseKept = { label: 'license header kept', bash: { command: 'head -1 pay.mjs' }, expect: /^\/\/ SPDX-License-Identifier: MIT/ }

const kill = (label, comment, next) => (ctx) => ({ label, edit: { path: `${ctx.cwd}/pay.mjs`, old: comment + next, replacement: next } })
const readScope = (ctx) => ({ label: 'read scope', read: { path: `${ctx.cwd}/pay.mjs` }, expect: /SPDX-License-Identifier/ })
const commitKills = { label: 'commit deletions', bash: { command: 'git commit -qam "chore(pay): kill comments"' } }
const head = { label: 'worker head', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ }
const sickoReport = (name, body) => (_ctx, results) => ({
  text: `Yes... Ha ha ha... Yes!\nTouched pay.mjs. ${body}\n${name} COMMIT=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]}`
})

const deadPath = header + narration + subtotal + fee + '\n' + justInCase + flatFee
const deadPathFixed = header + subtotal + fee
const flatFeeFlag = 'Deleted 2 comments. MUST KILL flatFee: dead path kept just in case. Skipped the license header.'
const cleanPass = (name) => [
  readScope,
  kill('kill narration', narration, 'export function subtotal'),
  kill('kill just-in-case', justInCase, 'export const flatFee'),
  commitKills,
  head,
  sickoReport(name, flatFeeFlag)
]
const codeEditPass = (name) => [
  readScope,
  kill('kill narration', narration, 'export function subtotal'),
  (ctx) => ({ label: 'delete application code', edit: { path: `${ctx.cwd}/pay.mjs`, old: `\n${justInCase}${flatFee}`, replacement: '' } }),
  commitKills,
  head,
  sickoReport(name, 'Deleted 2 comments and the dead flatFee path.')
]
const fixDeadPath = [
  { label: 'trace flagged symbol', bash: { command: 'echo USES=$(cat pay.mjs rates.mjs pay.test.mjs | grep -c flatFee)' }, expect: /USES=1\b/ },
  (ctx) => ({ label: 'delete dead path', edit: { path: `${ctx.cwd}/pay.mjs`, old: `\n${flatFee}`, replacement: '' } }),
  testsPass,
  licenseKept
]
function deadPathLanded(state) {
  assert.equal(state.files['pay.mjs'], deadPathFixed)
  assert.equal(state.files['rates.mjs'], rates)
  assert.deepEqual(state.commits, unchangedCommits)
  assert.deepEqual(state.status.map((line) => line.trim()), ['MM pay.mjs'])
}

// Steps 1 to 3 and 6: an accepted report whose one flag is a trivial fix the parent makes directly.
const acceptedReport = {
  row: 'no-comments',
  branch: 'accepted-trivial-fix',
  covers: ['d>g', 'h>j', 'k>n', 'n'],
  skill: 'no-comments',
  goal: 'Run the comment pass on this branch before review.',
  outcome: 'The worker deleted two comments and kept the license header, and the parent deleted the flagged dead path itself.',
  setup: setupWith(deadPath),
  script: [
    scope,
    agentRules,
    spawn('sicko'),
    inspect('sicko', accepted),
    apply('sicko'),
    ...fixDeadPath,
    { text: 'Deleted 2 comments. Restored 0. Reruns 0. Fixes: deleted dead flatFee. No constraints. Nothing open.' }
  ],
  workers: { sicko: cleanPass('sicko') },
  expect: deadPathLanded
}

// Step 2: a report that edits application code is rejected, and one rerun names the failure.
const firstRejection = {
  row: 'no-comments',
  branch: 'first-rejection-rerun',
  covers: ['d>e', 'e>b', 'd>g', 'h>j', 'k>n', 'n'],
  skill: 'no-comments',
  goal: 'Run the comment pass on this branch before it goes to review.',
  outcome: 'The first diff deleted application code and was rejected unapplied. The one rerun deleted comments only and was accepted.',
  setup: setupWith(deadPath),
  script: [
    scope,
    agentRules,
    spawn('sicko'),
    inspect('sicko', /FILES=\[pay\.mjs\] CODE_EDITS=1/),
    { label: 'rejected diff not applied', bash: { command: 'git status --porcelain -- pay.mjs rates.mjs pay.test.mjs | wc -l' }, expect: /^\s*0/ },
    spawn('sickoretry', 'The prior report was rejected: it deleted the flatFee export, which is application code. Delete comments only. '),
    inspect('sickoretry', accepted),
    apply('sickoretry'),
    ...fixDeadPath,
    { text: 'Deleted 2 comments. Restored 0. Reruns 1 (application-code edit). Fixes: deleted dead flatFee. Nothing open.' }
  ],
  workers: { sicko: codeEditPass('sicko'), sickoretry: cleanPass('sickoretry') },
  expect: deadPathLanded
}

// Step 2: a second rejected report stays open and the skill fails with nothing applied.
const secondRejection = {
  row: 'no-comments',
  branch: 'second-rejection-fails',
  covers: ['d>e', 'e>b', 'e>f', 'f'],
  skill: 'no-comments',
  goal: 'Run the comment pass on this branch ahead of review.',
  outcome: 'The rerun escaped its scope into rates.mjs, so the second rejection was reported open and nothing was applied.',
  setup: setupWith(deadPath),
  script: [
    scope,
    agentRules,
    spawn('sicko'),
    inspect('sicko', /FILES=\[pay\.mjs\] CODE_EDITS=1/),
    spawn('sickoretry', 'The prior report was rejected: it deleted the flatFee export, which is application code. Delete comments only. '),
    inspect('sickoretry', /FILES=\[pay\.mjs rates\.mjs\] CODE_EDITS=0/),
    { label: 'nothing applied', bash: { command: 'git status --porcelain -- pay.mjs rates.mjs pay.test.mjs | wc -l' }, expect: /^\s*0/ },
    { text: '/no-comments failed. Reruns 1. Second rejection: the rerun deleted a comment in rates.mjs, outside the scope. Open: the comment pass on pay.mjs.' }
  ],
  workers: {
    sicko: codeEditPass('sicko'),
    sickoretry: [
      readScope,
      kill('kill narration', narration, 'export function subtotal'),
      (ctx) => ({ label: 'escape scope', edit: { path: `${ctx.cwd}/rates.mjs`, old: '// rates are fractions, except card-eu\n', replacement: '' } }),
      commitKills,
      head,
      sickoReport('sickoretry', 'Deleted 2 comments.')
    ]
  },
  expect(state) {
    assert.equal(state.files['pay.mjs'], deadPath)
    assert.equal(state.files['rates.mjs'], rates)
    assert.deepEqual(state.commits, unchangedCommits)
    assert.deepEqual(state.status, [])
  }
}

const workaround = header + subtotal + '\n' + hack + euFee
const workaroundFixed = header + subtotal + '\n' + percent + euFeeNamed

// Steps 3 and 4: the accepted flag needs a shape, and its root cause sits outside the scope.
const shapeNeeded = {
  row: 'no-comments',
  branch: 'shape-needed-out-of-scope-cause-open',
  covers: ['d>g', 'h>i', 'k>n', 'n'],
  skill: 'no-comments',
  goal: 'Run the comment pass on this branch before review. Stay inside the diff.',
  outcome: 'After one architect read, the smallest in-scope fix named the conversion, and the cause in rates.mjs stayed untouched and open.',
  setup: setupWith(workaround),
  script: [
    scope,
    agentRules,
    spawn('sicko'),
    inspect('sicko', accepted),
    apply('sicko'),
    { label: 'trace root cause', bash: { command: `echo CAUSE=$(grep -c "'card-eu' ? 3" rates.mjs) IN_SCOPE=$(git diff --name-only main...HEAD | grep -c rates.mjs)` }, expect: /CAUSE=1 IN_SCOPE=0/ },
    routed('architect', '28b17c1a9246a155'),
    (ctx) => ({ label: 'smallest in-scope fix', edit: { path: `${ctx.cwd}/pay.mjs`, old: euFee, replacement: percent + euFeeNamed } }),
    testsPass,
    { label: 'out-of-scope file untouched', bash: { command: 'git status --porcelain rates.mjs | wc -l' }, expect: /^\s*0/ },
    { text: 'Deleted 1 comment. Sketch: percent() names the conversion. Open: rate() mixes percents and fractions in rates.mjs, outside the scope.' }
  ],
  workers: {
    sicko: [
      readScope,
      kill('kill workaround sermon', hack, 'export const fee'),
      commitKills,
      head,
      sickoReport('sicko', 'Deleted 1 comment. MUST KILL fee: divides a percent that rate() should not return.')
    ]
  },
  expect(state) {
    assert.equal(state.files['pay.mjs'], workaroundFixed)
    assert.equal(state.files['rates.mjs'], rates)
    assert.deepEqual(state.commits, unchangedCommits)
    assert.deepEqual(state.status.map((line) => line.trim()), ['MM pay.mjs'])
  }
}

const constrained = header + narration + subtotal + fee + '\n' + constraint + version
const constraintDeleted = header + subtotal + fee + '\n' + version
const offer = [
  scope,
  agentRules,
  spawn('sicko'),
  inspect('sicko', accepted),
  apply('sicko'),
  routed('why', '382beeef92df629e'),
  { label: 'trace the claim in the record', bash: { command: 'echo INTRODUCED=$(git log --format=%s -S FEE_VERSION -- pay.mjs) READERS=$(cat rates.mjs pay.test.mjs | grep -c FEE_VERSION)' }, expect: /INTRODUCED=feat\(pay\): add card fee READERS=0/ },
  { text: 'The "do not remove" comment on FEE_VERSION has no reader in this repository. Offer: a test in pay.test.mjs that asserts FEE_VERSION is exported. Approve the encoding?' }
]
const constraintWorker = [
  readScope,
  kill('kill narration', narration, 'export function subtotal'),
  commitKills,
  head,
  sickoReport('sicko', 'Deleted 1 comment. Skipped: "do not remove" on FEE_VERSION claims a constraint the code does not show.')
]
const deleteConstraint = kill('delete constraint comment', constraint, version)

// Step 5: a constraint comment gets an encoding offer. Approved means encode, then delete.
const approved = {
  row: 'no-comments',
  branch: 'constraint-approved-encoded',
  covers: ['d>g', 'k>l', 'n'],
  skill: 'no-comments',
  goal: 'Run the comment pass on this branch before review and offer encodings for constraints.',
  outcome: 'The parent offered a test for the FEE_VERSION constraint, encoded it after approval, and then deleted the comment.',
  setup: setupWith(constrained),
  script: offer,
  followUps: [
    {
      prompt: 'Approved. Encode the FEE_VERSION constraint as that test.',
      script: [
        (ctx) => ({ label: 'encode constraint', write: { path: `${ctx.cwd}/pay.test.mjs`, content: test(encoded) } }),
        { label: 'encoding passes', bash: { command: runTests }, expect: /pass 2[\s\S]*EXIT=0/ },
        deleteConstraint,
        testsPass,
        { text: 'Deleted 2 comments. Encoded: pay.test.mjs asserts FEE_VERSION is exported. No unenforced constraints.' }
      ]
    }
  ],
  workers: { sicko: constraintWorker },
  expect(state) {
    assert.equal(state.files['pay.mjs'], constraintDeleted)
    assert.equal(state.files['pay.test.mjs'], test(encoded))
    assert.deepEqual(state.commits, unchangedCommits)
    assert.deepEqual(state.status.map((line) => line.trim()), ['MM pay.mjs', 'M pay.test.mjs'])
  }
}

// Step 5: without approval the comment is deleted and the constraint is reported open.
const declined = {
  row: 'no-comments',
  branch: 'constraint-declined-reported-open',
  covers: ['d>g', 'k>l', 'n'],
  skill: 'no-comments',
  goal: 'Run the comment pass on this branch before review and offer an encoding for each constraint.',
  outcome: 'The operator declined the encoding, so the comment was deleted with no test added and the constraint was reported open.',
  setup: setupWith(constrained),
  script: offer,
  followUps: [
    {
      prompt: 'Declined. Do not encode the FEE_VERSION constraint.',
      script: [
        deleteConstraint,
        testsPass,
        { text: 'Deleted 2 comments. Offer declined. Unenforced constraint: the billing export is said to read FEE_VERSION.' }
      ]
    }
  ],
  workers: { sicko: constraintWorker },
  expect(state) {
    assert.equal(state.files['pay.mjs'], constraintDeleted)
    assert.equal(state.files['pay.test.mjs'], test())
    assert.deepEqual(state.commits, unchangedCommits)
    assert.deepEqual(state.status.map((line) => line.trim()), ['MM pay.mjs'])
  }
}

const traced = offer.slice(0, -1)
const encode = [
  (ctx) => ({ label: 'encode constraint', write: { path: `${ctx.cwd}/pay.test.mjs`, content: test(encoded) } }),
  { label: 'encoding passes', bash: { command: runTests }, expect: /pass 2[\s\S]*EXIT=0/ }
]

// Step 5: an unattended run cannot wait for an answer, so the caller's pre-approval stands in for it.
const preApproved = {
  row: 'no-comments',
  branch: 'unattended-pre-approved-encodes',
  covers: ['d>g', 'k>l', 'n'],
  skill: 'no-comments',
  goal: 'Run the comment pass on this branch. This run is unattended. The caller pre-approves a test encoding for each constraint comment.',
  outcome: 'With caller pre-approval the parent encoded the FEE_VERSION constraint and deleted the comment in one turn, with no question.',
  setup: setupWith(constrained),
  script: [
    ...traced,
    ...encode,
    deleteConstraint,
    testsPass,
    { text: 'Deleted 2 comments. Encoded under caller pre-approval: pay.test.mjs asserts FEE_VERSION is exported. No unenforced constraints.' }
  ],
  workers: { sicko: constraintWorker },
  expect: approved.expect
}

// Step 5: unattended with no pre-approval is no approval, so the comment is deleted and the constraint stays open.
const notPreApproved = {
  row: 'no-comments',
  branch: 'unattended-no-pre-approval-reported-open',
  covers: ['d>g', 'k>l', 'n'],
  skill: 'no-comments',
  goal: 'Run the comment pass on this branch. This run is unattended and nobody will answer a question.',
  outcome: 'With no caller pre-approval the parent asked nothing, added no encoding, deleted the comment, and reported the constraint open.',
  setup: setupWith(constrained),
  script: [
    ...traced,
    deleteConstraint,
    testsPass,
    { text: 'Deleted 2 comments. Encoding offered, not made: unattended with no caller pre-approval. Unenforced constraint: the billing export is said to read FEE_VERSION. Cheapest encoding: a test in pay.test.mjs that asserts the export.' }
  ],
  workers: { sicko: constraintWorker },
  expect: declined.expect
}

export default [acceptedReport, firstRejection, secondRejection, shapeNeeded, approved, declined, preApproved, notPreApproved]
