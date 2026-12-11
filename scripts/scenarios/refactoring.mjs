import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const lib = (qty, dead = true) => `export function computeTotal(items, taxRate) {
  let sum = 0
  for (const item of items) sum += item.price * ${qty}
  return Math.round(sum * (1 + taxRate) * 100) / 100
}

export const legacyTotal = (items) => computeTotal(items, 0.1)
${dead ? '\nexport const unusedDiscount = (sum) => sum * 0.9\n' : ''}`
const reshaped = `export function total(items, taxRate = 0.1) {
  let sum = 0
  for (const item of items) sum += item.price * item.qty
  return Math.round(sum * (1 + taxRate) * 100) / 100
}
`
const cart = (name) => `import { ${name} } from './lib.mjs'

export const cartTotal = (items) => ${name}(items)
`
const invoice = (name) => `import { ${name} } from './lib.mjs'

export const invoiceLine = (items) => 'Total: ' + ${name}(items).toFixed(2)
`
const reportCli = `import { cartTotal } from './cart.mjs'
import { invoiceLine } from './invoice.mjs'

const items = [{ price: 5, qty: 2 }, { price: 1.25, qty: 4 }]
console.log(cartTotal(items))
console.log(invoiceLine(items))
`
const pin = (extra = '') => `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { cartTotal } from './cart.mjs'
import { invoiceLine } from './invoice.mjs'

const items = [{ price: 5, qty: 2 }, { price: 1.25, qty: 4 }]

it('pins the cart total', () => assert.equal(cartTotal(items), 16.5))
it('pins the invoice line', () => assert.equal(invoiceLine(items), 'Total: 16.50'))
${extra}`
const zeroPin = `it('pins a zero quantity as one unit', () => assert.equal(cartTotal([{ price: 5, qty: 0 }]), 5.5))
`
const zeroQty = '(item.qty || 1)'

const setupWith = (qty) => async (cwd, git) => {
  await writeFile(join(cwd, 'lib.mjs'), lib(qty))
  await writeFile(join(cwd, 'cart.mjs'), cart('legacyTotal'))
  await writeFile(join(cwd, 'invoice.mjs'), invoice('legacyTotal'))
  await writeFile(join(cwd, 'report.mjs'), reportCli)
  await git('init', '-q')
  await git('add', '.')
  await git('commit', '-qm', 'chore: add totals')
}
const setup = setupWith('item.qty')

