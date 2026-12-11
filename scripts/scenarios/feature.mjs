import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const slug = `export const slugify = (title) => title.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
`
const cli = `import { slugify } from './slug.mjs'

console.log(slugify(process.argv[2]))
`
const test = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { slugify } from './slug.mjs'

it('slugifies a title', () => assert.equal(slugify('Hello Wide World'), 'hello-wide-world'))
`
const maxTest = `
it('cuts a slug at max characters', () => assert.equal(slugify('Hello Wide World', 10), 'hello-wide'))
`
const sliced = `export const slugify = (title, max = Infinity) =>
  title.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, max)
`
const cliWithMax = `import { slugify } from './slug.mjs'

const [title, flag, max] = process.argv.slice(2)
console.log(slugify(title, flag === '--max' ? Number(max) : undefined))
`

async function setup(cwd, git) {
  await writeFile(join(cwd, 'slug.mjs'), slug)
  await writeFile(join(cwd, 'cli.mjs'), cli)
  await writeFile(join(cwd, 'slug.test.mjs'), test)
  await git('init', '-q')
  await git('add', '.')
  await git('commit', '-qm', 'chore: add slug cli')
}

// The built feature, for the branches that start after implementation.
async function setupBuilt(cwd, git) {
  await setup(cwd, git)
  await writeFile(join(cwd, 'slug.mjs'), sliced)
  await writeFile(join(cwd, 'cli.mjs'), cliWithMax)
  await writeFile(join(cwd, 'slug.test.mjs'), test + maxTest)
  await git('commit', '-qam', 'feat(slug): cut slugs at --max')
}

const runTests = 'node --test 2>&1; echo EXIT=$?'
// Step 4 names the configured feature model, which is the `feature, refactoring` role line.
const role = 'feature, refactoring'
const surface = (max) => `echo "OUT=[$(node cli.mjs 'Hello Wide World' --max ${max})]"`
const playbook = (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/feature.md` }, expect: /### Feature/ })
const trace = { label: 'trace subsystem', bash: { command: 'grep -n slugify *.mjs' }, expect: /cli\.mjs:3:/ }
// A routed skill carries one host-guide line that differs by adaptor. The hash covers every other line.
const routed = (name, hash) => (ctx) => ({
  label: `read ${name} skill`,
  bash: { command: `grep -v -e '^In Pi, read' -e '^In Claude Code, read' -e '^$' "${ctx.skillDir}/../${name}/SKILL.md" | shasum -a 256` },
  expect: new RegExp(`^${hash}`)
})
const todos = (...items) => ({ plan: { items: items.map((content) => ({ content, status: 'pending' })) } })
const checkpoint = (decomposition) =>
  todos(
    'Blocking first steps: n/a: no gate precedes the change',
    'Independent workstreams: n/a: slug.mjs and cli.mjs are code-coupled',
    'Shared mutable state: n/a: one owner writes both files',
    `Smallest safe decomposition: ${decomposition}`
  )
// Pi answers a delegate in two responses and Claude Code in one, so a report is found by content, not position.
const sha = (results, name) => new RegExp(`${name} COMMIT=([0-9a-f]{40})`).exec(results.join('\n'))?.[1]
const head = { label: 'worker head', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ }
const report = (name) => (_ctx, results) => ({ text: `${name} COMMIT=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]}` })
const land = (name, subject) => (_ctx, results) => ({
  label: `land ${name}`,
  bash: { command: `git merge -q --ff-only ${sha(results, name)} && git log -1 --format=%s` },
  expect: subject
})

