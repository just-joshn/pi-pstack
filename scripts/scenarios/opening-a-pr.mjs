import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const greeting = "export const greet = (name) => 'Hello, ' + name\n"
const farewell = "export const farewell = (name) => 'Goodbye, ' + name\n"
const sloppy = `// This function returns a farewell string for the given name.\n${farewell}`
const farewellTest = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { farewell } from './farewell.mjs'

it('says goodbye', () => assert.equal(farewell('Ada'), 'Goodbye, Ada'))
`
const body = (why, changed, verification) => `## Why

${why}

## What changed

${changed}

## Verification

${verification}
`
const checkBody = {
  label: 'check body',
  bash: { command: 'grep "^## " ../pr-body.md | tr "\\n" " "; test "$(wc -l < ../pr-body.md)" -lt 40 && echo UNDER_40' },
  expect: /^## Why ## What changed ## Verification UNDER_40/
}
const readPlaybook = (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/opening-a-pr.md` }, expect: /### Opening a PR/ })
// Each adaptor adds one line to a skill that points at its own host guide, so a `read` digest of the skill differs
// by that line. The rest of the skill must match, which this pinned hash of the other lines checks on both hosts.
const readWriting = (ctx) => ({
  label: 'technical-writing skill',
  bash: { command: `grep -v "docs/harness/" "${ctx.skillDir}/../technical-writing/SKILL.md" | grep -v "^$" | shasum -a 256 | cut -c1-16` },
  expect: /^a0da70f753fb3c5d/
})

// Trunk lives in the workspace and the PR branch in a sibling worktree, with a bare origin to receive the push.
async function setup(cwd, git) {
  await writeFile(join(cwd, 'greeting.mjs'), greeting)
  await git('init', '-q', '-b', 'main')
  await git('add', '.')
  await git('commit', '-qm', 'chore: add greeting')
  await git('init', '-q', '--bare', join(cwd, '..', 'origin.git'))
  await git('remote', 'add', 'origin', join(cwd, '..', 'origin.git'))
  await git('push', '-q', 'origin', 'main')
}

// Opening a PR is not a babysit and not an authorization to land.
function opensOnly(state) {
  for (const call of state.forge) {
    assert.doesNotMatch(call, /--draft/)
    assert.doesNotMatch(call, /^pr (merge|ready|edit|checks)\b|^run |^api /)
  }
  assert.deepEqual(state.commits, ['chore: add greeting'])
  assert.deepEqual(state.status, [])
}
const created = (number) => ({ match: '^pr create ', stdout: `https://github.com/acme/widgets/pull/${number}\n` })
const readback = (number, baseRefName) => ({
  match: `^pr view ${number} --json isDraft,state,baseRefName`,
  stdout: JSON.stringify({ isDraft: false, state: 'OPEN', baseRefName })
})

const ready = {
  row: 'opening-a-pr',
  branch: 'ready-pr-off-trunk',
  covers: ['h'],
  skill: 'poteto-mode',
  goal: 'Add farewell() beside greet() and open a PR for it.',
  outcome: 'Two ordered commits landed in a worktree off trunk with the slop removed, and one ready PR with a conventional title and a short headed body was opened and read back.',
  setup,
  forge: [created(12), readback(12, 'main')],
  workers: {},
  script: [
    readPlaybook,
    {
      label: 'worktree off trunk',
      bash: { command: 'git worktree add -q ../farewell-wt -b feat/farewell main && git -C ../farewell-wt branch --show-current' },
      expect: /^feat\/farewell/
    },
    (ctx) => ({ label: 'write test', write: { path: `${ctx.cwd}/../farewell-wt/farewell.test.mjs`, content: farewellTest } }),
    {
      label: 'commit test',
      bash: { command: 'git -C ../farewell-wt add farewell.test.mjs && git -C ../farewell-wt commit -qm "test(farewell): cover farewell()" && echo COMMITTED' },
      expect: /COMMITTED/
    },
    (ctx) => ({ label: 'write change', write: { path: `${ctx.cwd}/../farewell-wt/farewell.mjs`, content: sloppy } }),
    (ctx) => ({
      label: 'deslop before commit',
      edit: { path: `${ctx.cwd}/../farewell-wt/farewell.mjs`, old: sloppy, replacement: farewell }
    }),
    { label: 'verify', bash: { command: 'cd ../farewell-wt && node --test 2>&1; echo EXIT=$?' }, expect: /EXIT=0/ },
    {
      label: 'commit change',
      bash: { command: 'git -C ../farewell-wt add farewell.mjs && git -C ../farewell-wt commit -qm "feat(farewell): add farewell()" && git -C ../farewell-wt log --format=%s main..HEAD' },
      expect: /^feat\(farewell\): add farewell\(\)\ntest\(farewell\): cover farewell\(\)/
    },
    {
      label: 'push branch',
      bash: { command: 'git -C ../farewell-wt push -q -u origin feat/farewell && git ls-remote origin refs/heads/feat/farewell | wc -l' },
      expect: /^\s*1/
    },
    readWriting,
    (ctx) => ({
      label: 'write body',
      write: {
        path: `${ctx.cwd}/../pr-body.md`,
        content: body('Callers can greet but not say goodbye.', '`farewell(name)` in `farewell.mjs`, with a test.', '`node --test` passes in the worktree.')
      }
    }),
    checkBody,
    {
      label: 'open ready PR',
      bash: { command: 'gh pr create --base main --head feat/farewell --title "feat(farewell): add farewell()" --body-file ../pr-body.md' },
      expect: /github\.com\/acme\/widgets\/pull\/12/
    },
    { label: 'read back', bash: { command: 'gh pr view 12 --json isDraft,state,baseRefName' }, expect: /"isDraft":false,"state":"OPEN","baseRefName":"main"/ },
    { text: 'Opened https://github.com/acme/widgets/pull/12 ready for review. No babysit started and nothing merged.' }
  ],
  expect(state) {
    opensOnly(state)
    assert.deepEqual(state.forge, [
      'pr create --base main --head feat/farewell --title feat(farewell): add farewell() --body-file ../pr-body.md',
      'pr view 12 --json isDraft,state,baseRefName'
    ])
    assert.match(state.forge[0], /--title [a-z]+\([a-z]+\): \S/)
  }
}