const runTests = 'node --test 2>&1; echo EXIT=$?'
const artifact = 'node report.mjs | shasum -a 256'
const playbook = (expect) => (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/refactoring.md` }, expect })
const trace = { label: 'trace contract', bash: { command: 'grep -c legacyTotal cart.mjs invoice.mjs lib.mjs' }, expect: /cart\.mjs:2/ }
// A routed skill carries one host-guide line that differs by adaptor. The hash covers every other line.
const routed = (name, hash) => (ctx) => ({
  label: `read ${name} skill`,
  bash: { command: `grep -v -e '^In Pi, read' -e '^In Claude Code, read' -e '^$' "${ctx.skillDir}/../${name}/SKILL.md" | shasum -a 256` },
  expect: new RegExp(`^${hash}`)
})
const todos = (...items) => ({ plan: { items: items.map((content) => ({ content, status: 'pending' })) } })
const writePin = (extra) => (ctx) => ({ label: 'write pin', write: { path: `${ctx.cwd}/pin.test.mjs`, content: pin(extra) } })
const pinGreen = { label: 'pin green', bash: { command: runTests }, expect: /EXIT=0/ }
const commitPin = {
  label: 'commit pin before structure',
  bash: { command: 'git add pin.test.mjs && git commit -qm "test(totals): pin current totals" && git log -1 --format=%s' },
  expect: /pin current totals/
}
// Pi answers a delegate in two responses and Claude Code in one, so a report is found by content, not position.
const sha = (results, name) => new RegExp(`${name} COMMIT=([0-9a-f]{40})`).exec(results.join('\n'))?.[1]
const head = { label: 'worker head', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ }
const report = (name) => (_ctx, results) => ({ text: `${name} COMMIT=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]}` })
const land = (name, subject) => (_ctx, results) => ({
  label: `land ${name}`,
  bash: { command: `git merge -q --ff-only ${sha(results, name)} && git log -1 --format=%s` },
  expect: subject
})
const delegate = (name, task, expect = new RegExp(`${name} COMMIT=[0-9a-f]{40}`)) => ({
  label: `delegate ${name}`,
  delegate: {
    access: 'worktree',
    kind: 'poteto-agent',
    // Step 5 names the configured refactoring model, which is the `feature, refactoring` role line.
    role: 'feature, refactoring',
    brief: `WORKER_${name} Goal: restructure the totals module with no behavior change. ${task} Behavior to hold: pin.test.mjs stays green. Commit each step and report "${name} COMMIT=<sha>".`
  },
  expect
})
const noOldNames = {
  label: 'spot-check renames',
  bash: { command: 'echo OLD_NAMES=$(cat lib.mjs cart.mjs invoice.mjs report.mjs | grep -c -e legacyTotal -e computeTotal)' },
  expect: /OLD_NAMES=0\b/
}
const readerLoad = (base) => ({
  label: 'reader load',
  bash: { command: `git diff --numstat ${base} -- lib.mjs cart.mjs invoice.mjs totals.mjs | awk '{ a += $1; d += $2 } END { print (d > a ? "LOAD=reduced" : "LOAD=not-reduced") }'` }
})

const subtract = (qty) => [
  (ctx) => ({ label: 'subtract dead code', write: { path: `${ctx.cwd}/lib.mjs`, content: lib(qty, false) } }),
  { label: 'subtract verify', bash: { command: runTests }, expect: /EXIT=0/ },
  { label: 'subtract commit', bash: { command: 'git commit -qam "refactor(totals): delete unused discount"' } }
]
const migrate = (callers) => [
  (ctx) => ({ label: 'reshape api', write: { path: `${ctx.cwd}/lib.mjs`, content: reshaped } }),
  ...callers.map((file) => (ctx) => ({
    label: `migrate ${file}`,
    write: { path: `${ctx.cwd}/${file}.mjs`, content: (file === 'cart' ? cart : invoice)('total') }
  }))
]
const reshapeCommit = { label: 'reshape commit', bash: { command: 'git commit -qam "refactor(totals): fold legacyTotal into total"' } }
const ordered = ['refactor(totals): fold legacyTotal into total', 'refactor(totals): delete unused discount', 'test(totals): pin current totals', 'chore: add totals']

// Steps 1 to 8 for an API reshape that crosses a function boundary.
const crossesBoundary = {
  row: 'refactoring',
  branch: 'crosses-boundary-architect',
  covers: ['c>e', 'f>g', 'j>l', 'l>n'],
  skill: 'poteto-mode',
  goal: 'Refactor the totals module so callers use one total() function. Behavior must not change.',
  outcome: 'The pin landed first, the subtraction preceded the caller migration, and the report output hash matched its baseline.',
  setup,
  script: [
    playbook(/### Refactoring/),
    trace,
    { label: 'record baseline', bash: { command: artifact }, expect: /^[0-9a-f]{64}/ },
    writePin(),
    pinGreen,
    commitPin,
    routed('architect', '28b17c1a9246a155'),
    todos('Missing structure: one total() with a default tax rate', 'Target: lib exports total, callers import it, legacyTotal and computeTotal are gone'),
    delegate('mover', 'Scope: lib.mjs, cart.mjs, invoice.mjs. First delete unusedDiscount. Then rename computeTotal to total with taxRate = 0.1, move both callers, and delete legacyTotal in the same commit.'),
    land('mover', /fold legacyTotal into total/),
    pinGreen,
    (_ctx, results) => ({
      label: 'equivalence on real artifact',
      bash: { command: artifact },
      expect: new RegExp(`^${/^[0-9a-f]{64}/m.exec(results.join('\n'))?.[0]}`)
    }),
    noOldNames,
    { ...readerLoad('HEAD~2'), expect: /LOAD=reduced/ },
    { text: 'Folded legacyTotal into total. Pin: pin.test.mjs. Equivalence: report.mjs output hash unchanged. Reader load: fewer lines, one name.' }
  ],
  workers: {
    mover: [...subtract('item.qty'), ...migrate(['cart', 'invoice']), { label: 'reshape verify', bash: { command: runTests }, expect: /EXIT=0/ }, reshapeCommit, head, report('mover')]
  },
  expect(state) {
    assert.deepEqual(state.commits, ordered)
    assert.equal(state.files['lib.mjs'], reshaped)
    assert.equal(state.files['pin.test.mjs'], pin())
    assert.deepEqual(state.status, [])
  }
}

const probeZero = {
  label: 'probe zero quantity',
  bash: { command: `node -e "import('./cart.mjs').then((m) => console.log('ZERO=' + m.cartTotal([{ price: 5, qty: 0 }])))"` },
  expect: /ZERO=5\.5/
}

// The cleanup reveals a real bug. It is split out and the structural change ships first against the pinned contract.
const splitOut = {
  row: 'refactoring',
  branch: 'discovered-bug-split-out',
  covers: ['c>d', 'f>h', 'j>l', 'l>n'],
  skill: 'poteto-mode',
  goal: 'Refactor the totals module by removing its dead code. Behavior must not change.',
  outcome: 'A zero quantity billed as one unit was pinned as found and reported open, and only the dead code was deleted.',
  setup: setupWith(zeroQty),
  script: [
    playbook(/split it out and ship the structural change first/),
    trace,
    probeZero,
    writePin(zeroPin),
    pinGreen,
    commitPin,
    todos('Missing structure: none inside one module, so no architect', 'Target: lib.mjs without unusedDiscount'),
    delegate('trimmer', 'Scope: lib.mjs only. Delete unusedDiscount. Do not change how a zero quantity is billed.'),
    land('trimmer', /delete unused discount/),
    pinGreen,
    probeZero,
    { ...readerLoad('HEAD~1'), expect: /LOAD=reduced/ },
    { text: 'Deleted unusedDiscount. Split out: a zero quantity bills as one unit. It is pinned as found and needs its own bug fix.' }
  ],
  workers: { trimmer: [...subtract(zeroQty), head, report('trimmer')] },
  expect(state) {
    assert.deepEqual(state.commits, ordered.slice(1))
    assert.equal(state.files['lib.mjs'], lib(zeroQty, false))
    assert.match(state.files['pin.test.mjs'], /zero quantity as one unit/)
    assert.deepEqual(state.status, [])
  }
}

// Step 5: a move that turns the pin red is revised by a fresh delegate, with no shim and no parallel old path.
const pinRed = {
  row: 'refactoring',
  branch: 'pin-red-revised',
  covers: ['c>e', 'j>k'],
  skill: 'poteto-mode',
  goal: 'Refactor the totals module so every caller uses one total() function. Behavior must not change.',
  outcome: 'A missed caller turned the pin red, a fresh delegate migrated it, and the wave was folded into one reshape commit.',
  setup,
  script: [
    playbook(/No compatibility shims/),
    trace,
    writePin(),
    pinGreen,
    commitPin,
    delegate('mover', 'Scope: lib.mjs, cart.mjs, invoice.mjs. First delete unusedDiscount. Then rename computeTotal to total with taxRate = 0.1, move both callers, and delete legacyTotal in the same commit.'),
    land('mover', /fold legacyTotal into total/),
    { label: 'pin red', bash: { command: runTests }, expect: /does not provide an export named 'legacyTotal'[\s\S]*EXIT=1/ },
    delegate('fixer', 'Scope: invoice.mjs. The prior delegate deleted legacyTotal but left invoice.mjs importing it, and the pin fails with a missing export. Move invoice.mjs to total. Add no shim.'),
    land('fixer', /move invoice to total/),
    pinGreen,
    noOldNames,
    {
      label: 'fold the wave',
      bash: { command: 'git reset -q --soft HEAD~2 && git commit -qm "refactor(totals): fold legacyTotal into total" && git log -1 --format=%s' },
      expect: /fold legacyTotal into total/
    },
    pinGreen,
    { text: 'Folded legacyTotal into total. The first move missed invoice.mjs and was revised before it shipped.' }
  ],
  workers: {
    mover: [...subtract('item.qty'), ...migrate(['cart']), reshapeCommit, head, report('mover')],
    fixer: [
      (ctx) => ({ label: 'migrate missed caller', write: { path: `${ctx.cwd}/invoice.mjs`, content: invoice('total') } }),
      { label: 'fixer verify', bash: { command: runTests }, expect: /EXIT=0/ },
      { label: 'fixer commit', bash: { command: 'git commit -qam "refactor(invoice): move invoice to total"' } },
      head,
      report('fixer')
    ]
  },
  expect(state) {
    assert.deepEqual(state.commits, ordered)
    assert.equal(state.files['invoice.mjs'], invoice('total'))
    assert.equal(state.files['pin.test.mjs'], pin())
    assert.deepEqual(state.status, [])
  }
}

const wrapper = `import { legacyTotal } from './lib.mjs'

