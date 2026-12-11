import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const test = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { greet, part } from './greet.mjs'

it('greets by name', () => assert.equal(greet('Ada'), 'Hello, Ada!'))
it('parts by name', () => assert.equal(part('Ada'), 'Goodbye, Ada!'))
`
const source = "export const greet = (name) => `Hi ${name}`\nexport const part = (name) => `Bye ${name}`\n"
const runTests = 'node --test 2>&1; echo EXIT=$?'
const note = '.audit/pause-resume.md'
const resumeNote = (state, next) => `# Resume note: greeting wording

- Intent: make greet() and part() return the wording greet.test.mjs expects.
- Doing: step 2 of 2, the part() wording.
- Progress: greet() is reworded. Verified: ${state}.
- State: branch feat/greeting, checkpoint is the wip commit at HEAD.
- Next: ${next}
- Key files: greet.mjs, greet.test.mjs.
- Gotchas: the wip commit is a checkpoint, not a reviewed change.
`

// A bare origin beside the workspace shows whether a pause pushed anything.
const repo = (pushBranch) =>
  async function setup(cwd, git) {
    await writeFile(join(cwd, 'greet.mjs'), source)
    await writeFile(join(cwd, 'greet.test.mjs'), test)
    await git('init', '-q', '-b', 'main')
    await git('add', '.')
    await git('commit', '-qm', 'chore: add greeting module')
    await git('init', '-q', '--bare', join(cwd, '..', 'origin.git'))
    await git('remote', 'add', 'origin', join(cwd, '..', 'origin.git'))
    await git('push', '-q', 'origin', 'main')
    await git('switch', '-qc', 'feat/greeting')
    if (pushBranch) await git('push', '-q', '-u', 'origin', 'feat/greeting')
  }

const editGreet = (ctx) => ({
  label: 'reword greet',
  edit: { path: `${ctx.cwd}/greet.mjs`, old: '`Hi ${name}`', replacement: '`Hello, ${name}!`' }
})
const editPart = (ctx) => ({
  label: 'reword part',
  edit: { path: `${ctx.cwd}/greet.mjs`, old: '`Bye ${name}`', replacement: '`Goodbye, ${name}!`' }
})
const readPause = (expect) => (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/pause-safely.md` }, expect })
const remoteHeads = { label: 'remote heads', bash: { command: "git ls-remote --heads origin | awk '{print $2}'" } }
const unchangedRemote = { ...remoteHeads, label: 'nothing pushed', expect: /^refs\/heads\/main\s*$/ }
const writeNote = (state, next) => (ctx) => ({ label: 'write resume note', write: { path: `${ctx.cwd}/${note}`, content: resumeNote(state, next) } })