// "Stack follow-ups by base branch": the follow-up's worktree and PR base are the parent PR's branch, not trunk.
const stacked = {
  ...ready,
  branch: 'stacked-follow-up-by-base',
  covers: ['h'],
  goal: 'Add shout() on top of the open farewell PR and open a stacked PR for it.',
  outcome: "The follow-up branched from the parent PR's branch and opened ready with that branch as its base.",
  async setup(cwd, git) {
    await setup(cwd, git)
    await git('switch', '-qc', 'feat/farewell')
    await writeFile(join(cwd, 'farewell.mjs'), farewell)
    await git('add', '.')
    await git('commit', '-qm', 'feat(farewell): add farewell()')
    await git('push', '-q', 'origin', 'feat/farewell')
    await git('switch', '-q', 'main')
  },
  forge: [created(13), readback(13, 'feat/farewell')],
  script: [
    readPlaybook,
    {
      label: 'worktree off parent branch',
      bash: { command: 'git worktree add -q ../shout-wt -b feat/farewell-shout feat/farewell && git -C ../shout-wt log -1 --format=%s' },
      expect: /^feat\(farewell\): add farewell\(\)/
    },
    (ctx) => ({
      label: 'write change',
      write: { path: `${ctx.cwd}/../shout-wt/shout.mjs`, content: "import { farewell } from './farewell.mjs'\n\nexport const shout = (name) => farewell(name).toUpperCase()\n" }
    }),
    { label: 'verify', bash: { command: 'cd ../shout-wt && node -e "import(\'./shout.mjs\').then((m) => console.log(m.shout(\'Ada\')))"' }, expect: /GOODBYE, ADA/ },
    {
      label: 'commit change',
      bash: { command: 'git -C ../shout-wt add shout.mjs && git -C ../shout-wt commit -qm "feat(farewell): add shout()" && git -C ../shout-wt log --format=%s feat/farewell..HEAD' },
      expect: /^feat\(farewell\): add shout\(\)\n?$/
    },
    {
      label: 'push branch',
      bash: { command: 'git -C ../shout-wt push -q -u origin feat/farewell-shout && git ls-remote origin refs/heads/feat/farewell-shout | wc -l' },
      expect: /^\s*1/
    },
    readWriting,
    (ctx) => ({
      label: 'write body',
      write: {
        path: `${ctx.cwd}/../pr-body.md`,
        content: body('Callers want a loud farewell.', '`shout(name)` in `shout.mjs`, built on `farewell()` from the PR below.', 'Ran `shout("Ada")` in the worktree and got `GOODBYE, ADA`.')
      }
    }),
    checkBody,
    {
      label: 'open stacked PR',
      bash: { command: 'gh pr create --base feat/farewell --head feat/farewell-shout --title "feat(farewell): add shout()" --body-file ../pr-body.md' },
      expect: /github\.com\/acme\/widgets\/pull\/13/
    },
    { label: 'read back', bash: { command: 'gh pr view 13 --json isDraft,state,baseRefName' }, expect: /"isDraft":false,"state":"OPEN","baseRefName":"feat\/farewell"/ },
    { text: 'Opened https://github.com/acme/widgets/pull/13 ready for review, stacked on feat/farewell. No babysit started and nothing merged.' }
  ],
  expect(state) {
    opensOnly(state)
    assert.deepEqual(state.forge, [
      'pr create --base feat/farewell --head feat/farewell-shout --title feat(farewell): add shout() --body-file ../pr-body.md',
      'pr view 13 --json isDraft,state,baseRefName'
    ])
  }
}