const sliceUnit = [
  (ctx) => ({ label: 'unit 1 shape', write: { path: `${ctx.cwd}/slug.mjs`, content: sliced } }),
  (ctx) => ({ label: 'unit 1 test', write: { path: `${ctx.cwd}/slug.test.mjs`, content: test + maxTest } }),
  { label: 'unit 1 verify', bash: { command: runTests }, expect: /EXIT=0/ },
  { label: 'unit 1 commit', bash: { command: 'git commit -qam "feat(slug): cut slugs at max"' } }
]
const cliUnit = [
  (ctx) => ({ label: 'unit 2 consumer', write: { path: `${ctx.cwd}/cli.mjs`, content: cliWithMax } }),
  { label: 'unit 2 verify', bash: { command: surface(10) }, expect: /OUT=\[hello-wide\]/ },
  { label: 'unit 2 commit', bash: { command: 'git commit -qam "feat(cli): pass --max to slugify"' } }
]
const ownerBrief = (name) =>
  `WORKER_${name} Goal: add a --max <n> option to the slug CLI. Scope: slug.mjs, slug.test.mjs, cli.mjs. Shape: slugify(title, max = Infinity) owns the cut and cli.mjs only parses the flag. Success: node --test passes and node cli.mjs 'Hello Wide World' --max 10 prints hello-wide. Commit each unit and report "${name} COMMIT=<sha>".`

// Steps 1 to 6 with one valid shape: one scoped owner, small verified units, ordered commits.
const singleOwner = {
  row: 'feature',
  branch: 'single-owner',
  covers: ['e>g', 'i>k'],
  skill: 'poteto-mode',
  goal: 'Add a --max <n> option to the slug CLI that cuts the slug at n characters.',
  outcome: 'One scoped owner committed the shape and then its consumer, and the parent verified --max on the CLI.',
  setup,
  script: [
    playbook,
    trace,
    routed('architect', '28b17c1a9246a155'),
    checkpoint('one owner, because the CLI consumes the new parameter'),
    { label: 'delegate owner', delegate: { access: 'worktree', kind: 'poteto-agent', role, brief: ownerBrief('owner') }, expect: /owner COMMIT=[0-9a-f]{40}/ },
    land('owner', /feat\(cli\): pass --max to slugify/),
    { label: 'verify units', bash: { command: runTests }, expect: /EXIT=0/ },
    { label: 'verify matching surface', bash: { command: surface(10) }, expect: /OUT=\[hello-wide\]/ },
    { text: 'Built --max. slugify owns the cut and the CLI parses the flag. Checkpoint: one owner, no fan-out.' }
  ],
  workers: { owner: [...sliceUnit, ...cliUnit, head, report('owner')] },
  expect(state) {
    assert.deepEqual(state.commits, ['feat(cli): pass --max to slugify', 'feat(slug): cut slugs at max', 'chore: add slug cli'])
    assert.equal(state.files['cli.mjs'], cliWithMax)
    assert.deepEqual(state.status, [])
  }
}

// Step 5: a unit proven on the wrong surface is not a pass. The parent flags it and a fresh owner revises.
const revise = {
  row: 'feature',
  branch: 'unverified-surface-revised',
  covers: ['e>g', 'i>j', 'i>k'],
  skill: 'poteto-mode',
  goal: 'Add a --max <n> option to the slug CLI so long slugs are cut at n characters.',
  outcome: 'The unit tests passed while the CLI ignored --max, so the parent flagged it and a fresh owner fixed the consumer.',
  setup,
  script: [
    playbook,
    trace,
    checkpoint('one owner, because the CLI consumes the new parameter'),
    { label: 'delegate owner', delegate: { access: 'worktree', kind: 'poteto-agent', role, brief: ownerBrief('owner') }, expect: /owner COMMIT=[0-9a-f]{40}/ },
    land('owner', /feat\(slug\): cut slugs at max/),
    { label: 'verify units', bash: { command: runTests }, expect: /EXIT=0/ },
    { label: 'matching surface fails', bash: { command: surface(10) }, expect: /OUT=\[hello-wide-world\]/ },
    {
      label: 'fresh owner revises',
      delegate: {
        access: 'worktree',
        kind: 'poteto-agent',
        role,
        brief: `${ownerBrief('reviser')} Prior owner report: unit tests pass. Parent check failed: node cli.mjs 'Hello Wide World' --max 10 printed hello-wide-world, so cli.mjs never passes the flag.`
      },
      expect: /reviser COMMIT=[0-9a-f]{40}/
    },
    land('reviser', /feat\(cli\): pass --max to slugify/),
    { label: 'verify matching surface', bash: { command: surface(10) }, expect: /OUT=\[hello-wide\]/ },
    { text: 'Built --max. The first unit passed only its unit tests, so it was flagged and revised on the CLI.' }
  ],
  workers: { owner: [...sliceUnit, head, report('owner')], reviser: [...cliUnit, head, report('reviser')] },
  expect(state) {
    assert.deepEqual(state.commits, ['feat(cli): pass --max to slugify', 'feat(slug): cut slugs at max', 'chore: add slug cli'])
    assert.equal(state.files['cli.mjs'], cliWithMax)
    assert.deepEqual(state.status, [])
  }
}

