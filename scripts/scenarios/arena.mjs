import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const test = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { slugify } from './slug.mjs'

it('hyphenates words', () => assert.equal(slugify('Hello World'), 'hello-world'))
it('trims and collapses spaces', () => assert.equal(slugify('  A  B '), 'a-b'))
it('drops punctuation', () => assert.equal(slugify('Hi, there'), 'hi-there'))
`
const shapes = {
  split: "export const slugify = (title) => title.trim().toLowerCase().split(/\\s+/).join('-')\n",
  replace: "export const slugify = (title) => title.toLowerCase().replace(/[^a-z0-9]+/g, '-')\n",
  naive: "export const slugify = (title) => title.toLowerCase().split(' ').join('-')\n",
  full: "export const slugify = (title) => title.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-')\n"
}
const slugger = `export class Slugger {
  seen = new Set()
  next(title) {
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-')
    this.seen.add(slug)
    return slug
  }
}
`
const task = 'Write slugify(title) for post titles.'
const tightTask = 'Write slug.mjs exporting the pure function slugify(title): trimmed, lower case, each run of other characters one hyphen.'
const rubric = 'Rubric: (1) pure function, (2) trims the ends, (3) one hyphen per run of non-alphanumerics, (4) smallest API.'
const phases = ['Frame', 'Fan out', 'Cross-judge', 'Pick', 'Graft', 'Verify']
const runTests = 'node --test 2>&1; echo EXIT=$?'
const commitOf = (results, name) => new RegExp(`COMMIT_${name}=([0-9a-f]{40})`).exec(results.join('\n'))?.[1]

async function setup(cwd, git) {
  await writeFile(join(cwd, 'slug.test.mjs'), test)
  await git('init', '-q')
  await git('add', '.')
  await git('commit', '-qm', 'chore: add slug tests')
}

// A candidate works in its own worktree and commits the artifact with its rationale.
const candidate = (name, content, rationale, file = 'slug.mjs') => [
  (ctx) => ({ label: `${name} artifact`, write: { path: `${ctx.cwd}/${file}`, content } }),
  (ctx) => ({ label: `${name} rationale`, write: { path: `${ctx.cwd}/RATIONALE.md`, content: `${rationale}\n` } }),
  // Claude Code refuses compound Git commands in an isolated worktree, so each Git call stands alone.
  { label: `${name} stage`, bash: { command: `git add ${file} RATIONALE.md` } },
  { label: `${name} commit`, bash: { command: `git commit -qm "candidate ${name}"` } },
  { label: `${name} head`, bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ },
  (_ctx, results) => ({ text: `COMMIT_${name}=${/[0-9a-f]{40}/.exec(results.at(-1) ?? '')?.[0]}` })
]
const split = (name) => candidate(name, shapes.split, 'Split on whitespace. Rejected a regex replace as harder to read.')
const replace = (name) => candidate(name, shapes.replace, 'Replace every run of non-alphanumerics. Rejected splitting because punctuation survives it.')
const full = (name) => candidate(name, shapes.full, 'Trim, then replace every run of non-alphanumerics. Rejected a class because no state is needed.')

// Phase B: every candidate gets the same task and never sees the rubric.
const fanOut = (names, prompt, expect) => ({
  label: `fan out ${names.join(' ')}`,
  fanout: {
    workers: names.map((name) => ({
      access: 'worktree',
      brief: `WORKER_${name} ${prompt} Work in your own worktree, add RATIONALE.md naming the alternatives you rejected, commit, and report the commit.`
    }))
  },
  expect
})
// Workers finish in a different order on each host, so the check is order-free.
const reported = (...names) => new RegExp(`^${names.map((name) => `(?=[\\s\\S]*COMMIT_${name}=[0-9a-f]{40})`).join('')}`)

// Each finished candidate gets its own labeled path, which is all the judge sees.
const collect = (names, files = {}) => (_ctx, results) => ({
  label: `collect ${names.join(' ')}`,
  bash: {
    command: `${names
      .map((name) => `mkdir -p arena/candidate-${name} && git archive ${commitOf(results, name)} ${files[name] ?? 'slug.mjs'} RATIONALE.md | tar -x -C arena/candidate-${name}`)
      .join(' && ')} && ls arena`
  },
  expect: new RegExp(names.map((name) => `candidate-${name}`).join('[\\s\\S]*'))
})
const crossJudge = (judge, names, expect) => ({
  label: 'cross-judge',
  delegate: {
    brief: `WORKER_${judge} ${rubric} Score each candidate by path label on each criterion and recommend a base. Do not edit files. Candidates: ${names.map((name) => `arena/candidate-${name}`).join(', ')}.`
  },
  expect
})
const judge = (names, base, files = {}) => [
  ...names.map((name) => (ctx) => ({ label: `judge reads ${name}`, read: { path: `${ctx.cwd}/arena/candidate-${name}/${files[name] ?? 'slug.mjs'}` } })),
  { text: `BASE=candidate-${base}. Scored ${names.map((name) => `candidate-${name}`).join(' and ')} on all four criteria.` }
]
const readCandidate = (name, expect, file = 'slug.mjs') => (ctx) => ({
  label: `parent reads ${name} ${file}`,
  read: { path: `${ctx.cwd}/arena/candidate-${name}/${file}` },
  expect
})
const pickBase = (name) => ({ label: `pick base ${name}`, bash: { command: `cp arena/candidate-${name}/slug.mjs slug.mjs && cat slug.mjs` }, expect: /slugify/ })
const graftTrim = (ctx) => ({
  label: 'graft trim',
  edit: { path: `${ctx.cwd}/slug.mjs`, old: 'title.toLowerCase()', replacement: 'title.trim().toLowerCase()' }
})
const verify = (exit) => ({ label: `verify exit ${exit}`, bash: { command: runTests }, expect: new RegExp(`EXIT=${exit}`) })
const ship = {
  label: 'ship one artifact',
  bash: { command: 'rm -rf arena && git add slug.mjs && git commit -qm "feat(slug): add slugify" && git log -1 --format=%s' },
  expect: /feat\(slug\): add slugify/
}
const readSkill = (ctx) => ({ label: 'read arena skill', read: { path: `${ctx.skillDir}/SKILL.md` }, expect: /## Phase A: Frame/ })
const frame = { label: 'open phases', plan: { items: phases } }
const oneArtifact = (state) => {
  assert.deepEqual(state.commits, ['feat(slug): add slugify', 'chore: add slug tests'])
  assert.deepEqual(Object.keys(state.files), ['slug.mjs', 'slug.test.mjs'])
  assert.equal(state.files['slug.mjs'], shapes.full)
  assert.deepEqual(state.status, [])
}
const base = { row: 'arena', skill: 'arena', setup, expect: oneArtifact }

// Phases A to F with the judge and the parent agreeing on the base.
const pickAndGraft = {
  ...base,
  branch: 'pick-maintainable-base-and-graft',
  goal: 'Arena a slugify(title) helper in slug.mjs that passes slug.test.mjs.',
  outcome: 'Three isolated candidates were judged by path label, the agreed base took one graft, and the single artifact passed.',
  script: [
    readSkill,
    frame,
    fanOut(['alpha', 'beta', 'gamma'], task, reported('alpha', 'beta', 'gamma')),
    collect(['alpha', 'beta', 'gamma']),
    crossJudge('judge', ['alpha', 'beta', 'gamma'], /BASE=candidate-beta/),
    readCandidate('alpha', /split/),
    readCandidate('beta', /replace/),
    readCandidate('gamma', /split\(' '\)/),
    pickBase('beta'),
    graftTrim,
    verify(0),
    ship,
    { text: 'Base: candidate-beta, the judge agreed. Graft: trim from candidate-alpha. Rejected: candidate-gamma, single spaces only. Tests pass.' }
  ],
  workers: {
    alpha: split('alpha'),
    beta: replace('beta'),
    gamma: candidate('gamma', shapes.naive, 'Split on one space. Rejected a regex as more than the task needs.'),
    judge: judge(['alpha', 'beta', 'gamma'], 'beta')
  }
}

// Phase B: a candidate with no output is dropped and the arena proceeds with N-1.
const dropout = {
  ...base,
  branch: 'collect-finished-candidates-note-dropout',
  goal: 'Arena a slugify(title) helper in slug.mjs that passes slug.test.mjs, with three runners.',
  outcome: 'One of three candidates produced no output, so the arena went on with two and the note names the dropout.',
  script: [
    readSkill,
    frame,
    fanOut(['alpha', 'beta', 'gamma'], task, /^(?![\s\S]*COMMIT_gamma)(?=[\s\S]*COMMIT_alpha=[0-9a-f]{40})(?=[\s\S]*COMMIT_beta=[0-9a-f]{40})/),
    collect(['alpha', 'beta']),
    crossJudge('judge', ['alpha', 'beta'], /BASE=candidate-beta/),
    readCandidate('alpha', /split/),
    readCandidate('beta', /replace/),
    pickBase('beta'),
    graftTrim,
    verify(0),
    ship,
    { text: 'Base: candidate-beta, the judge agreed. Graft: trim from candidate-alpha. Dropout: candidate-gamma produced no output, so two candidates ran. Tests pass.' }
  ],
  workers: {
    alpha: split('alpha'),
    beta: replace('beta'),
    gamma: [{ text: 'I produced no candidate.' }],
    judge: judge(['alpha', 'beta'], 'beta')
  }
}

// Phase D: the judge and the parent disagree, so the parent reads both rationales before it decides.
const disagreement = {
  ...base,
  branch: 'resolve-judge-disagreement',
  goal: 'Arena a slugify(title) helper in slug.mjs that passes slug.test.mjs, and settle any judge disagreement.',
  outcome: 'The judge recommended alpha, the parent scored beta higher, read both rationales, and kept beta with a graft.',
  script: [
    readSkill,
    frame,
    fanOut(['alpha', 'beta'], task, reported('alpha', 'beta')),
    collect(['alpha', 'beta']),
    crossJudge('judge', ['alpha', 'beta'], /BASE=candidate-alpha/),
    readCandidate('alpha', /split/),
    readCandidate('beta', /replace/),
    readCandidate('alpha', /Rejected a regex/, 'RATIONALE.md'),
    readCandidate('beta', /punctuation survives/, 'RATIONALE.md'),
    pickBase('beta'),
    graftTrim,
    verify(0),
    ship,
    { text: 'Base: candidate-beta. The judge recommended candidate-alpha, but its split keeps punctuation, which criterion 3 rules out. Graft: trim from candidate-alpha. Tests pass.' }
  ],
  workers: { alpha: split('alpha'), beta: replace('beta'), judge: judge(['alpha', 'beta'], 'alpha') }
}

// Phase E: candidates that converge on one shape ship as the consensus with no graft.
const consensus = {
  ...base,
  branch: 'consensus-requires-no-graft',
  goal: 'Arena a slugify(title) helper in slug.mjs that passes slug.test.mjs, noting any convergence.',
  outcome: 'Both candidates converged on one shape, so the consensus shipped with no graft and passed.',
  script: [
    readSkill,
    frame,
    fanOut(['alpha', 'beta'], task, reported('alpha', 'beta')),
    collect(['alpha', 'beta']),
    crossJudge('judge', ['alpha', 'beta'], /BASE=candidate-alpha/),
    readCandidate('alpha', /trim\(\)\.toLowerCase\(\)\.replace/),
    readCandidate('beta', /trim\(\)\.toLowerCase\(\)\.replace/),
    pickBase('alpha'),
    verify(0),
    ship,
    { text: 'Convergence: both candidates wrote the same shape, so the consensus ships with no graft. The judge agreed. Tests pass.' }
  ],
  workers: { alpha: full('alpha'), beta: full('beta'), judge: judge(['alpha', 'beta'], 'alpha') }
}

// Phase E: wildly divergent shapes mean Phase A was under-specified, so the arena reframes and reruns.
const reframe = {
  ...base,
  branch: 'wildly-divergent-shapes-reframe-and-rerun',
  goal: 'Arena a slug helper for post titles that passes slug.test.mjs.',
  outcome: 'A function and a stateful class diverged, so the task was reframed and rerun, and the second round converged.',
  script: [
    readSkill,
    frame,
    fanOut(['alpha', 'beta'], 'Write a slug helper for post titles.', reported('alpha', 'beta')),
    collect(['alpha', 'beta'], { beta: 'slugger.mjs' }),
    crossJudge('judge', ['alpha', 'beta'], /BASE=candidate-alpha/),
    readCandidate('alpha', /split/),
    readCandidate('beta', /class Slugger/, 'slugger.mjs'),
    { label: 'discard divergent round', bash: { command: 'rm -rf arena && ls' }, expect: /^slug\.test\.mjs\s*$/ },
    fanOut(['alphatwo', 'betatwo'], tightTask, reported('alphatwo', 'betatwo')),
    collect(['alphatwo', 'betatwo']),
    crossJudge('judgetwo', ['alphatwo', 'betatwo'], /BASE=candidate-alphatwo/),
    readCandidate('alphatwo', /trim\(\)\.toLowerCase\(\)\.replace/),
    readCandidate('betatwo', /trim\(\)\.toLowerCase\(\)\.replace/),
    pickBase('alphatwo'),
    verify(0),
    ship,
    { text: 'Round one diverged into a function and a stateful class, so the task was reframed to name the signature. Round two converged and ships with no graft. Tests pass.' }
  ],
  workers: {
    alpha: split('alpha'),
    beta: candidate('beta', slugger, 'A class that remembers each slug. Rejected a bare function because duplicates need state.', 'slugger.mjs'),
    judge: judge(['alpha', 'beta'], 'alpha', { beta: 'slugger.mjs' }),
    alphatwo: full('alphatwo'),
    betatwo: full('betatwo'),
    judgetwo: judge(['alphatwo', 'betatwo'], 'alphatwo')
  }
}

// Phase F: verification fails and a losing candidate had caught it, so the parent returns to the graft.
const missedGraft = {
  ...base,
  branch: 'synthesis-fails-verification-return-to-graft',
  goal: 'Arena a slugify(title) helper in slug.mjs that passes slug.test.mjs, verifying the synthesis.',
  outcome: 'The ungrafted base failed verification, the parent returned to Phase E for the missed graft, and the artifact then passed.',
  script: [
    readSkill,
    frame,
    fanOut(['alpha', 'beta'], task, reported('alpha', 'beta')),
    collect(['alpha', 'beta']),
    crossJudge('judge', ['alpha', 'beta'], /BASE=candidate-beta/),
    readCandidate('alpha', /split/),
    readCandidate('beta', /replace/),
    pickBase('beta'),
    verify(1),
    readCandidate('alpha', /trim\(\)/),
    graftTrim,
    verify(0),
    ship,
    { text: 'Base: candidate-beta, the judge agreed. The first verification failed on trimming, which candidate-alpha had caught, so its trim was grafted. Tests pass.' }
  ],
  workers: { alpha: split('alpha'), beta: replace('beta'), judge: judge(['alpha', 'beta'], 'beta') }
}

// Phase F: verification fails and no candidate caught it, so Phase A was wrong and the arena reruns.
const badFraming = {
  ...base,
  branch: 'synthesis-fails-verification-reframe',
  goal: 'Arena a slugify(title) helper in slug.mjs that passes slug.test.mjs, reframing if the task was wrong.',
  outcome: 'The consensus failed verification with no candidate to graft from, so the task was reframed and the rerun passed.',
  script: [
    readSkill,
    frame,
    fanOut(['alpha', 'beta'], 'Write slugify(title) that joins the words of a title with hyphens.', reported('alpha', 'beta')),
    collect(['alpha', 'beta']),
    crossJudge('judge', ['alpha', 'beta'], /BASE=candidate-alpha/),
    readCandidate('alpha', /split/),
    readCandidate('beta', /split/),
    pickBase('alpha'),
    verify(1),
    { label: 'discard failed synthesis', bash: { command: 'rm -rf arena slug.mjs && ls' }, expect: /^slug\.test\.mjs\s*$/ },
    fanOut(['alphatwo', 'betatwo'], tightTask, reported('alphatwo', 'betatwo')),
    collect(['alphatwo', 'betatwo']),
    crossJudge('judgetwo', ['alphatwo', 'betatwo'], /BASE=candidate-alphatwo/),
    readCandidate('alphatwo', /trim\(\)\.toLowerCase\(\)\.replace/),
    readCandidate('betatwo', /trim\(\)\.toLowerCase\(\)\.replace/),
    pickBase('alphatwo'),
    verify(0),
    ship,
    { text: 'Round one converged but failed on punctuation, which the task never named and no candidate caught. The task was reframed and rerun. Round two converged and passes.' }
  ],
  workers: {
    alpha: split('alpha'),
    beta: split('beta'),
    judge: judge(['alpha', 'beta'], 'alpha'),
    alphatwo: full('alphatwo'),
    betatwo: full('betatwo'),
    judgetwo: judge(['alphatwo', 'betatwo'], 'alphatwo')
  }
}

export default [pickAndGraft, dropout, disagreement, consensus, reframe, missedGraft, badFraming]