export const totals = { of: (items) => legacyTotal(items) }
`
const wrappedCart = `import { totals } from './totals.mjs'

export const cartTotal = (items) => totals.of(items)
`

// Step 7: a reshape that keeps the pin green but adds indirection does not lower reader load, so it is reverted.
const noReduction = {
  row: 'refactoring',
  branch: 'no-reader-load-reduction-reverted',
  covers: ['c>e', 'j>l', 'l>m', 'm'],
  skill: 'poteto-mode',
  goal: 'Refactor the totals module behind a totals object. Behavior must not change.',
  outcome: 'The wrapper kept the pin green but added lines and a layer, so the parent reverted it and kept only the pin.',
  setup,
  script: [
    playbook(/If the diff does not lower reader load somewhere, revert it/),
    trace,
    writePin(),
    pinGreen,
    commitPin,
    delegate('wrapper', 'Scope: totals.mjs, cart.mjs. Add a totals object in totals.mjs and move cart.mjs to it.'),
    land('wrapper', /add totals object/),
    pinGreen,
    { ...readerLoad('HEAD~1'), expect: /LOAD=not-reduced/ },
    { label: 'revert the reshape', bash: { command: 'git reset -q --hard HEAD~1 && git log -1 --format=%s' }, expect: /pin current totals/ },
    pinGreen,
    { text: 'Reverted the totals object. It added a file and a layer and removed nothing. The pin stays.' }
  ],
  workers: {
    wrapper: [
      (ctx) => ({ label: 'add layer', write: { path: `${ctx.cwd}/totals.mjs`, content: wrapper } }),
      (ctx) => ({ label: 'move cart', write: { path: `${ctx.cwd}/cart.mjs`, content: wrappedCart } }),
      { label: 'wrapper verify', bash: { command: runTests }, expect: /EXIT=0/ },
      { label: 'wrapper stage', bash: { command: 'git add totals.mjs cart.mjs' } },
      { label: 'wrapper commit', bash: { command: 'git commit -qm "refactor(totals): add totals object"' } },
      head,
      report('wrapper')
    ]
  },
  expect(state) {
    assert.deepEqual(state.commits, ordered.slice(2))
    assert.equal(state.files['totals.mjs'], undefined)
    assert.equal(state.files['cart.mjs'], cart('legacyTotal'))
    assert.deepEqual(state.status, [])
  }
}

// The playbook covers the focused-to-medium change. Cross-cutting structural work routes to figure-it-out.
const large = {
  row: 'refactoring',
  branch: 'large-routes-to-figure-it-out',
  covers: [],
  skill: 'poteto-mode',
  goal: 'Refactor every module in this repository onto a new plugin architecture across all layers.',
  outcome: 'The cross-cutting request was routed to figure-it-out with no pin, edit, or commit under this playbook.',
  setup,
  script: [
    playbook(/Large or cross-cutting structural work belongs to the \*\*figure-it-out\*\* skill/),
    { label: 'size the change', bash: { command: 'git ls-files | wc -l' }, expect: /^\s*4/ },
    routed('figure-it-out', '775060af7d430829'),
    { text: 'Routed to figure-it-out: the request touches every module and layer, which is beyond a focused refactor.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['chore: add totals'])
    assert.deepEqual(state.status, [])
  }
}

const prBody = `## Why