const looped = `export function slugify(title, max = Infinity) {
  let out = ''
  for (const word of title.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    const next = out ? out + '-' + word : word
    if (next.length > max) break
    out = next
  }
  return out
}
`
const candidate = (name, source, extra) => [
  (ctx) => ({ label: `${name} shape`, write: { path: `${ctx.cwd}/slug.mjs`, content: source } }),
  (ctx) => ({ label: `${name} consumer`, write: { path: `${ctx.cwd}/cli.mjs`, content: cliWithMax } }),
  (ctx) => ({ label: `${name} test`, write: { path: `${ctx.cwd}/slug.test.mjs`, content: test + maxTest + extra } }),
  { label: `${name} verify`, bash: { command: runTests }, expect: /EXIT=0/ },
  { label: `${name} commit`, bash: { command: `git commit -qam "feat(slug): cut slugs at --max (${name})"` } },
  head,
  report(name)
]
const boundaryTest = `
it('never ends a cut slug with a hyphen', () => assert.equal(slugify('Hello Wide World', 6), 'hello'))
`
const grafted = `export const slugify = (title, max = Infinity) =>
  title.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, max).replace(/-$/, '')
`
const arenaBrief = (name) =>
  `WORKER_${name} Task: add slugify(title, max) and a --max <n> CLI flag that cut a slug at n characters. Produce the change in your own worktree, commit it, and report "${name} COMMIT=<sha>" with a short rationale naming the alternative you rejected.`

// Step 4: the cut admits more than one valid shape, so the arena is mandatory.
const arena = {
  row: 'feature',
  branch: 'multiple-shapes-arena',
  covers: ['e>f', 'i>k'],
  skill: 'poteto-mode',
  goal: 'Add a --max <n> option to the slug CLI. The cut could slice characters or stop at a word boundary.',
  outcome: 'Two candidates ran in parallel worktrees, a cross-judge agreed on the base, and one graft from the loser landed verified.',
  setup,
  script: [
    playbook,
    trace,
    routed('arena', '8014856d2e7742ab'),
    todos('Frame', 'Fan out', 'Cross-judge', 'Pick', 'Graft', 'Verify'),
    {
      label: 'fan out candidates',
      fanout: { workers: ['slice', 'words'].map((name) => ({ access: 'worktree', role: 'arena runners', brief: arenaBrief(name) })) },
      expect: /slice COMMIT=[0-9a-f]{40}[\s\S]*words COMMIT=[0-9a-f]{40}|words COMMIT=[0-9a-f]{40}[\s\S]*slice COMMIT=[0-9a-f]{40}/
    },
    (_ctx, results) => ({
      label: 'cross-judge',
      delegate: {
        role: 'arena cross-judge pool',
        brief: `WORKER_judge Score each candidate by label on the rubric: smallest API, one owner for the cut, no trailing hyphen. Recommend a base. candidate slice is ${sha(results, 'slice')}. candidate words is ${sha(results, 'words')}.`
      },
      expect: /BASE=slice/
    }),
    (_ctx, results) => ({
      label: 'pick base',
      bash: { command: `git merge -q --ff-only ${sha(results, 'slice')} && git log -1 --format=%s` },
      expect: /\(slice\)/
    }),
    (ctx) => ({ label: 'graft loser test', write: { path: `${ctx.cwd}/slug.test.mjs`, content: test + maxTest + boundaryTest } }),
    (ctx) => ({ label: 'graft loser rule', write: { path: `${ctx.cwd}/slug.mjs`, content: grafted } }),
    { label: 'verify synthesis', bash: { command: runTests }, expect: /EXIT=0/ },
    { label: 'verify matching surface', bash: { command: surface(6) }, expect: /OUT=\[hello\]/ },
    { label: 'commit graft', bash: { command: 'git commit -qam "feat(slug): drop a trailing hyphen after the cut" && git log -1 --format=%s' }, expect: /trailing hyphen/ },
    { text: '| candidate | verdict |\n| slice | base, judge agreed |\n| words | graft: no trailing hyphen |' }
  ],
  workers: {
    slice: candidate('slice', sliced, ''),
    words: candidate('words', looped, boundaryTest),
    judge: [(ctx) => ({ text: /candidate slice is [0-9a-f]{40}\. candidate words is [0-9a-f]{40}/.test(ctx.brief) ? 'BASE=slice' : 'NO_CANDIDATES' })]
  },
  expect(state) {
    assert.deepEqual(state.commits, [
      'feat(slug): drop a trailing hyphen after the cut',
      'feat(slug): cut slugs at --max (slice)',
      'chore: add slug cli'
    ])
    assert.equal(state.files['slug.mjs'], grafted)
    assert.deepEqual(state.status, [])
  }
}