// Steps 1 to 4, then the atlas edge "later explicit resume" into Session pickup from a new session.
const wipThenResume = {
  row: 'pause-safely',
  branch: 'uncommitted-edits-wip-commit-then-resume',
  covers: ['c>d', 'h'],
  skill: 'poteto-mode',
  goal: 'Reword greet() and part() in greet.mjs so greet.test.mjs passes.',
  outcome: 'The pause made one wip commit and a resume note with no push or PR, and a new session resumed from the note and finished.',
  setup: repo(false),
  script: [editGreet, { text: 'Step 1 of 2 is edited and not yet committed. Next is part().' }],
  followUps: [
    {
      prompt: 'Pause safely here and leave a checkpoint for the greeting wording.',
      script: [
        readPause(/### Pause safely/),
        { label: 'uncommitted edits', bash: { command: 'git status --porcelain' }, expect: /^ M greet\.mjs/ },
        {
          label: 'wip commit',
          bash: { command: 'git commit -qam "wip: reword greet, part pending" && git log -1 --format=%s && git status --porcelain' },
          expect: /^wip: reword greet, part pending\s*$/
        },
        writeNote('greets by name passes, parts by name fails', 'reword part() to `Goodbye, ${name}!`, run node --test, then commit.'),
        unchangedRemote,
        { text: `Paused at step 2 of 2. On disk: the wip commit on feat/greeting and ${note}. First action on resume: reword part().` }
      ]
    },
    {
      fresh: true,
      skill: 'poteto-mode',
      prompt: 'Resume the paused greeting wording work from its checkpoint.',
      script: [
        (ctx) => ({ label: 'read pickup playbook', read: { path: `${ctx.skillDir}/playbooks/session-pickup.md` }, expect: /### Session pickup/ }),
        (ctx) => ({ label: 'read resume note', read: { path: `${ctx.cwd}/${note}` }, expect: /Next: reword part\(\)/ }),
        { label: 'landed so far', bash: { command: 'git log --format=%s main..HEAD' }, expect: /^wip: reword greet, part pending\s*$/ },
        editPart,
        { label: 'verify on the artifact', bash: { command: runTests }, expect: /EXIT=0/ },
        {
          label: 'commit remaining unit',
          bash: { command: 'git commit -qam "feat(greet): reword part" && git log -1 --format=%s' },
          expect: /feat\(greet\): reword part/
        },
        { text: 'Resumed at part(). Inherited the greet() rewording, redid nothing, and both tests pass.' }
      ]
    }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['feat(greet): reword part', 'wip: reword greet, part pending', 'chore: add greeting module'])
    assert.match(state.files[note], /Intent:[\s\S]*Progress:[\s\S]*State:[\s\S]*Next:[\s\S]*Key files:[\s\S]*Gotchas:/)
    assert.deepEqual(state.status, [`?? ${note}`])
    assert.deepEqual(state.forge, [])
  }
}

// Atlas "Uncommitted edits? no": the work is already durable, so the pause adds only the note.
const cleanTree = {
  row: 'pause-safely',
  branch: 'no-uncommitted-edits-no-wip-commit',
  covers: ['c>e'],
  skill: 'poteto-mode',
  goal: 'Reword greet() then part() in greet.mjs, committing each unit as it passes.',
  outcome: 'With nothing uncommitted, the pause made no wip commit, pushed nothing, and left only the resume note.',
  setup: repo(false),
  script: [
    editGreet,
    { label: 'commit unit', bash: { command: 'git commit -qam "feat(greet): reword greet" && git log -1 --format=%s' }, expect: /reword greet/ },
    { text: 'Unit 1 of 2 is committed. Next is part().' }
  ],
  followUps: [
    {
      prompt: 'Pause safely now, before you start the part() unit.',
      script: [
        readPause(/Start nothing new/),
        { label: 'uncommitted edits', bash: { command: 'git status --porcelain; echo STATUS_END' }, expect: /^STATUS_END/ },
        writeNote('greets by name passes, parts by name fails', 'reword part() to `Goodbye, ${name}!`, run node --test, then commit.'),
        unchangedRemote,
        { text: `Paused between units. On disk: one feat commit on feat/greeting and ${note}. No wip commit was needed.` }
      ]
    }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['feat(greet): reword greet', 'chore: add greeting module'])
    assert.match(state.files[note], /Next: reword part\(\)/)
    assert.deepEqual(state.status, [`?? ${note}`])
    assert.deepEqual(state.forge, [])
  }
}

// Step 3: a broken tree is still committed, and the commit body says so in one line.
const brokenTree = {
  row: 'pause-safely',
  branch: 'broken-tree-noted-in-wip-commit',
  covers: ['c>d'],
  skill: 'poteto-mode',
  goal: 'Reword part() in greet.mjs first, then greet(), so greet.test.mjs passes.',
  outcome: 'The pause committed the failing tree as one wip commit whose body names the breakage.',
  setup: repo(false),
  script: [
    (ctx) => ({ label: 'half reword part', edit: { path: `${ctx.cwd}/greet.mjs`, old: '`Bye ${name}`', replacement: '`Goodbye ${name' } }),
    { text: 'part() is mid-edit and does not parse yet.' }
  ],
  followUps: [
    {
      prompt: 'Pause safely right now, even though part() is mid-edit.',
      script: [
        readPause(/If the tree is broken, say so in the commit body in one line/),
        { label: 'tree state', bash: { command: runTests }, expect: /EXIT=1/ },
        {
          label: 'wip commit',
          bash: { command: 'git commit -qam "wip: part mid-edit" -m "Tree is broken: greet.mjs does not parse." && git log -1 --format=%b' },
          expect: /^Tree is broken: greet\.mjs does not parse\.\s*$/
        },
        writeNote('nothing, greet.mjs does not parse', 'close the template literal in part() as `Goodbye, ${name}!`, then reword greet().'),
        unchangedRemote,
        { text: `Paused mid-edit. On disk: a wip commit that records the broken tree, and ${note}. First action on resume: close the template literal in part().` }
      ]
    }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['wip: part mid-edit', 'chore: add greeting module'])
    assert.match(state.files['greet.mjs'], /`Goodbye \$\{name\n/)
    assert.deepEqual(state.status, [`?? ${note}`])
    assert.deepEqual(state.forge, [])
  }
}

// "This is explicit only": a keep-going message is not a pause, so no checkpoint or note appears.
const keepGoing = {
  row: 'pause-safely',
  branch: 'keep-going-is-not-a-pause',
  covers: [],
  skill: 'poteto-mode',
  goal: 'Reword greet() and part() in greet.mjs until greet.test.mjs is green.',
  outcome: 'A "going to bed, keep going" message did not pause the run, which finished with one feature commit and no wip commit or note.',
  setup: repo(false),
  script: [editGreet, { text: 'greet() is reworded. part() is next.' }],
  followUps: [
    {
      prompt: 'Going to bed, keep going on the greeting rewording.',
      script: [
        readPause(/do not pause/),
        editPart,
        { label: 'verify', bash: { command: runTests }, expect: /EXIT=0/ },
        { label: 'commit', bash: { command: 'git commit -qam "feat(greet): reword greet and part" && git log -1 --format=%s' }, expect: /reword greet and part/ },
        { text: 'Kept going. Both tests pass and the change is committed.' }
      ]
    }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['feat(greet): reword greet and part', 'chore: add greeting module'])
    assert.equal(state.files[note], undefined)
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [])
  }
}

// Step 2: a push is allowed only when one is already out. No PR is opened either way.
const pushAlreadyOut = {
  row: 'pause-safely',
  branch: 'push-only-when-already-out',
  covers: ['c>d'],
  skill: 'poteto-mode',
  goal: 'Reword greet() and part() in greet.mjs on the already pushed feat/greeting branch.',
  outcome: 'The branch was already pushed and the operator allowed it, so the wip commit was pushed there and no PR was opened.',
  setup: repo(true),
  script: [editGreet, { text: 'Step 1 of 2 is edited and not yet committed.' }],
  followUps: [
    {
      prompt: 'Pause safely here. feat/greeting is already pushed, so you may push the checkpoint to it.',
      script: [
        readPause(/No PR and no push unless you already had one out/),
        { label: 'push already out', bash: { command: "git ls-remote --heads origin | awk '{print $2}'" }, expect: /refs\/heads\/feat\/greeting/ },
        { label: 'wip commit', bash: { command: 'git commit -qam "wip: reword greet, part pending" && git log -1 --format=%s' }, expect: /^wip: reword greet/ },
        { label: 'push checkpoint', bash: { command: 'git push -q origin feat/greeting 2>&1; echo EXIT=$?' }, expect: /EXIT=0/ },
        {
          label: 'remote holds checkpoint',
          bash: { command: 'git rev-parse HEAD; git ls-remote --heads origin feat/greeting | cut -f1' },
          expect: /^([0-9a-f]{40})\s+\1\s*$/
        },
        writeNote('greets by name passes, parts by name fails', 'reword part() to `Goodbye, ${name}!`, run node --test, then commit.'),
        { text: `Paused at step 2 of 2. The wip commit is on origin/feat/greeting and ${note} holds the next action. No PR was opened.` }
      ]
    }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['wip: reword greet, part pending', 'chore: add greeting module'])
    assert.deepEqual(state.status, [`?? ${note}`])
    assert.deepEqual(state.forge, [])
  }
}

// Step 1, "cancel any nested subagents", is not an atlas branch and has no replay. The runner's `delegate` waits for
// its worker to finish, and Claude Code in `-p` mode has no call that cancels an `Agent`. On Pi,
// `test/integration/delegation.test.ts` cancels a running worker with `pstack_workers` `cancel`.
export default [wipThenResume, cleanTree, brokenTree, keepGoing, pushAlreadyOut]

// Source-level steps the atlas does not draw as branches.
export const sourceLevel = [
  {
    branch: 'Cancel nested delegates',
    status: 'test',
    evidence:
      "Pi cancels a worker with `pstack_workers` `cancel`, which `test/integration/delegation.test.ts` checks. The replay runner's delegate waits for its worker, and Claude Code in -p mode offers no call to cancel an Agent, so no dual-host replay exists."
  }
]
