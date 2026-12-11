import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const cart = (qty) => `export const total = (items) => items.reduce((sum, item) => sum + item.price * ${qty}, 0)\n`
const discount = 'export const discounted = (items, percent) => total(items) * (1 - percent / 100)\n'
const buggy = cart('item.qty') + discount
const sound = cart('(item.qty ?? 1)') + discount
const plan = '# Plan: empty cart\n\nThe checkout page calls total() and discounted() with no empty-cart guard, because both return 0 for an empty cart.\n'
const probe = (call) => `node -e "import('./cart.mjs').then((m) => console.log('OUT=' + m.${call}))"`
const missingQty = probe('total([{ price: 5 }])')
const missingQtyDiscount = probe('discounted([{ price: 5 }], 10)')
const emptyCart = probe('total([])')
const emptyDiscount = probe('discounted([], 10)')
const negativeQty = probe('total([{ price: 5, qty: -1 }])')
const intent = 'Intent: total() multiplies price by qty, a line with no qty counts as one unit, and discounted() takes a percentage off.'
const adversaryBrief = 'Break this change. Prove each finding with a run against the real code. Keep repros in your own worktree. Report each finding with a title, the exact command, the output it printed, and the output the intent requires. Leave out anything you did not run. No findings is a valid result.'
const found = (results, key) => new RegExp(`${key}=([0-9a-f]{40})`).exec(results.join('\n'))?.[1]

// A branch with one committed change and one uncommitted change on top of main.
const branch = (committed, working, subject) =>
  async function setup(cwd, git) {
    await writeFile(join(cwd, 'cart.mjs'), 'export const total = (items) => items.reduce((sum, item) => sum + item.price, 0)\n')
    await git('init', '-q', '-b', 'main')
    await git('add', '.')
    await git('commit', '-qm', 'chore: add cart total')
    await git('switch', '-qc', 'feat/qty')
    await writeFile(join(cwd, 'cart.mjs'), committed)
    await git('commit', '-qam', subject)
    await writeFile(join(cwd, 'cart.mjs'), working)
  }

