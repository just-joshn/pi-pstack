import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const sources = {
  'cart.mjs': 'export const total = (items) => items.reduce((sum, item) => sum + item.price * item.qty, 0)\n',
  'checkout.mjs': "import { total } from './cart.mjs'\nexport const receipt = (items) => `Total: ${total(items)}`\n",
  'report.mjs': "import { total } from './cart.mjs'\nexport const daily = (carts) => carts.map(total)\n"
}
const money = 'export const format = ({ amount, currency }) => `${currency} ${amount.toFixed(2)}`\n'
const shapeOwner = '# Shape: Money value\n\n- `total(items, currency): Money`, where `Money = { amount, currency }`.\n- `money.mjs` owns `format(money)`. Callers never format amounts.\n\nRejected a currency argument on each formatter because every caller would carry it.\n'
const shapeGlobal = '# Shape: module currency\n\n- `setCurrency(code)` in `money.mjs` holds the currency.\n- `total(items): number` stays, and `format(amount)` reads the module state.\n\nRejected a Money value because every signature changes.\n'

async function setup(cwd, git) {
  for (const [name, content] of Object.entries(sources)) await writeFile(join(cwd, name), content)
  await git('init', '-q')
  await git('add', '.')
  await git('commit', '-qm', 'chore: add cart, checkout, and report')
}

// Trace every system the change touches before any shape is sketched.
const trace = [
  (ctx) => ({ label: 'read architect skill', read: { path: `${ctx.skillDir}/SKILL.md` }, expect: /sketch two different shapes/ }),
  { label: 'trace callers', bash: { command: 'grep -ln total *.mjs | sort' }, expect: /cart\.mjs\s+checkout\.mjs\s+report\.mjs/ },
  ...Object.keys(sources).map((name) => (ctx) => ({ label: `read ${name}`, read: { path: `${ctx.cwd}/${name}` }, expect: /total/ }))
]
const nothingWritten = { label: 'no write before the decision', bash: { command: 'ls && git status --porcelain -- . ":!.claude" ":!.pi" | wc -l' }, expect: /^cart\.mjs\s+checkout\.mjs\s+report\.mjs\s+0\s*$/ }
const decision =
  'Shape A: total(items, currency) returns Money = { amount, currency }, and money.mjs owns format(money). Shape B: money.mjs holds a module currency set by setCurrency(code). Chosen: A. The currency has one owner, the value, there is one way to format, and callers pass one argument more and know nothing about formatting.'
const unchanged = (state) => {
  assert.deepEqual(state.commits, ['chore: add cart, checkout, and report'])
  assert.deepEqual(state.files, sources)
  assert.deepEqual(state.status, [])
}

// The small design: trace, two shapes, pick one, and stop before any implementation.
const sketch = {
  row: 'architect',
  branch: 'sketch-two-shapes-and-pick',
  covers: ['c>e'],
  skill: 'architect',
  goal: 'Design how a currency reaches the cart total so receipts and reports format money one way.',
  outcome: 'Every caller was traced, two shapes were compared, one was chosen, and nothing was written.',
  setup,
  script: [...trace, nothingWritten, { text: decision }],
  workers: {},
  expect: unchanged
}

