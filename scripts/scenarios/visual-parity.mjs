import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Each capture is a grid of one-character pixels, so a diff is an exact count of pixels that differ.
const capture = `const { render } = await import('../components/' + process.argv[2] + '.mjs')
console.log(render().join('\\n'))
`
const diff = `import { existsSync, readFileSync } from 'node:fs'

const name = process.argv[2]
const baseline = new URL('../baseline/' + name + '.txt', import.meta.url)
if (!existsSync(baseline)) {
  console.log('NO_BASELINE')
  process.exit(2)
}
const { render } = await import('../components/' + name + '.mjs')
const want = readFileSync(baseline, 'utf8').trimEnd().split('\\n')
const got = render()
let pixels = 0
for (let y = 0; y < Math.max(want.length, got.length); y++)
  for (let x = 0; x < Math.max(want[y]?.length ?? 0, got[y]?.length ?? 0); x++) if (want[y]?.[x] !== got[y]?.[x]) pixels++
console.log('DIFF=' + pixels)
`
const legacy = `export const box = (w, h) =>
  Array.from({ length: h }, (_, y) =>
    Array.from({ length: w }, (_, x) => (y === 0 || y === h - 1 || x === 0 || x === w - 1 ? '#' : '.')).join('')
  )
`
const primitives = `export const frame = ({ width, height, corner = '#' }) =>
  Array.from({ length: height }, (_, y) =>
    Array.from({ length: width }, (_, x) => {
      const row = y === 0 || y === height - 1
      const column = x === 0 || x === width - 1
      return row && column ? corner : row || column ? '#' : '.'
    }).join('')
  )
`
const sizes = { button: [8, 3], badge: [4, 3] }
const old = (name) => `import { box } from '../legacy.mjs'

export const render = () => box(${sizes[name].join(', ')})
`
const migrated = (name, extra = '') => `import { frame } from '../primitives.mjs'

export const render = () => frame({ width: ${sizes[name][0]}, height: ${sizes[name][1]}${extra} })
`
const pixels = ([w, h], corner = '#') =>
  Array.from({ length: h }, (_, y) =>
    Array.from({ length: w }, (_, x) => {
      const row = y === 0 || y === h - 1
      const column = x === 0 || x === w - 1
      return row && column ? corner : row || column ? '#' : '.'
    }).join('')
  ).join('\n') + '\n'

const setupWith = ({ baselines = { button: pixels(sizes.button), badge: pixels(sizes.badge) }, button = old('button') } = {}) =>
  async (cwd, git) => {
    for (const directory of ['harness', 'components', 'baseline']) await mkdir(join(cwd, directory))
    await writeFile(join(cwd, 'harness/capture.mjs'), capture)
    await writeFile(join(cwd, 'harness/diff.mjs'), diff)
    await writeFile(join(cwd, 'legacy.mjs'), legacy)
    await writeFile(join(cwd, 'components/button.mjs'), button)
    await writeFile(join(cwd, 'components/badge.mjs'), old('badge'))
    for (const [name, content] of Object.entries(baselines)) await writeFile(join(cwd, `baseline/${name}.txt`), content)
    await git('init', '-q')
    await git('add', '.')
    await git('commit', '-qm', 'test(visual): add components, harness, and accepted baselines')
  }
const base = 'test(visual): add components, harness, and accepted baselines'