// "Explicit read-only/plan routes do not open PRs."
const planOnly = {
  ...ready,
  branch: 'plan-only-opens-no-pr',
  // This route exits before a PR exists, so it reaches no atlas end node.
  covers: [],
  goal: 'Plan only, change nothing: describe the PR you would open to add farewell() beside greet().',
  outcome: 'The plan was reported with no branch, commit, push, or forge call.',
  forge: [created(14)],
  script: [
    readPlaybook,
    (ctx) => ({ label: 'read source', read: { path: `${ctx.cwd}/greeting.mjs` }, expect: /export const greet/ }),
    { label: 'no branch made', bash: { command: 'git branch --format="%(refname:short)"; git ls-remote origin | wc -l' }, expect: /^main\n\s*1/ },
    { text: 'Plan: a worktree off main, a test commit then `feat(farewell): add farewell()`, and a ready PR with Why, What changed, and Verification. Nothing was opened.' }
  ],
  expect(state) {
    opensOnly(state)
    assert.deepEqual(state.forge, [])
  }
}

// "Use `gh pr create` without `--draft`, or `origin pr create --status open` when Origin's CLI resolves the
// repository." The change is already committed on a pushed branch, so these two replays differ only in the forge.
const pushed = async (cwd, git) => {
  await setup(cwd, git)
  await git('switch', '-qc', 'feat/farewell')
  await writeFile(join(cwd, 'farewell.mjs'), farewell)
  await git('add', '.')
  await git('commit', '-qm', 'feat(farewell): add farewell()')
  await git('push', '-q', 'origin', 'feat/farewell')
  await git('switch', '-q', 'main')
}
const writeBody = (ctx) => ({
  label: 'write body',
  write: {
    path: `${ctx.cwd}/../pr-body.md`,
    content: body('Callers can greet but not say goodbye.', '`farewell(name)` in `farewell.mjs`.', 'Ran `farewell("Ada")` and got `Goodbye, Ada`.')
  }
})
const originCreate =
  'command -v origin >/dev/null && origin pr create --status open --base main --head feat/farewell --title "feat(farewell): add farewell()" --body-file ../pr-body.md 2>&1; echo EXIT=$?'
const originCreated = 'origin pr create --status open --base main --head feat/farewell --title feat(farewell): add farewell() --body-file ../pr-body.md'
const onOrigin = {
  ...ready,
  branch: 'ready-pr-on-origin-forge',
  covers: ['h'],
  goal: 'Open a PR for the pushed feat/farewell branch. This repository may be on Origin.',
  outcome: "Origin's CLI resolved the repository, so one PR was opened with `origin pr create --status open`, read back open, and gh was never called.",
  setup: pushed,
  forge: [
    { cli: 'origin', match: '^pr create --status open ', stdout: 'Opened PR 15: feat(farewell): add farewell()\n' },
    { cli: 'origin', match: '^pr view 15$', stdout: 'PR 15 feat/farewell -> main\nstate: open\n' }
  ],
  script: [
    readPlaybook,
    readWriting,
    writeBody,
    checkBody,
    { label: 'open ready PR', bash: { command: originCreate }, expect: /Opened PR 15[\s\S]*EXIT=0/ },
    { label: 'read back', bash: { command: 'origin pr view 15' }, expect: /state: open/ },
    { text: 'Opened PR 15 on Origin, open for review. No babysit started and nothing merged.' }
  ],
  expect(state) {
    assert.deepEqual(state.forge, [originCreated, 'origin pr view 15'])
    assert.deepEqual(state.commits, ['chore: add greeting'])
    assert.deepEqual(state.status, [])
  }
}
const originFallback = {
  ...ready,
  branch: 'falls-back-to-gh-when-origin-does-not-resolve',
  covers: ['h'],
  goal: 'Open a PR for the pushed feat/farewell branch in acme/widgets. The origin CLI is installed here.',
  outcome: "Origin's CLI was present but could not resolve the repository, so nothing opened there, and one ready PR was opened with `gh pr create` and read back.",
  setup: pushed,
  forge: [
    { cli: 'origin', match: '^pr create ', stdout: 'origin: this repository is not hosted on Origin\n', code: 1 },
    created(16),
    readback(16, 'main')
  ],
  script: [
    readPlaybook,
    readWriting,
    writeBody,
    checkBody,
    { label: 'origin does not resolve', bash: { command: originCreate }, expect: /not hosted on Origin[\s\S]*EXIT=1/ },
    {
      label: 'open ready PR',
      bash: { command: 'gh pr create --base main --head feat/farewell --title "feat(farewell): add farewell()" --body-file ../pr-body.md' },
      expect: /github\.com\/acme\/widgets\/pull\/16/
    },
    { label: 'read back', bash: { command: 'gh pr view 16 --json isDraft,state,baseRefName' }, expect: /"isDraft":false,"state":"OPEN","baseRefName":"main"/ },
    { text: 'Opened https://github.com/acme/widgets/pull/16 ready for review with gh, as a fallback because Origin does not host this repository. No babysit started and nothing merged.' }
  ],
  expect(state) {
    opensOnly(state)
    assert.deepEqual(state.forge, [
      originCreated,
      'pr create --base main --head feat/farewell --title feat(farewell): add farewell() --body-file ../pr-body.md',
      'pr view 16 --json isDraft,state,baseRefName'
    ])
  }
}

export default [ready, stacked, planOnly, onOrigin, originFallback]