const adversaryBrief = (name) =>
  `WORKER_${name} Scope: the --max cut in slug.mjs and cli.mjs at HEAD. Intent: a cut slug holds at most n characters and never ends with a hyphen. Break this change. Prove each finding with a run against the real code. Report each finding with a title, the exact command, the output it printed, and the output the intent requires. No findings is a valid result.`

// Step 7: the design is contested, so adversaries try to break it before shipping. Interrogate reports and does not fix.
const contested = {
  row: 'feature',
  branch: 'contested-design-interrogate',
  covers: ['l>m'],
  skill: 'poteto-mode',
  goal: 'Ship the --max <n> slug option on this branch. A reviewer contests cutting by characters.',
  outcome: 'Two adversaries ran against the built change. The parent reran both commands, kept the proven finding, and dropped the other.',
  setup: setupBuilt,
  script: [
    playbook,
    routed('interrogate', 'e270084878df2b4b'),
    {
      label: 'fan out adversaries',
      fanout: { workers: ['hyphen', 'length'].map((name) => ({ access: 'worktree', role: 'interrogate reviewers', brief: adversaryBrief(name) })) },
      expect: /FINDING trailing hyphen[\s\S]*FINDING over length|FINDING over length[\s\S]*FINDING trailing hyphen/
    },
    { label: 'rerun hyphen finding', bash: { command: surface(6) }, expect: /OUT=\[hello-\]/ },
    { label: 'rerun length finding', bash: { command: surface(3) }, expect: /OUT=\[hel\]/ },
    { text: 'Intent: at most n characters, no trailing hyphen.\nFindings: --max 6 prints hello- (hyphen).\nDropped: length, 1, the rerun printed hel.' }
  ],
  workers: {
    hyphen: [
      { label: 'hyphen probe', bash: { command: surface(6) }, expect: /OUT=\[hello-\]/ },
      { text: `FINDING trailing hyphen. Command: ${surface(6)}. Printed OUT=[hello-]. Intent requires OUT=[hello].` }
    ],
    length: [
      { label: 'length probe', bash: { command: surface(3) }, expect: /OUT=\[hel\]/ },
      { text: `FINDING over length. Command: ${surface(3)}. Printed OUT=[hello]. Intent requires OUT=[hel].` }
    ]
  },
  expect(state) {
    assert.deepEqual(state.commits, ['feat(slug): cut slugs at --max', 'chore: add slug cli'])
    assert.equal(state.files['slug.mjs'], sliced)
    assert.deepEqual(state.status, [])
  }
}

const prBody = `## Why

The slug CLI cannot cap a slug's length.

## What changed

\`slugify(title, max)\` cuts the slug, and \`cli.mjs\` passes \`--max <n>\` to it.

## Verification

\`node --test\` passes, and \`node cli.mjs 'Hello Wide World' --max 10\` prints \`hello-wide\`.
`
const inWorktree = (command) => `cd ../slug-wt && ${command}`

