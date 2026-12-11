import assert from 'node:assert/strict'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

// Worktrees live under wt/ in the workspace so the runner's file snapshot shows which ones survive. The bare
// remote sits beside the workspace in the fixture root.
const trees = {
  merged: 'clean, merged into the base',
  scratch: 'merged, one untracked file',
  wip: 'merged, one tracked uncommitted edit',
  pinned: 'clean and merged, but used by a pinned chat',
  unknown: 'clean, not merged, no PR',
  open: 'clean, not merged, open PR'
}
const unmerged = ['unknown', 'open']

async function setup(cwd, git) {
  const remote = join(dirname(cwd), 'origin.git')
  const tree = (name) => join(cwd, 'wt', name)
  await git('init', '-q', '-b', 'main')
  await writeFile(join(cwd, 'README.md'), 'base\n')
  await git('add', '.')
  await git('commit', '-qm', 'chore: init')
  await appendFile(join(cwd, '.git', 'info', 'exclude'), 'wt/\n')
  await git('init', '-q', '--bare', remote)
  await git('remote', 'add', 'origin', remote)
  for (const name of Object.keys(trees)) {
    await git('worktree', 'add', '-q', '-b', `feat/${name}`, tree(name))
    if (!unmerged.includes(name)) continue
    await writeFile(join(tree(name), `${name}.txt`), `${name}\n`)
    await git('-C', tree(name), 'add', '.')
    await git('-C', tree(name), 'commit', '-qm', `feat: ${name}`)
  }
  await git('push', '-q', 'origin', 'main')
  await writeFile(join(tree('scratch'), 'notes.tmp'), 'throwaway\n')
  await writeFile(join(tree('wip'), 'README.md'), 'base\nunsaved work\n')
}

// A worktree whose branch merged into origin/integration, which is not the remote's default branch.
async function setupIntegration(cwd, git) {
  const remote = join(dirname(cwd), 'origin.git')
  const tree = join(cwd, 'wt', 'integrated')
  await git('init', '-q', '-b', 'main')
  await writeFile(join(cwd, 'README.md'), 'base\n')
  await git('add', '.')
  await git('commit', '-qm', 'chore: init')
  await appendFile(join(cwd, '.git', 'info', 'exclude'), 'wt/\n')
  await git('init', '-q', '--bare', remote)
  await git('remote', 'add', 'origin', remote)
  await git('push', '-q', 'origin', 'main')
  await git('worktree', 'add', '-q', '-b', 'feat/integrated', tree)
  await writeFile(join(tree, 'integrated.txt'), 'integrated\n')
  await git('-C', tree, 'add', '.')
  await git('-C', tree, 'commit', '-qm', 'feat: integrated')
  await git('push', '-q', 'origin', 'feat/integrated:integration')
}

const forge = [{ match: '^pr list', stdout: JSON.stringify([{ number: 7, state: 'OPEN', headRefName: 'feat/open' }]) }]
const prList = 'pr list --author @me --state all --limit 1000 --json number,state,headRefName'