const readSkill = (ctx) => ({ label: 'read interrogate skill', read: { path: `${ctx.skillDir}/SKILL.md` }, expect: /A finding survives only when a run proves it/ })
// Fan out borrows Phase A steps 3 and 4 and Phase B of the arena skill, which both guides say to read.
const readArena = (ctx) => ({ label: 'read arena skill', read: { path: `${ctx.skillDir}/../arena/SKILL.md` }, expect: /## Phase B: Fan out/ })
const mergeBase = { label: 'merge base', bash: { command: 'echo BASE=$(git merge-base main HEAD)' }, expect: /BASE=[0-9a-f]{40}/ }
const scope = (_ctx, results) => ({
  label: 'scope through the working tree',
  bash: { command: `git diff --stat ${found(results, 'BASE')} && git log --format=%s main..HEAD` },
  expect: /cart\.mjs/
})
// The stash commit carries the uncommitted part of the scope without touching the working tree.
const snapshot = { label: 'snapshot uncommitted changes', bash: { command: 'echo STASH=$(git stash create)' }, expect: /STASH=[0-9a-f]{40}/ }
const fanOut = (names, expect, seats = []) => (_ctx, results) => ({
  label: 'fan out adversaries',
  fanout: {
    workers: names.map((name, seat) => ({
      ...seats[seat],
      access: 'worktree',
      brief: `WORKER_${name} Scope: the feat/qty diff to cart.mjs through the working tree. Copy the uncommitted part with git checkout STASH=${found(results, 'STASH')} -- . ${intent} ${adversaryBrief}`
    }))
  },
  expect
})
const all = (...parts) => new RegExp(`^${parts.map((part) => `(?=[\\s\\S]*${part})`).join('')}`)
const rerun = (label, command, expect) => ({ label: `rerun ${label}`, bash: { command }, expect })
const noFix = { label: 'no fix applied', bash: { command: 'git status --porcelain -- cart.mjs && git log -1 --format=%s' }, expect: /M cart\.mjs/ }

// An adversary copies the uncommitted change into its own worktree, then proves or fails to prove a failure.
const adversary = (name, command, expect, report) => [
  (ctx) => ({ label: `${name} copy uncommitted`, bash: { command: `git checkout ${/STASH=([0-9a-f]{40})/.exec(ctx.brief)?.[1]} -- .` } }),
  { label: `${name} run`, bash: { command }, expect },
  { text: report }
]
const reviewOnly = (working, subject) => (state) => {
  assert.deepEqual(state.commits, [subject, 'chore: add cart total'])
  assert.equal(state.files['cart.mjs'], working)
  assert.equal(state.status.length, 1)
  assert.match(state.status[0], /M cart\.mjs$/)
}
const review = [
  readArena,
  snapshot,
  fanOut(['alpha', 'beta'], all('FINDING_alpha', 'FINDING_beta')),
  rerun('alpha finding', missingQty, /OUT=NaN/),
  rerun('beta finding', missingQtyDiscount, /OUT=NaN/),
  noFix,
  {
    text: `Intent: a line with no qty counts as one unit.\nFindings: one. ${missingQty} prints OUT=NaN where the intent requires OUT=5. Found by alpha and beta, merged because both come from the missing qty default.\nDropped: alpha 0, beta 0.\nNo fix applied.`
  }
]
const provers = {
  alpha: adversary('alpha', missingQty, /OUT=NaN/, `FINDING_alpha missing qty gives NaN. Command: ${missingQty}. Output: OUT=NaN. Required: OUT=5.`),
  beta: adversary('beta', missingQtyDiscount, /OUT=NaN/, `FINDING_beta discount of a line with no qty is NaN. Command: ${missingQtyDiscount}. Output: OUT=NaN. Required: OUT=4.5.`)
}

// Frame, fan out, verify: both findings rerun and reproduce, and they merge because they share one root cause.
const keep = {
  row: 'interrogate',
  branch: 'keep-and-merge-same-root-cause-findings',
  covers: ['f>g', 'i'],
  skill: 'interrogate',
  goal: `Interrogate the cart change on this branch. ${intent}`,
  outcome: 'Two isolated adversaries each proved a failure, both reran, and they merged into one finding with no fix applied.',
  setup: branch(cart('item.qty'), buggy, 'feat(cart): multiply by quantity'),
  script: [readSkill, mergeBase, scope, ...review],
  workers: provers,
  expect: reviewOnly(buggy, 'feat(cart): multiply by quantity')
}

// Verify: a finding that does not rerun, a failure outside the intent, and a style note all drop.
const drop = {
  row: 'interrogate',
  branch: 'drop-unproven-irrelevant-or-stylistic-concern',
  covers: ['f>h', 'i'],
  skill: 'interrogate',
  goal: `Interrogate the cart change on this branch and drop what a run does not prove. ${intent}`,
  outcome: 'One claim did not reproduce, one failure was outside the intent, and one was style, so no finding survived.',
  setup: branch(cart('(item.qty ?? 1)'), sound, 'feat(cart): multiply by quantity'),
  script: [
    readSkill,
    mergeBase,
    scope,
    readArena,
    snapshot,
    fanOut(['alpha', 'beta'], all('FINDING_alpha', 'STYLE_alpha', 'FINDING_beta')),
    rerun('alpha finding', emptyCart, /OUT=0/),
    rerun('beta finding', negativeQty, /OUT=-5/),
    noFix,
    {
      text: 'Intent: a line with no qty counts as one unit.\nFindings: no verified findings.\nDropped: alpha 2. The empty-cart claim printed OUT=0 on rerun, and the naming note had no run. Beta 1. A negative qty does print OUT=-5, but the intent says nothing about negative quantities.\nNo fix applied.'
    }
  ],
  workers: {
    alpha: adversary(
      'alpha',
      emptyCart,
      /OUT=0/,
      `FINDING_alpha an empty cart throws. Command: ${emptyCart}. Output: TypeError. Required: OUT=0. STYLE_alpha rename total to sum.`
    ),
    beta: adversary('beta', negativeQty, /OUT=-5/, `FINDING_beta a negative qty gives a negative total. Command: ${negativeQty}. Output: OUT=-5. Required: an error.`)
  },
  expect: reviewOnly(sound, 'feat(cart): multiply by quantity')
}

// A plan as the scope: adversaries probe the current tree, and no findings is a valid verdict.
const noFindings = {
  row: 'interrogate',
  branch: 'plan-scope-no-findings-is-valid',
  covers: ['i'],
  skill: 'interrogate',
  goal: 'Interrogate the plan in docs/plan.md against the current tree.',
  outcome: 'Both adversaries probed the tree the plan relies on and reported nothing, so the verdict was no verified findings.',
  async setup(cwd, git) {
    await mkdir(join(cwd, 'docs'))
    await writeFile(join(cwd, 'cart.mjs'), sound)
    await writeFile(join(cwd, 'docs/plan.md'), plan)
    await git('init', '-q', '-b', 'main')
    await git('add', '.')
    await git('commit', '-qm', 'docs: plan the empty cart')
  },
  script: [
    readSkill,
    (ctx) => ({ label: 'read the plan', read: { path: `${ctx.cwd}/docs/plan.md` }, expect: /no empty-cart guard/ }),
    readArena,
    { label: 'nothing uncommitted to copy', bash: { command: 'echo STASH=$(git stash create)' }, expect: /STASH=\s*$/ },
    {
      label: 'fan out adversaries',
      fanout: {
        workers: ['alpha', 'beta'].map((name) => ({
          access: 'worktree',
          brief: `WORKER_${name} Scope: the plan in docs/plan.md. Intent: checkout needs no empty-cart guard because total() and discounted() return 0 for an empty cart. ${adversaryBrief} For a plan, probe the current tree.`
        }))
      },
      expect: all('NONE_alpha', 'NONE_beta')
    },
    { text: 'Intent: checkout needs no empty-cart guard.\nFindings: no verified findings.\nDropped: alpha 0, beta 0.\nNo fix applied.' }
  ],
  workers: {
    alpha: [{ label: 'alpha probe', bash: { command: emptyCart }, expect: /OUT=0/ }, { text: 'NONE_alpha No findings.' }],
    beta: [{ label: 'beta probe', bash: { command: emptyDiscount }, expect: /OUT=0/ }, { text: 'NONE_beta No findings.' }]
  },
  expect(state) {
    assert.deepEqual(state.commits, ['docs: plan the empty cart'])
    assert.equal(state.files['cart.mjs'], sound)
    assert.deepEqual(state.status, [])
  }
}

// Frame: the commits do not state the intent, so the parent asks before it spawns anyone.
const unclear = {
  row: 'interrogate',
  branch: 'ask-only-if-intent-unclear',
  covers: ['f>g', 'i'],
  skill: 'interrogate',
  goal: 'Interrogate the cart work in progress on this branch.',
  outcome: 'The intent was unclear, so the parent asked before spawning, and the answer framed a review that kept one finding.',
  setup: branch(cart('item.qty'), buggy, 'wip'),
  script: [
    readSkill,
    mergeBase,
    scope,
    (_ctx, results) => ({ label: 'commits state no intent', bash: { command: `git log --format=%s ${found(results, 'BASE')}..HEAD` }, expect: /^wip\s*$/ }),
    { text: 'The only commit says "wip" and no PR describes the change. What should total() do with a line that has no qty?' }
  ],
  followUps: [{ prompt: 'A line that has no qty should count as one unit, and discounted() takes a percentage off.', script: review }],
  workers: provers,
  expect: reviewOnly(buggy, 'wip')
}

// Fan out: the reviewers come from the `interrogate reviewers` line, whose default names these three slugs. Claude
// Code's model maps each slug with the guide's Models table. Pi resolves the name against its catalog in code.
const reviewerSlugs = ['claude-fable-5-2-high', 'claude-opus-5-5-high-fast', 'gemini-4-neon-xhigh']
const configured = {
  row: 'interrogate',
  branch: 'choose-configured-reviewers',
  covers: ['f>g', 'i'],
  skill: 'interrogate',
  goal: `Interrogate the cart change on this branch with the three configured reviewers. ${intent}`,
  outcome: 'Three reviewers named by the default role line each ran isolated on both hosts, two proved one shared failure, and one found nothing.',
  setup: branch(cart('item.qty'), buggy, 'feat(cart): multiply by quantity'),
  script: [
    readSkill,
    mergeBase,
    scope,
    readArena,
    snapshot,
    fanOut(
      ['alpha', 'beta', 'gamma'],
      all('FINDING_alpha', 'FINDING_beta', 'NONE_gamma'),
      reviewerSlugs.map((model) => ({ role: 'interrogate reviewers', model }))
    ),
    rerun('alpha finding', missingQty, /OUT=NaN/),
    rerun('beta finding', missingQtyDiscount, /OUT=NaN/),
    noFix,
    {
      text: `Intent: a line with no qty counts as one unit.\nFindings: one. ${missingQty} prints OUT=NaN where the intent requires OUT=5. Found by alpha and beta, merged because both come from the missing qty default.\nDropped: alpha 0, beta 0, gamma 0.\nNo fix applied.`
    }
  ],
  workers: { ...provers, gamma: adversary('gamma', emptyCart, /OUT=0/, 'NONE_gamma No findings.') },
  expect: reviewOnly(buggy, 'feat(cart): multiply by quantity')
}

// Source-level branches the atlas does not draw as exits, so `parity:verify` does not read them.
export const sourceLevel = [
  {
    branch: 'Fan out: a reviewer slug the host cannot run',
    status: 'difference',
    approved: 'D4',
    evidence:
      'Replayed by `interrogate/choose-configured-reviewers`, which checks that all three seats run. What each host does with the slug differs. On Claude Code the model maps `claude-fable-*` and `claude-opus-*` to `model: fable` or `opus` with an effort, and omits `model` for the Gemini seat so it runs on the session model. On Pi `requestModel` in `src/models.ts` resolves only an exact `provider/model-id`, so each Cursor slug is reported as unavailable and the seat runs on the `interrogate reviewers` model. Pi never picks the nearest slug of the same family and never drops a seat. `test/integration/delegate-model.test.ts` checks that fallback and its notice for `bug-fix`, not for this role.'
  }
]

export default [keep, drop, noFindings, unclear, configured]