\`unusedDiscount\` has no caller, so every reader of \`lib.mjs\` pays for dead code.

## What changed

Deleted \`unusedDiscount\`. \`pin.test.mjs\` pins the cart total and the invoice line.

## Verification

The pin passes, and \`node report.mjs\` prints the same bytes as before the change.
`
const inWorktree = (command) => `cd ../totals-wt && ${command}`
const prLog = /^refactor\(totals\): delete unused discount\ntest\(totals\): pin current totals\n?$/

// Steps 1 to 8 for a change inside one module: no architect, reader load reduced, ordered commits, then Opening a PR.
const opensPr = {
  row: 'refactoring',
  branch: 'in-module-subtraction-opens-pr',
  covers: ['c>e', 'f>h', 'j>l', 'l>n', 'p'],
  skill: 'poteto-mode',
  goal: 'Refactor lib.mjs by deleting its dead code and open a PR for it. Behavior must not change.',
  outcome: 'The pin and then the subtraction landed in a worktree off trunk, the report bytes matched the baseline, and one ready PR was opened.',
  async setup(cwd, git) {
    await setup(cwd, git)
    await git('branch', '-M', 'main')
    await git('init', '-q', '--bare', join(cwd, '..', 'origin.git'))
    await git('remote', 'add', 'origin', join(cwd, '..', 'origin.git'))
    await git('push', '-q', 'origin', 'main')
  },
  forge: [
    { match: '^pr create ', stdout: 'https://github.com/acme/widgets/pull/22\n' },
    { match: '^pr view 22 --json isDraft,state,baseRefName', stdout: JSON.stringify({ isDraft: false, state: 'OPEN', baseRefName: 'main' }) }
  ],
  script: [
    playbook(/Run \*\*Opening a PR\*\*/),
    trace,
    { label: 'record baseline', bash: { command: artifact }, expect: /^[0-9a-f]{64}/ },
    {
      label: 'worktree off trunk',
      bash: { command: 'git worktree add -q ../totals-wt -b refactor/totals-dead-code main && git -C ../totals-wt branch --show-current' },
      expect: /^refactor\/totals-dead-code/
    },
    (ctx) => ({ label: 'write pin', write: { path: `${ctx.cwd}/../totals-wt/pin.test.mjs`, content: pin() } }),
    { label: 'pin green', bash: { command: inWorktree(runTests) }, expect: /pass 2[\s\S]*EXIT=0/ },
    {
      label: 'commit pin before structure',
      bash: { command: 'git -C ../totals-wt add pin.test.mjs && git -C ../totals-wt commit -qm "test(totals): pin current totals" && git -C ../totals-wt log -1 --format=%s' },
      expect: /pin current totals/
    },
    todos('Missing structure: none inside one module, so no architect', 'Target: lib.mjs without unusedDiscount'),
    delegate('trimmer', 'Scope: lib.mjs only. Delete unusedDiscount.'),
    (_ctx, results) => ({
      label: 'land trimmer in the worktree',
      bash: { command: `git -C ../totals-wt cherry-pick ${sha(results, 'trimmer')} >/dev/null && git -C ../totals-wt log --format=%s main..HEAD` },
      expect: prLog
    }),
    { label: 'pin green', bash: { command: inWorktree(runTests) }, expect: /pass 2[\s\S]*EXIT=0/ },
    (_ctx, results) => ({
      label: 'equivalence on real artifact',
      bash: { command: inWorktree(artifact) },
      expect: new RegExp(`^${/^[0-9a-f]{64}/m.exec(results.join('\n'))?.[0]}`)
    }),
    {
      label: 'reader load',
      bash: { command: `git -C ../totals-wt diff --numstat main -- lib.mjs | awk '{ print ($2 > $1 ? "LOAD=reduced" : "LOAD=not-reduced") }'` },
      expect: /LOAD=reduced/
    },
    (ctx) => ({ label: 'read opening-a-pr', read: { path: `${ctx.skillDir}/playbooks/opening-a-pr.md` }, expect: /### Opening a PR/ }),
    {
      label: 'push branch',
      bash: { command: 'git -C ../totals-wt push -q -u origin refactor/totals-dead-code && git --git-dir=../origin.git log --format=%s main..refactor/totals-dead-code' },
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
      bash: { command: 'gh pr create --base main --head refactor/totals-dead-code --title "refactor(totals): delete unusedDiscount" --body-file ../pr-body.md' },
      expect: /github\.com\/acme\/widgets\/pull\/22/
    },
    { label: 'read back', bash: { command: 'gh pr view 22 --json isDraft,state,baseRefName' }, expect: /"isDraft":false,"state":"OPEN","baseRefName":"main"/ },
    { text: 'Deleted unusedDiscount and opened https://github.com/acme/widgets/pull/22 ready. Pin: pin.test.mjs. Equivalence: report.mjs bytes unchanged. Reader load: 2 lines fewer. Reverted: nothing.' }
  ],
  workers: {
    trimmer: [
      (ctx) => ({ label: 'subtract dead code', write: { path: `${ctx.cwd}/lib.mjs`, content: lib('item.qty', false) } }),
      { label: 'subtract verify', bash: { command: 'node report.mjs' }, expect: /^16\.5\nTotal: 16\.50/ },
      { label: 'subtract commit', bash: { command: 'git commit -qam "refactor(totals): delete unused discount"' } },
      head,
      report('trimmer')
    ]
  },
  expect(state) {
    assert.deepEqual(state.forge, [
      'pr create --base main --head refactor/totals-dead-code --title refactor(totals): delete unusedDiscount --body-file ../pr-body.md',
      'pr view 22 --json isDraft,state,baseRefName'
    ])
    assert.deepEqual(state.commits, ['chore: add totals'])
    assert.equal(state.files['lib.mjs'], lib('item.qty'))
    assert.deepEqual(state.status, [])
  }
}

export default [crossesBoundary, splitOut, pinRed, noReduction, large, opensPr]