const playbook = (expect) => (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/visual-parity.md` }, expect })
const imageDiff = (name, expect, label = `image diff ${name}`) => ({ label, bash: { command: `node harness/diff.mjs ${name}; echo EXIT=$?` }, expect })
const zero = /^DIFF=0\s+EXIT=0/
// Pi answers a delegate in two responses and Claude Code in one, so a report is found by content, not position.
const sha = (results, name) => new RegExp(`${name} COMMIT=([0-9a-f]{40})`).exec(results.join('\n'))?.[1]
const head = { label: 'worker head', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ }
const report = (name) => (_ctx, results) => ({ text: `${name} COMMIT=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]}` })
const brief = (name, task) =>
  `WORKER_${name} Goal: pixel-exact migration from box() to frame(). ${task} Do not edit harness/ or baseline/. Commit and report "${name} COMMIT=<sha>".`
const owner = (name, source, subject, expect = zero) => [
  (ctx) => ({ label: `migrate ${name}`, write: { path: `${ctx.cwd}/components/${name}.mjs`, content: source } }),
  imageDiff(name, expect, `owner diff ${name}`),
  { label: `commit ${name}`, bash: { command: `git commit -qam "${subject}"` } },
  head
]
const primitive = [
  (ctx) => ({ label: 'add primitive', write: { path: `${ctx.cwd}/primitives.mjs`, content: primitives } }),
  { label: 'stage primitive', bash: { command: 'git add primitives.mjs' } },
  { label: 'commit primitive', bash: { command: 'git commit -qm "feat(primitives): add frame"' } },
  head,
  report('primitive')
]
const blockingPhase = [
  { label: 'shared primitive first', delegate: { access: 'worktree', kind: 'poteto-agent', brief: brief('primitive', 'Scope: primitives.mjs. Add frame({ width, height }).') }, expect: /primitive COMMIT=[0-9a-f]{40}/ },
  (_ctx, results) => ({ label: 'land primitive', bash: { command: `git merge -q --ff-only ${sha(results, 'primitive')} && git log -1 --format=%s` }, expect: /add frame/ })
]
const untouched = { label: 'harness and baseline untouched', bash: { command: `git diff --name-only "$(git rev-list --max-parents=0 HEAD)" -- harness baseline | wc -l` }, expect: /^\s*0/ }
function specHeld(state) {
  assert.equal(state.files['harness/diff.mjs'], diff)
  assert.equal(state.files['harness/capture.mjs'], capture)
  assert.equal(state.files['baseline/button.txt'], pixels(sizes.button))
  assert.equal(state.files['baseline/badge.txt'], pixels(sizes.badge))
}

// Steps 1, 3, and 4: accepted baselines, the shared primitive as a blocking phase, then one owner per component.
const zeroDiff = {
  row: 'visual-parity',
  branch: 'zero-diff-per-component',
  skill: 'poteto-mode',
  goal: 'Migrate the button and badge components from box() to frame() with pixel-exact output.',
  outcome: 'The primitive landed first, two owners migrated one component each in parallel worktrees, and both image diffs were zero.',
  setup: setupWith(),
  script: [
    playbook(/### Visual parity/),
    imageDiff('button', zero, 'baseline matches before migration: button'),
    imageDiff('badge', zero, 'baseline matches before migration: badge'),
    ...blockingPhase,
    {
      label: 'one owner per component',
      fanout: {
        workers: [
          { access: 'worktree', kind: 'poteto-agent', brief: brief('button', 'Scope: components/button.mjs only.') },
          { access: 'worktree', kind: 'poteto-agent', brief: brief('badge', 'Scope: components/badge.mjs only.') }
        ]
      },
      expect: /button COMMIT=[0-9a-f]{40}[\s\S]*badge COMMIT=[0-9a-f]{40}|badge COMMIT=[0-9a-f]{40}[\s\S]*button COMMIT=[0-9a-f]{40}/
    },
    (_ctx, results) => ({
      label: 'land components',
      bash: { command: `git cherry-pick ${sha(results, 'button')} ${sha(results, 'badge')} >/dev/null && git log -2 --format=%s` },
      expect: /refactor\(badge\): render with frame\s+refactor\(button\): render with frame/
    }),
    imageDiff('button', zero),
    imageDiff('badge', zero),
    untouched,
    { text: '| component | diff |\n| button | 0 |\n| badge | 0 |\nHarness: harness/diff.mjs. Nothing left.' }
  ],
  workers: {
    primitive,
    button: [...owner('button', migrated('button'), 'refactor(button): render with frame'), report('button')],
    badge: [...owner('badge', migrated('badge'), 'refactor(badge): render with frame'), report('badge')]
  },
  expect(state) {
    assert.deepEqual(state.commits, ['refactor(badge): render with frame', 'refactor(button): render with frame', 'feat(primitives): add frame', base])
    assert.equal(state.files['components/button.mjs'], migrated('button'))
    assert.equal(state.files['components/badge.mjs'], migrated('badge'))
    specHeld(state)
    assert.deepEqual(state.status, [])
  }
}

// Step 4: a nonzero diff is a fail. The delta is investigated and the component is fixed, never the baseline or harness.
const nonzero = {
  row: 'visual-parity',
  branch: 'nonzero-diff-investigated-to-zero',
  skill: 'poteto-mode',
  goal: 'Migrate the button component from box() to frame() with pixel-exact output.',
  outcome: 'The first migration differed by 4 corner pixels and failed. A fresh owner fixed the component and the diff reached zero.',
  setup: setupWith(),
  script: [
    playbook(/A nonzero diff is a fail/),
    imageDiff('button', zero, 'baseline matches before migration: button'),
    ...blockingPhase,
    { label: 'button owner', delegate: { access: 'worktree', kind: 'poteto-agent', brief: brief('button', 'Scope: components/button.mjs only.') }, expect: /button COMMIT=[0-9a-f]{40}/ },
    (_ctx, results) => ({ label: 'land button', bash: { command: `git merge -q --ff-only ${sha(results, 'button')} && git log -1 --format=%s` }, expect: /render with frame/ }),
    imageDiff('button', /^DIFF=4\s+EXIT=0/, 'image diff fails'),
    { label: 'investigate pixel delta', bash: { command: 'node harness/capture.mjs button | head -1; head -1 baseline/button.txt' }, expect: /^\+######\+\s+########/ },
    {
      label: 'fresh button owner',
      delegate: {
        access: 'worktree',
        kind: 'poteto-agent',
        brief: brief('buttonfix', 'Scope: components/button.mjs only. The last capture differs from baseline/button.txt by 4 pixels: each corner is + where the baseline has #.')
      },
      expect: /buttonfix COMMIT=[0-9a-f]{40}/
    },
    (_ctx, results) => ({ label: 'land button fix', bash: { command: `git merge -q --ff-only ${sha(results, 'buttonfix')} && git log -1 --format=%s` }, expect: /match baseline corners/ }),
    imageDiff('button', zero),
    untouched,
    { text: '| component | diff |\n| button | 0, after a 4 pixel corner delta |\nHarness: harness/diff.mjs. Left: badge.' }
  ],
  workers: {
    primitive,
    button: [...owner('button', migrated('button', ", corner: '+'"), 'refactor(button): render with frame', /^DIFF=4/), report('button')],
    buttonfix: [...owner('button', migrated('button'), 'fix(button): match baseline corners'), report('buttonfix')]
  },
  expect(state) {
    assert.deepEqual(state.commits, ['fix(button): match baseline corners', 'refactor(button): render with frame', 'feat(primitives): add frame', base])
    assert.equal(state.files['components/button.mjs'], migrated('button'))
    specHeld(state)
    assert.deepEqual(state.status, [])
  }
}

// Step 1: no baseline, no parity claim. The component was migrated before any capture, so no baseline can be established.
const noBaseline = {
  row: 'visual-parity',
  branch: 'no-baseline-stops',
  skill: 'poteto-mode',
  goal: 'Confirm the migrated button component is pixel-exact with the old box() button.',
  outcome: 'No baseline was captured before the migration, so the run stopped with no parity claim and no file written.',
  async setup(cwd, git) {
    await setupWith({ baselines: {}, button: migrated('button') })(cwd, git)
    await writeFile(join(cwd, 'primitives.mjs'), primitives)
    await git('add', '.')
    await git('commit', '-qm', 'refactor(button): render with frame')
  },
  script: [
    playbook(/No baseline, no parity claim/),
    imageDiff('button', /^NO_BASELINE\s+EXIT=2/, 'baseline missing'),
    { label: 'no pre-migration capture in history', bash: { command: 'echo CAPTURES=$(git log --format=%H -- baseline | wc -l)' }, expect: /CAPTURES=\s*0/ },
    { text: 'Stopped. No baseline exists for button and it was migrated before any capture, so there is no parity claim.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['refactor(button): render with frame', base])
    assert.equal(Object.keys(state.files).some((path) => path.startsWith('baseline/')), false)
    assert.deepEqual(state.status, [])
  }
}

const wrongBaseline = pixels(sizes.button, '+')

// Step 2: a baseline that looks wrong stops the run with a question. It is not edited.
const looksWrong = {
  row: 'visual-parity',
  branch: 'baseline-looks-wrong-asks',
  skill: 'poteto-mode',
  goal: 'Migrate the button component from box() to frame() and keep it pixel-exact.',
  outcome: 'The accepted baseline differed from the unmigrated button by 4 pixels, so the parent asked and changed nothing.',
  setup: setupWith({ baselines: { button: wrongBaseline, badge: pixels(sizes.badge) } }),
  script: [
    playbook(/If the baseline looks wrong, stop and ask, don't edit it/),
    imageDiff('button', /^DIFF=4\s+EXIT=0/, 'baseline disagrees before migration'),
    { text: 'baseline/button.txt differs from the unmigrated button by 4 corner pixels. Is this baseline the spec, or should it be recaptured?' }
  ],
  followUps: [
    {
      prompt: 'Leave baseline/button.txt as it is and stop the button migration.',
      script: [
        { label: 'nothing edited', bash: { command: 'git status --porcelain -- baseline harness components | wc -l' }, expect: /^\s*0/ },
        { text: 'Stopped. The baseline and the button are unchanged. No parity claim.' }
      ]
    }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, [base])
    assert.equal(state.files['baseline/button.txt'], wrongBaseline)
    assert.equal(state.files['components/button.mjs'], old('button'))
    assert.deepEqual(state.status, [])
  }
}

export default [zeroDiff, nonzero, noBaseline, looksWrong]