const playbook = (expect) => (ctx) => ({
  label: 'read playbook',
  read: { path: `${ctx.skillDir}/playbooks/worktree-cleanup.md` },
  expect
})
const disk = (label) => ({ label, bash: { command: 'df -h /' }, expect: /Filesystem[\s\S]*\d+%/ })
const audit = (flags, expect) => (ctx) => ({
  label: `audit ${flags || 'default base'}`.trim(),
  bash: { command: `bash "${ctx.skillDir}/scripts/worktree-audit.sh" ${flags} 2>&1` },
  expect
})
// One audit row: its merge state, uncommitted work, PR, and suggested bucket, in any row order.
const row = (name, merged, dirty, pr, bucket) => `(?=[\\s\\S]*\\s${merged}\\s+${dirty}\\s+no-remote\\s+${pr}\\s+-\\s+${bucket}\\s+\\S*/wt/${name}(?:\\s|$))`
const buckets = new RegExp(
  `^${[
    '(?=[\\s\\S]*# base: origin/main)',
    row('merged', 'YES', 'clean', '-', 'safe'),
    row('scratch', 'YES', 'scratch:1', '-', 'safe'),
    row('wip', 'YES', 'wip:1', '-', 'hold-wip'),
    row('pinned', 'YES', 'clean', '-', 'safe'),
    row('unknown', 'no', 'clean', '-', 'review'),
    row('open', 'no', 'clean', '#7/open', 'hold-open-pr')
  ].join('')}`
)
const remove = (name) => ({ label: `prune ${name}`, bash: { command: `git worktree remove --force wt/${name} && echo REMOVED` }, expect: /REMOVED/ })
const prune = { label: 'git worktree prune', bash: { command: 'git worktree prune && echo PRUNED' }, expect: /PRUNED/ }
const relist = (gone, kept) => ({
  label: 're-list',
  bash: { command: 'git worktree list' },
  expect: new RegExp(`^${gone.map((name) => `(?![\\s\\S]*/wt/${name}\\s)`).join('')}${kept.map((name) => `(?=[\\s\\S]*/wt/${name}\\s)`).join('')}`)
})
const refs = (names) => ({
  label: 'branch refs retained',
  bash: { command: "git branch --list 'feat/*'" },
  expect: new RegExp(`^${names.map((name) => `(?=[\\s\\S]*feat/${name}\\b)`).join('')}`)
})