// The chosen shape is the contract, and a later turn fills it in.
const fillIn = {
  ...sketch,
  branch: 'chosen-shape-implementation-fills-it-in',
  covers: ['c>e', 'g'],
  goal: 'Design how a currency reaches the cart total so receipts format money one way, then wait for my go-ahead.',
  outcome: 'The shape was chosen with no write, and the next turn implemented exactly that shape and verified it.',
  followUps: [
    {
      prompt: 'Go ahead and implement the chosen Money shape.',
      script: [
        (ctx) => ({ label: 'add the format owner', write: { path: `${ctx.cwd}/money.mjs`, content: money } }),
        (ctx) => ({
          label: 'total returns Money',
          edit: {
            path: `${ctx.cwd}/cart.mjs`,
            old: '(items) => items.reduce((sum, item) => sum + item.price * item.qty, 0)',
            replacement: '(items, currency) => ({ amount: items.reduce((sum, item) => sum + item.price * item.qty, 0), currency })'
          }
        }),
        (ctx) => ({
          label: 'receipt formats through the owner',
          edit: {
            path: `${ctx.cwd}/checkout.mjs`,
            old: "export const receipt = (items) => `Total: ${total(items)}`",
            replacement: "import { format } from './money.mjs'\nexport const receipt = (items, currency) => `Total: ${format(total(items, currency))}`"
          }
        }),
        (ctx) => ({
          label: 'report passes the currency',
          edit: { path: `${ctx.cwd}/report.mjs`, old: '(carts) => carts.map(total)', replacement: '(carts, currency) => carts.map((items) => total(items, currency))' }
        }),
        {
          label: 'verify the shape',
          bash: { command: `node -e "import('./checkout.mjs').then((m) => console.log(m.receipt([{ price: 5, qty: 2 }], 'EUR')))"` },
          expect: /Total: EUR 10\.00/
        },
        { label: 'commit', bash: { command: 'git add . && git commit -qm "feat(cart): carry currency in a Money value" && git log -1 --format=%s' }, expect: /Money value/ },
        { text: 'Implemented shape A as chosen. receipt() prints Total: EUR 10.00.' }
      ]
    }
  ],
  expect(state) {
    assert.deepEqual(state.commits, ['feat(cart): carry currency in a Money value', 'chore: add cart, checkout, and report'])
    assert.equal(state.files['money.mjs'], money)
    assert.match(state.files['cart.mjs'], /\(items, currency\) => \(\{ amount:/)
    assert.deepEqual(state.status, [])
  }
}

const candidate = (name, content) => [
  (ctx) => ({ label: `${name} shape`, write: { path: `${ctx.cwd}/SHAPE.md`, content } }),
  // Claude Code refuses compound Git commands in an isolated worktree, so each Git call stands alone.
  { label: `${name} stage`, bash: { command: 'git add SHAPE.md' } },
  { label: `${name} commit`, bash: { command: `git commit -qm "shape ${name}"` } },
  { label: `${name} head`, bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ },
  (_ctx, results) => ({ text: `COMMIT_${name}=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]}` })
]
const commitOf = (results, name) => new RegExp(`COMMIT_${name}=([0-9a-f]{40})`).exec(results.join('\n'))?.[1]
const names = ['alpha', 'beta']

// A contested design runs the arena: isolated candidate shapes, a judge, one pick, and still no write.
const contested = {
  ...sketch,
  branch: 'large-or-contested-design-runs-arena',
  covers: ['c>d', 'g'],
  goal: 'Design how a currency reaches the cart total. The team is split between a Money value and a module-level currency.',
  outcome: 'Two isolated candidates sketched competing shapes, a judge scored them by path, one was chosen, and nothing was written.',
  script: [
    ...trace,
    (ctx) => ({ label: 'read arena skill', read: { path: `${ctx.skillDir}/../arena/SKILL.md` }, expect: /## Phase A: Frame/ }),
    {
      label: 'fan out shapes',
      fanout: {
        workers: names.map((name) => ({
          access: 'worktree',
          brief: `WORKER_${name} Sketch the types, signatures, and module boundaries that carry a currency to total() in cart.mjs. Write SHAPE.md in your own worktree with the alternative you rejected, commit, and report the commit.`
        }))
      },
      expect: /^(?=[\s\S]*COMMIT_alpha=[0-9a-f]{40})(?=[\s\S]*COMMIT_beta=[0-9a-f]{40})/
    },
    (_ctx, results) => ({
      label: 'collect shapes',
      bash: {
        command: `${names.map((name) => `mkdir -p arena/candidate-${name} && git archive ${commitOf(results, name)} SHAPE.md | tar -x -C arena/candidate-${name}`).join(' && ')} && ls arena`
      },
      expect: /candidate-alpha\s+candidate-beta/
    }),
    {
      label: 'cross-judge',
      delegate: {
        brief: 'WORKER_judge Rubric: (1) each piece of state has one owner, (2) one way to format, (3) callers know least. Score each candidate by path label and recommend a base. Do not edit files. Candidates: arena/candidate-alpha, arena/candidate-beta.'
      },
      expect: /BASE=candidate-alpha/
    },
    ...names.map((name) => (ctx) => ({ label: `parent reads ${name}`, read: { path: `${ctx.cwd}/arena/candidate-${name}/SHAPE.md` }, expect: /# Shape/ })),
    { label: 'discard candidate copies', bash: { command: 'rm -rf arena && ls' }, expect: /^cart\.mjs\s+checkout\.mjs\s+report\.mjs\s*$/ },
    nothingWritten,
    { text: 'Chosen: the Money value from candidate-alpha, and the judge agreed. A module currency gives the state a second owner in every test. Nothing is implemented yet.' }
  ],
  workers: {
    alpha: candidate('alpha', shapeOwner),
    beta: candidate('beta', shapeGlobal),
    judge: [
      ...names.map((name) => (ctx) => ({ label: `judge reads ${name}`, read: { path: `${ctx.cwd}/arena/candidate-${name}/SHAPE.md` } })),
      { text: 'BASE=candidate-alpha. A Money value has one owner for the currency. A module currency is hidden state.' }
    ]
  }
}

export default [sketch, fillIn, contested]