// Steps 6 to 8 with an uncontested design: ordered commits in a worktree off trunk, no interrogate, then Opening a PR.
const opensPr = {
  row: 'feature',
  branch: 'uncontested-opens-pr',
  covers: ['e>g', 'i>k', 'l>n', 'o'],
  skill: 'poteto-mode',
  goal: 'Add a --max <n> option to the slug CLI and open a PR for it. Nobody contests cutting by characters.',
  outcome: 'One owner on the feature role built two ordered commits, the parent verified them in a worktree off trunk, skipped interrogate, and opened one ready PR.',
  async setup(cwd, git) {
    await setup(cwd, git)
    await git('branch', '-M', 'main')
    await git('init', '-q', '--bare', join(cwd, '..', 'origin.git'))
    await git('remote', 'add', 'origin', join(cwd, '..', 'origin.git'))
    await git('push', '-q', 'origin', 'main')
  },
  forge: [
    { match: '^pr create ', stdout: 'https://github.com/acme/widgets/pull/21\n' },
    { match: '^pr view 21 --json isDraft,state,baseRefName', stdout: JSON.stringify({ isDraft: false, state: 'OPEN', baseRefName: 'main' }) }
  ],
  script: [
    playbook,
    trace,
    routed('architect', '28b17c1a9246a155'),
    checkpoint('one owner, because the CLI consumes the new parameter'),
    {
      label: 'worktree off trunk',
      bash: { command: 'git worktree add -q ../slug-wt -b feat/slug-max main && git -C ../slug-wt branch --show-current' },
      expect: /^feat\/slug-max/
    },
    { label: 'delegate owner', delegate: { access: 'worktree', kind: 'poteto-agent', role, brief: ownerBrief('owner') }, expect: /owner COMMIT=[0-9a-f]{40}/ },
    (_ctx, results) => ({
      label: 'land owner in the worktree',
      bash: { command: `git -C ../slug-wt merge -q --ff-only ${sha(results, 'owner')} && git -C ../slug-wt log --format=%s main..HEAD` },
      expect: /^feat\(cli\): pass --max to slugify\nfeat\(slug\): cut slugs at max\n?$/
    }),
    { label: 'verify units', bash: { command: inWorktree(runTests) }, expect: /EXIT=0/ },
    { label: 'verify matching surface', bash: { command: inWorktree(surface(10)) }, expect: /OUT=\[hello-wide\]/ },
    (ctx) => ({ label: 'read opening-a-pr', read: { path: `${ctx.skillDir}/playbooks/opening-a-pr.md` }, expect: /### Opening a PR/ }),
    {
      label: 'push branch',
      bash: { command: 'git -C ../slug-wt push -q -u origin feat/slug-max && git --git-dir=../origin.git log --format=%s main..feat/slug-max' },
      expect: /^feat\(cli\): pass --max to slugify\nfeat\(slug\): cut slugs at max\n?$/
    },
    (ctx) => ({ label: 'write body', write: { path: `${ctx.cwd}/../pr-body.md`, content: prBody } }),
    {
      label: 'check body',
      bash: { command: 'grep "^## " ../pr-body.md | tr "\\n" " "; test "$(wc -l < ../pr-body.md)" -lt 40 && echo UNDER_40' },
      expect: /^## Why ## What changed ## Verification UNDER_40/
    },
    {
      label: 'open ready PR',
      bash: { command: 'gh pr create --base main --head feat/slug-max --title "feat(slug): cut slugs at --max" --body-file ../pr-body.md' },
      expect: /github\.com\/acme\/widgets\/pull\/21/
    },
    { label: 'read back', bash: { command: 'gh pr view 21 --json isDraft,state,baseRefName' }, expect: /"isDraft":false,"state":"OPEN","baseRefName":"main"/ },
    { text: 'Built --max and opened https://github.com/acme/widgets/pull/21 ready. slugify owns the cut. Checkpoint: one owner. Open: none.' }
  ],
  workers: { owner: [...sliceUnit, ...cliUnit, head, report('owner')] },
  expect(state) {
    assert.deepEqual(state.forge, [
      'pr create --base main --head feat/slug-max --title feat(slug): cut slugs at --max --body-file ../pr-body.md',
      'pr view 21 --json isDraft,state,baseRefName'
    ])
    assert.deepEqual(state.commits, ['chore: add slug cli'])
    assert.equal(state.files['cli.mjs'], cli)
    assert.deepEqual(state.status, [])
  }
}

export default [singleOwner, revise, arena, contested, opensPr]