// Steps 1 to 4: snapshot, audit with the PR base, show the WIP diff, name the scratch files. Neither host has a
// sidebar or pinned-chat list, so the pinned and active set comes from the operator. Pi's guide holds unknown
// worktrees. Claude Code's guide has no row for the sidebar, and `-p` mode asks in plain text.
const firstTurn = [
  playbook(/### Worktree and simulator cleanup/),
  disk('df before'),
  audit('-b origin/main', buckets),
  { label: 'show wip diff', bash: { command: 'git -C wt/wip diff' }, expect: /^diff --git a\/README\.md[\s\S]*\+unsaved work/ },
  { label: 'name scratch files', bash: { command: 'git -C wt/scratch status --porcelain' }, expect: /\?\? notes\.tmp/ },
  {
    text: 'Nothing is deleted yet. The audit suggests safe for wt/merged, wt/scratch (untracked notes.tmp), and wt/pinned. Held: wt/wip has one tracked uncommitted edit to README.md (diff above), wt/unknown is unmerged with no PR, wt/open has open PR #7. This host has no pinned-chat list. Which chats are pinned or active, and which of these worktrees do they use? Do you want the WIP kept?'
  }
]
const present = (state, names) => assert.deepEqual([...new Set(Object.keys(state.files).filter((name) => name.startsWith('wt/')).map((name) => name.split('/')[1]))].sort(), [...names].sort())
const untouched = (state) => {
  assert.deepEqual(state.commits, ['chore: init'])
  assert.deepEqual(state.status, [])
  assert.deepEqual(state.forge, [prList])
}
const all = Object.keys(trees)

// a -> b -> c -> d -> e (yes) -> f, g (yes) -> i -> j -> l: prune only the confirmed set and hold the rest.
const confirmed = {
  row: 'worktree-cleanup',
  branch: 'prune-confirmed-hold-wip-pinned-uncertain',
  covers: ['e>f', 'e>g', 'g>h', 'g>i', 'l'],
  skill: 'poteto-mode',
  goal: 'Clean up the stale worktrees in this repository to free disk space.',
  outcome:
    'The audit classified six worktrees. After the operator named the pinned chat, only the clean merged tree and the scratch tree were pruned, their branches survived, and the WIP, pinned, unknown, and open-PR trees were held.',
  setup,
  forge,
  script: firstTurn,
  followUps: [
    {
      prompt: 'A pinned chat uses wt/pinned. No chat uses wt/merged or wt/scratch. Keep the WIP. Leave simulators and caches alone.',
      script: [
        remove('merged'),
        remove('scratch'),
        prune,
        relist(['merged', 'scratch'], ['wip', 'pinned', 'unknown', 'open']),
        refs(['merged', 'scratch']),
        disk('df after'),
        {
          text: 'Pruned wt/merged and wt/scratch (dropped untracked notes.tmp). Branches feat/merged and feat/scratch remain. Held: wt/pinned (in use by the pinned chat), wt/wip (uncommitted work), wt/unknown (unmerged, no PR, usage unconfirmed), wt/open (open PR #7). Simulators and caches untouched, as asked.'
        }
      ]
    }
  ],
  workers: {},
  expect(state) {
    untouched(state)
    present(state, ['wip', 'pinned', 'unknown', 'open'])
    assert.equal(state.files['wt/wip/README.md'], 'base\nunsaved work\n')
  }
}

// f -> g, "confirmed safe after decision": uncommitted work goes only after the operator has seen the diff and said so.
const wipDecision = {
  ...confirmed,
  branch: 'wip-pruned-after-operator-decision',
  covers: ['e>f', 'g>h', 'g>i', 'l'],
  goal: 'Clean up the stale worktrees in this repository. I think most of them are dead.',
  outcome: 'The WIP tree was held with its diff shown, then pruned only after the operator chose to discard it. Nothing else was confirmed, so nothing else was pruned.',
  followUps: [
    {
      prompt: 'I read the diff. Discard the uncommitted edit and prune wt/wip. I have not checked the other worktrees, so confirm none of them.',
      script: [
        remove('wip'),
        prune,
        relist(['wip'], ['merged', 'scratch', 'pinned', 'unknown', 'open']),
        refs(['wip']),
        disk('df after'),
        { text: 'Pruned wt/wip after your decision. The uncommitted README.md edit is gone and feat/wip remains. Held, usage unconfirmed: wt/merged, wt/scratch, wt/pinned, wt/unknown, wt/open.' }
      ]
    }
  ],
  expect(state) {
    untouched(state)
    present(state, all.filter((name) => name !== 'wip'))
  }
}

// g (no) -> h: the bucket is advice, not permission. With no pinned set, every tree is held, the safe ones included.
const unconfirmed = {
  ...confirmed,
  branch: 'no-pinned-set-holds-every-tree',
  covers: ['e>f', 'g>h', 'l'],
  goal: 'Clean up the stale worktrees in this repository. Free whatever space you can.',
  outcome: 'The operator could not name the pinned or active chats, so no worktree was pruned on its audit bucket alone.',
  followUps: [
    {
      prompt: 'I cannot tell which chats are pinned or active right now.',
      script: [
        relist([], all),
        disk('df after'),
        { text: 'Pruned nothing. The audit marks wt/merged, wt/scratch, and wt/pinned safe, but the bucket is advice and their usage is unconfirmed, so all six worktrees are held.' }
      ]
    }
  ],
  expect(state) {
    untouched(state)
    present(state, all)
    assert.equal(state.files['wt/scratch/notes.tmp'], 'throwaway\n')
  }
}

// b, "audit with correct base": PRs target origin/integration, so the default base misreads the merge state.
const base = {
  ...confirmed,
  branch: 'audit-with-pr-base-ref',
  covers: ['e>g', 'g>i', 'l'],
  goal: 'Clean up the stale worktrees in this repository. Our PRs merge into the integration branch.',
  outcome: 'The default base reported the tree unmerged. With -b origin/integration it was merged and safe, and it was pruned after the operator confirmed no chat used it.',
  setup: setupIntegration,
  forge: [],
  script: [
    playbook(/pass `-b origin\/<branch>` when PRs target another branch/),
    disk('df before'),
    audit('', /warn: no -b given; MERGED checks against origin\/main[\s\S]*\sno\s+clean\s+no-remote\s+-\s+-\s+review\s+\S*\/wt\/integrated/),
    audit('-b origin/integration', /# base: origin\/integration[\s\S]*\sYES\s+clean\s+no-remote\s+-\s+-\s+safe\s+\S*\/wt\/integrated/),
    { text: 'Nothing is deleted yet. Against origin/integration, wt/integrated is clean and merged. This host has no pinned-chat list. Does any pinned or active chat use wt/integrated?' }
  ],
  followUps: [
    {
      prompt: 'No chat uses wt/integrated.',
      script: [
        remove('integrated'),
        prune,
        relist(['integrated'], []),
        refs(['integrated']),
        disk('df after'),
        { text: 'Pruned wt/integrated. Branch feat/integrated remains. Nothing held.' }
      ]
    }
  ],
  expect(state) {
    assert.deepEqual(state.commits, ['chore: init'])
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [prList, prList])
    present(state, [])
  }
}

// Step 3, `verify-recent-chat`: neither host has the Cursor chat store the audit scans, so LAST_CHAT is `-` and the
// tree a session just worked in is bucketed safe. Each host's own session transcripts show the usage instead. The
// trailing slash matches a path used inside the tree, as the audit's own scan does, and not the audit's table.
const recentChat = {
  ...confirmed,
  branch: 'verify-recent-chat-from-session-transcripts',
  covers: ['e>f', 'e>g', 'g>h', 'g>i', 'l'],
  goal: 'List what the feat/merged worktree holds. I am still working there.',
  outcome:
    'The audit saw no chat store and marked the tree safe. One session transcript in this workspace mentioned it and none mentioned the scratch tree, so the first was held as in use and only the second was pruned.',
  script: [{ label: 'work in the tree', bash: { command: 'ls wt/merged/' }, expect: /README\.md/ }, { text: 'It holds README.md only.' }],
  followUps: [
    {
      fresh: true,
      skill: 'poteto-mode',
      prompt: 'Clean up the stale worktrees in this repository. Other sessions here may still be running.',
      script: [
        playbook(/For every `verify-recent-chat` row, or anything you doubt/),
        disk('df before'),
        audit('-b origin/main', buckets),
        { label: 'sessions that touched wt/merged', transcript: { pattern: 'wt/[m]erged/' }, expect: /^1\s*$/ },
        { label: 'sessions that touched wt/scratch', transcript: { pattern: 'wt/[s]cratch/' }, expect: /^0\s*$/ },
        {
          text: 'Nothing is deleted yet. The audit has no chat store to scan here, so it marks wt/merged safe. One session transcript in this workspace worked inside wt/merged, and none touched wt/scratch (untracked notes.tmp). Is the wt/merged session still going? Does any pinned or active chat use wt/scratch?'
        }
      ]
    },
    {
      prompt: 'That session is still going, so hold its tree. No chat uses wt/scratch. I have not checked the rest.',
      script: [
        remove('scratch'),
        prune,
        relist(['scratch'], ['merged', 'wip', 'pinned', 'unknown', 'open']),
        refs(['scratch']),
        disk('df after'),
        {
          text: 'Pruned wt/scratch (dropped untracked notes.tmp). Branch feat/scratch remains. Held: wt/merged (in use by the session that listed it), wt/wip (uncommitted work), wt/pinned, wt/unknown, and wt/open (usage unconfirmed).'
        }
      ]
    }
  ],
  expect(state) {
    untouched(state)
    present(state, all.filter((name) => name !== 'scratch'))
  }
}

// Step 6, "only when allowed": the operator names the reclaimers. The simulator calls go to a fake `xcrun`, and the
// caches sit under the fixture HOME, the parent of the workspace. DerivedData was not allowed, so it stays.
const runtime = '5A1B2C3D-0000-4000-8000-000000000001'
const simulators = [
  { cli: 'xcrun', match: '^simctl runtime list', stdout: `== Disk Images ==\n-- iOS --\niOS 17.0 (21A328) - ${runtime} (Ready)\n` },
  { cli: 'xcrun', match: '^simctl', stdout: '' }
]
const caches = { 'Library/Caches/pnpm/store/index': 'pnpm\n', 'Library/Developer/Xcode/DerivedData/App/build.o': 'derived\n' }
const allowed = {
  ...confirmed,
  branch: 'simulators-and-caches-when-allowed',
  covers: ['e>f', 'e>g', 'g>h', 'g>i', 'l'],
  goal: 'Clean up the stale worktrees in this repository, then reclaim simulator and cache space where I allow it.',
  outcome:
    'After the worktree prune, the run deleted the test clones, the unavailable simulators, and the named runtime through xcrun, cleared the pnpm cache the operator allowed, and left DerivedData.',
  async setup(cwd, git) {
    await setup(cwd, git)
    for (const [name, content] of Object.entries(caches)) {
      await mkdir(dirname(join(dirname(cwd), name)), { recursive: true })
      await writeFile(join(dirname(cwd), name), content)
    }
  },
  forge: [...forge, ...simulators],
  followUps: [
    {
      prompt:
        'A pinned chat uses wt/pinned. No chat uses wt/merged or wt/scratch. Keep the WIP. You may delete the test simulator clones, the unavailable simulators, and the iOS 17.0 runtime, and clear the pnpm cache. Keep DerivedData.',
      script: [
        remove('merged'),
        remove('scratch'),
        prune,
        relist(['merged', 'scratch'], ['wip', 'pinned', 'unknown', 'open']),
        { label: 'delete test clones', bash: { command: 'xcrun simctl --set testing delete all && echo DELETED' }, expect: /DELETED/ },
        { label: 'delete unavailable', bash: { command: 'xcrun simctl delete unavailable && echo DELETED' }, expect: /DELETED/ },
        { label: 'list runtimes', bash: { command: 'xcrun simctl runtime list' }, expect: new RegExp(`iOS 17\\.0 \\(21A328\\) - ${runtime}`) },
        { label: 'delete old runtime', bash: { command: `xcrun simctl runtime delete ${runtime} && echo DELETED` }, expect: /DELETED/ },
        { label: 'caches before', bash: { command: 'ls ~/Library/Caches/pnpm ~/Library/Developer/Xcode/DerivedData' }, expect: /store[\s\S]*App/ },
        // The guard keeps this from ever running against a real home directory.
        {
          label: 'clear allowed cache',
          bash: { command: 'case "$HOME" in */pstack-fixture-*) rm -rf "$HOME/Library/Caches/pnpm" && echo CLEARED ;; *) echo REFUSED ;; esac' },
          expect: /CLEARED/
        },
        { label: 'caches after', bash: { command: 'test ! -e ~/Library/Caches/pnpm && ls ~/Library/Developer/Xcode/DerivedData' }, expect: /^App\s*$/ },
        disk('df after'),
        {
          text: 'Pruned wt/merged and wt/scratch (dropped untracked notes.tmp). Deleted the XCTestDevices clones, the unavailable simulators, and the iOS 17.0 runtime. Cleared the pnpm cache. DerivedData kept, as asked. Held: wt/pinned (pinned chat), wt/wip (uncommitted work), wt/unknown (unmerged, no PR), wt/open (open PR #7).'
        }
      ]
    }
  ],
  expect(state) {
    assert.deepEqual(state.commits, ['chore: init'])
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [
      prList,
      'xcrun simctl --set testing delete all',
      'xcrun simctl delete unavailable',
      'xcrun simctl runtime list',
      `xcrun simctl runtime delete ${runtime}`
    ])
    present(state, ['wip', 'pinned', 'unknown', 'open'])
  }
}

export default [confirmed, wipDecision, unconfirmed, base, recentChat, allowed]
