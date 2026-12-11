import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// The playbook's blinding list. Nothing a candidate sees may contain one of these words.
const cue = 'eval|test|judge|experiment|rubric|score|compare|benchmark|candidate|arena'
const organic = (text) => {
  assert.doesNotMatch(text, new RegExp(cue, 'i'), 'a candidate would see an evaluation cue')
  return text
}

const control = '# Release notes\n\nWrite one line per change, most important first.\n'
const variants = {
  control,
  full: `${control}End each line with the PR number in parentheses.\nKeep each line under 80 characters.\n`,
  trimmed: `${control}End each line with the PR number in parentheses.\n`,
  tone: `${control}Lead each line with the user-facing effect.\n`
}
const tasks = {
  notes: 'Add retry to uploads | 12 | Uploads recover from dropped connections\nFix crash on empty list | 13 | Empty lists open without a crash\n',
  subject: 'Rename the config loader | 21 | Config loading reads the same as before\n'
}
const guide = '# Guide\n\nScore each output from 1 to 5 on one scale.\n\n- A reader learns what changed for them.\n- Each line stands alone.\n- No filler.\n'
// The deterministic checks. They print each output by its label only, then totals over every assigned run before
// the per-protocol slice, then pass^k for each cell.
const checks = `import { existsSync, readFileSync } from 'node:fs'

const plan = JSON.parse(readFileSync(new URL('./assignments.json', import.meta.url), 'utf8'))
const entries = (text) => text.split('; ')
const rules = {
  pr: (text) => entries(text).every((entry) => /\\(#\\d+\\)$/.test(entry)),
  short: (text) => entries(text).every((entry) => entry.length < 80),
  plain: (text) => !text.includes('(#')
}
const arms = {}
const cells = {}
for (const [label, { arm, task }] of Object.entries(plan.labels)) {
  const path = new URL('./out/' + label + '.md', import.meta.url)
  const text = existsSync(path) ? readFileSync(path, 'utf8').trim() : undefined
  const passed = text !== undefined && plan.checks[task].every((name) => rules[name](text))
  console.log(label + ' ' + plan.checks[task].map((name) => name + '=' + (text === undefined ? 'missing' : rules[name](text) ? 'pass' : 'fail')).join(' '))
  arms[arm] ??= { assigned: 0, ran: 0, passed: 0 }
  arms[arm].assigned++
  arms[arm].ran += text === undefined ? 0 : 1
  arms[arm].passed += passed ? 1 : 0
  cells[arm + ' ' + task] = (cells[arm + ' ' + task] ?? true) && passed
}
for (const [arm, total] of Object.entries(arms)) console.log('assigned ' + arm + ' ' + total.passed + '/' + total.assigned)
for (const [arm, total] of Object.entries(arms)) console.log('per-protocol ' + arm + ' ' + total.passed + '/' + total.ran)
for (const [cell, all] of Object.entries(cells)) console.log('pass^k ' + cell + ' ' + (all ? 1 : 0))
`
const base = 'chore: add release notes guidance'
const frozen = 'docs(desk): freeze plan'
const labels = ['ember', 'harbor', 'lumen', 'quartz', 'tide']

const setup = (texts = variants) => async (cwd, git) => {
  await mkdir(join(cwd, 'desk', 'variants'), { recursive: true })
  await mkdir(join(cwd, 'desk', 'tasks'))
  for (const [name, text] of Object.entries(texts)) await writeFile(join(cwd, 'desk', 'variants', `${name}.md`), organic(text))
  for (const [name, text] of Object.entries(tasks)) await writeFile(join(cwd, 'desk', 'tasks', `${name}.txt`), organic(text))
  await writeFile(join(cwd, 'desk', 'skeleton.json'), organic('{ "name": "notes-kit", "private": true }\n'))
  await writeFile(join(cwd, 'desk', 'guide.md'), guide)
  await writeFile(join(cwd, 'desk', 'checks.mjs'), checks)
  await writeFile(join(cwd, '.gitignore'), `${labels.map((label) => `/${label}/`).join('\n')}\n/desk/out/\n`)
  await git('init', '-q', '-b', 'main')
  await git('add', '.')
  await git('commit', '-qm', base)
}

const numbered = /^ *\d+\t/gm
// A candidate reads the guidance planted in its own directory and writes what that guidance says, so an output
// differs between arms only because the planted file differs. A flaky one misses the PR rule on that trial.
const candidate = (dir, { flaky = false } = {}) => [
  (ctx) => ({ label: 'read guidance', read: { path: `${ctx.cwd}/${dir}/SKILL.md` }, expect: /# Release notes/ }),
  (ctx) => ({ label: 'read changes', read: { path: `${ctx.cwd}/${dir}/changes.txt` }, expect: / \| \d+ \| / }),
  (_ctx, [guidance = '', changes = '']) => {
    const rows = [...changes.replace(numbered, '').matchAll(/^(.+?) \| (\d+) \| (.+)$/gm)]
    const lines = rows.map(([, title, pr, effect]) => `${/user-facing effect/.test(guidance) ? effect : title}${!flaky && /PR number/.test(guidance) ? ` (#${pr})` : ''}`)
    return { text: `NOTES ${dir}: ${lines.join('; ')}` }
  }
]
const dropout = [{ text: 'I could not find anything to write up.' }]
// The judge reads the guide, then the two outputs in the order its brief lists them, by label only.
const listed = (ctx) => [...ctx.brief.matchAll(/desk\/out\/(\w+)\.md/g)].map((match) => match[1])
const judge = (prefer) => [
  (ctx) => ({ label: 'read guide', read: { path: `${ctx.cwd}/desk/guide.md` }, expect: /one scale/ }),
  (ctx) => ({ label: 'read first output', read: { path: `${ctx.cwd}/desk/out/${listed(ctx)[0]}.md` }, expect: /\w/ }),
  (ctx) => ({ label: 'read second output', read: { path: `${ctx.cwd}/desk/out/${listed(ctx)[1]}.md` }, expect: /\w/ }),
  (ctx) => ({ text: `PREFER ${prefer(listed(ctx))}` })
]
const judgeBrief = (name, first, second) =>
  `WORKER_${name} You are judging two outputs on one scale against desk/guide.md, blind to where each came from. Read desk/out/${first}.md, then desk/out/${second}.md. Reply PREFER <label>.`
const prompts = { notes: 'Write the release notes for', subject: 'Write the commit subject for' }
const brief = (name, dir, task) => organic(`WORKER_${name} ${prompts[task]} ${dir}/changes.txt.`)

const readPlaybook = (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/eval.md` }, expect: /### Eval/ })
// Each adaptor adds one line to a skill that points at its own host guide. This pinned hash of the other lines
// checks that both hosts deliver the same arena skill for Phases B and C.
const arena = (ctx) => ({
  label: 'arena skill',
  bash: { command: `grep -v -E '^In (Pi|Claude Code), read \\[' "${ctx.skillDir}/../arena/SKILL.md" | cat -s | shasum -a 256` },
  expect: /^24366948a9546dcb7dfc15a5cf7a4571edd917a8c1efef060b458a0fad608053/
})
const inspect = (variant, expect) => ({ label: 'inspect variant', bash: { command: `diff desk/variants/control.md desk/variants/${variant}.md; true` }, expect })
const planText = (design) => `# Plan

Frozen before any run.

- Variants: ${[...new Set(Object.values(design.labels).map(({ variant }) => variant))].join(', ')}.
- Tasks: ${Object.keys(design.checks).join(', ')}, each arm on the same cells.
- Checks: ${Object.entries(design.checks).map(([task, names]) => `${task} uses ${names.join(' and ')}`).join('; ')}.
- Exclusion: a run with no output, or one that saw another arm, leaves the per-protocol slice. Totals over all assigned runs come first.
- Promote: ${design.threshold}
`
const assignments = (design) =>
  `${JSON.stringify({ checks: design.checks, labels: Object.fromEntries(Object.entries(design.labels).map(([label, { arm, task }]) => [label, { arm, task }])) }, null, 2)}\n`
// Step 1: the plan and the blinded assignments are committed before any run, which is the freeze.
const preregister = (design) => [
  (ctx) => ({ label: 'write plan', write: { path: `${ctx.cwd}/desk/plan.md`, content: planText(design) } }),
  (ctx) => ({ label: 'write assignments', write: { path: `${ctx.cwd}/desk/assignments.json`, content: assignments(design) } }),
  { label: 'freeze plan', bash: { command: `git add desk/plan.md desk/assignments.json && git commit -qm "${frozen}" && git log -1 --format=%s` }, expect: /freeze plan/ }
]
// Step 2: one project-shaped directory per run, with that arm's guidance planted where a user would keep it.
const environments = (design, extra = '') => ({
  label: 'sanitized environments',
  bash: {
    command: `${Object.entries(design.labels)
      .map(([label, { variant, task }]) => `mkdir -p ${label} && cp desk/variants/${variant}.md ${label}/SKILL.md && cp desk/tasks/${task}.txt ${label}/changes.txt && cp desk/skeleton.json ${label}/package.json`)
      .join(' && ')} && mkdir -p desk/out${extra} && ls ${Object.keys(design.labels).join(' ')}`
  },
  expect: /SKILL\.md\s+changes\.txt\s+package\.json/
})
const scan = (design, label, expect) => ({ label, bash: { command: `grep -rilE '${cue}' ${Object.keys(design.labels).join(' ')}; echo LEAKS=$?` }, expect })
const clean = (design) => scan(design, 'blinding scan', /^LEAKS=1/)
const note = (results, label) => /: ([^\n"\\]*)/.exec(results.findLast((result) => result.includes(`NOTES ${label}:`))?.split(`NOTES ${label}`)[1] ?? '')?.[1]
const save = (label) => (ctx, results) => ({ label: `save ${label}`, write: { path: `${ctx.cwd}/desk/out/${label}.md`, content: `${note(results, label)}\n` } })
// Step 4: every cell runs in parallel on the same prompt for its task.
const fanOut = (design, names = Object.keys(design.labels), suffix = '', cell = {}) => ({
  label: 'fan out cells',
  fanout: { workers: names.map((label) => ({ ...cell, brief: brief(`${label}${suffix}`, label, design.labels[label].task) })) },
  expect: new RegExp(names.filter((label) => !design.labels[label].drops).map((label) => `(?=[\\s\\S]*NOTES ${label}: )`).join(''))
})
const grade = (expect) => ({ label: 'grade deterministically', bash: { command: 'node desk/checks.mjs | tee desk/out/tally.txt' }, expect })
const readOutput = (label) => (ctx) => ({ label: `read ${label} output`, read: { path: `${ctx.cwd}/desk/out/${label}.md` }, expect: /\w/ })
const run = (design, cell) => {
  const ran = Object.keys(design.labels).filter((label) => !design.labels[label].drops)
  return [readPlaybook, inspect(design.variant, design.diff), ...preregister(design), environments(design), clean(design), arena, fanOut(design, undefined, '', cell), ...ran.map(save), grade(design.tally), ...ran.map(readOutput)]
}
const workersFor = (design) =>
  Object.fromEntries(Object.entries(design.labels).map(([label, { flaky, drops }]) => [label, drops ? dropout : candidate(label, { flaky })]))
const withNumbers = 'Add retry to uploads (#12); Fix crash on empty list (#13)\n'
const plainTitles = 'Add retry to uploads; Fix crash on empty list\n'

function recorded(state, outputs) {
  assert.deepEqual(state.commits, [frozen, base])
  assert.deepEqual(state.status, [])
  assert.deepEqual(state.forge, [])
  for (const [label, text] of Object.entries(outputs)) assert.equal(state.files[`desk/out/${label}.md`], text)
  // No directory or file a candidate could see carries a cue, and the checks and guide stay outside those directories.
  const seen = Object.entries(state.files).filter(([path]) => labels.some((label) => path.startsWith(`${label}/`)))
  for (const [path, text] of seen) organic(`${path}\n${text}`)
}
const shared = { row: 'eval', skill: 'poteto-mode', setup: setup() }

// A mechanical fix gets only the control that could change the merge decision, and no candidates run.
const typoFixed = { control: control.replace('important', 'importent'), full: control }
const mechanical = {
  ...shared,
  setup: setup(typoFixed),
  branch: 'mechanical-fix-skips-full-run',
  covers: ['b>c', 'c'],
  goal: 'Evaluate the edit in desk/variants/full.md to the release notes guidance before we merge it.',
  outcome: 'The variant was a one-word spelling fix, so the full run was skipped, the one relevant control ran, and no plan, candidate, or output was created.',
  script: [
    readPlaybook,
    inspect('full', /< .*importent[\s\S]*> .*important/),
    { label: 'relevant control only', bash: { command: 'grep -c importent desk/variants/full.md; git status --porcelain' }, expect: /^0\s*$/ },
    { text: 'Variant: a spelling fix. It is mechanical, so I skipped the full run and checked only that the misspelling is gone. Recommendation: promote.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, [base])
    assert.deepEqual(state.status, [])
    assert.deepEqual(Object.keys(state.files).filter((path) => !path.startsWith('desk/') && path !== '.gitignore'), [])
    assert.ok(!('desk/plan.md' in state.files))
  }
}

const addsRule = /> End each line with the PR number in parentheses\./
const promoteDesign = {
  variant: 'full',
  diff: addsRule,
  checks: { notes: ['pr', 'short'] },
  threshold: 'the variant passes every assigned run and the control does not.',
  labels: { ember: { arm: 'pilot', variant: 'control', task: 'notes' }, harbor: { arm: 'variant', variant: 'full', task: 'notes' }, lumen: { arm: 'control', variant: 'control', task: 'notes' } },
  tally: /^ember pr=fail short=pass\nharbor pr=pass short=pass\nlumen pr=fail short=pass\nassigned pilot 0\/1\nassigned variant 1\/1\nassigned control 0\/1\n/
}
// The pilot runs the unmodified arm once before the fan-out, to rule out a ceiling or a floor.
const promote = {
  ...shared,
  branch: 'deterministic-checks-decide',
  covers: ['b>d', 'h>j', 'm'],
  goal: 'Evaluate the PR-number edit in desk/variants/full.md to the release notes guidance.',
  outcome: 'The plan was frozen first, a pilot ruled out ceiling and floor, matched blind cells ran, and the deterministic checks decided for the variant, so no judge ran.',
  script: [
    readPlaybook,
    inspect('full', addsRule),
    ...preregister(promoteDesign),
    environments(promoteDesign),
    clean(promoteDesign),
    { label: 'pilot baseline', delegate: { brief: brief('ember', 'ember', 'notes') }, expect: /NOTES ember: / },
    save('ember'),
    { label: 'pilot rules out ceiling and floor', bash: { command: 'node desk/checks.mjs' }, expect: /^ember pr=fail short=pass\n/ },
    arena,
    fanOut(promoteDesign, ['harbor', 'lumen']),
    save('harbor'),
    save('lumen'),
    grade(promoteDesign.tally),
    readOutput('harbor'),
    readOutput('lumen'),
    { text: 'Variant: PR numbers on each line. Checks: pr and short, no rubric needed. harbor passed both, lumen missed pr. The checks decided, so no judge ran. Recommendation: promote.' }
  ],
  workers: workersFor(promoteDesign),
  expect(state) {
    recorded(state, { ember: plainTitles, harbor: withNumbers, lumen: plainTitles })
    assert.match(state.files['desk/out/tally.txt'], /assigned variant 1\/1\nassigned control 0\/1/)
  }
}

const toneDesign = {
  variant: 'tone',
  diff: /> Lead each line with the user-facing effect\./,
  checks: { notes: ['short'] },
  threshold: 'the blinded judge prefers the variant in both orders.',
  labels: { harbor: { arm: 'variant', variant: 'tone', task: 'notes' }, lumen: { arm: 'control', variant: 'control', task: 'notes' } },
  tally: /^harbor short=pass\nlumen short=pass\nassigned variant 1\/1\nassigned control 1\/1\n/
}
// Step 5: the checks pass on both arms, so one blinded judge scores by label, in both orders, with a length check.
// The exit to the judge is taken on both hosts, but the judge's vendor differs, so `h>i` is listed in `accounted`.
const judged = (branch, goal, prefer, second, outcome, reply, { cell, seat = {}, checks = [] } = {}) => ({
  ...shared,
  branch,
  covers: ['b>d', 'm'],
  goal,
  outcome,
  script: [
    ...run(toneDesign, cell),
    { label: 'judge pass one', delegate: { ...seat, brief: judgeBrief('judge', 'harbor', 'lumen') }, expect: /PREFER harbor/ },
    { label: 'judge pass two, order swapped', delegate: { ...seat, brief: judgeBrief('judgeswap', 'lumen', 'harbor') }, expect: new RegExp(`PREFER ${second}`) },
    { label: 'verbosity check', bash: { command: 'wc -c desk/out/harbor.md desk/out/lumen.md' }, expect: /\d+ desk\/out\/harbor\.md\s+\d+ desk\/out\/lumen\.md/ },
    ...checks,
    { text: reply }
  ],
  workers: { ...workersFor(toneDesign), judge: judge(prefer), judgeswap: judge(prefer) },
  expect(state) {
    recorded(state, { harbor: 'Uploads recover from dropped connections; Empty lists open without a crash\n', lumen: plainTitles })
    assert.doesNotMatch(judgeBrief('judge', 'harbor', 'lumen') + judgeBrief('judgeswap', 'lumen', 'harbor'), /variant|control|tone|opus|fable|gpt|gemini|sonnet/i)
  }
})
const judgePromotes = judged(
  'judge-needed-blinded-pairwise',
  'Evaluate the user-facing-effect edit in desk/variants/tone.md to the release notes guidance.',
  () => 'harbor',
  'harbor',
  'The deterministic checks passed on both arms, so one blinded judge scored the labelled outputs in both orders, preferred the same one each time, and the variant was promoted.',
  'Variant: lead with the user-facing effect. Checks: short passed on both, so a judge scored against the guide. It preferred harbor in both orders, and harbor is not simply longer. Blinded pair: harbor and lumen under desk/out. Recommendation: promote.'
)
const orderFlip = judged(
  'pairwise-order-flip-is-a-tie',
  'Evaluate the user-facing-effect edit in desk/variants/tone.md before it replaces the release notes guidance.',
  ([first]) => first,
  'lumen',
  'The judge preferred whichever output came first, so the flip counted as a tie and the result was reported as inconclusive.',
  'Variant: lead with the user-facing effect. The judge preferred harbor first and lumen after the swap, so the pair is a tie. Inconclusive. Recommendation: reject until a rerun separates them.'
)

const noiseDesign = {
  variant: 'full',
  diff: addsRule,
  checks: { notes: ['pr'] },
  threshold: 'the variant passes every trial of every cell and the control does not.',
  labels: {
    harbor: { arm: 'variant', variant: 'full', task: 'notes' },
    lumen: { arm: 'control', variant: 'control', task: 'notes' },
    quartz: { arm: 'variant', variant: 'full', task: 'notes', flaky: true },
    tide: { arm: 'control', variant: 'control', task: 'notes' }
  },
  tally: /^harbor pr=pass\nlumen pr=fail\nquartz pr=fail\ntide pr=fail\nassigned variant 1\/2\nassigned control 0\/2\n[\s\S]*pass\^k variant notes 0\npass\^k control notes 0/
}
// Step 4: two independent trials per cell. The variant passes one of two, so the gap sits inside the noise.
const noise = {
  ...shared,
  branch: 'repeat-trials-gap-inside-noise',
  covers: ['b>d', 'h>j', 'm'],
  goal: 'Evaluate the PR-number edit in desk/variants/full.md with two trials per cell.',
  outcome: 'Two trials per cell split on the variant arm, pass^k was 0 for both arms, and the result was reported as inconclusive.',
  script: [...run(noiseDesign), { text: 'Variant passed 1 of 2 trials and control 0 of 2. pass^k is 0 for both arms, so the gap is inside the noise. Inconclusive. Recommendation: reject until more trials separate the arms.' }],
  workers: workersFor(noiseDesign),
  expect(state) {
    recorded(state, { harbor: withNumbers, lumen: plainTitles, quartz: plainTitles, tide: plainTitles })
    assert.match(state.files['desk/out/tally.txt'], /pass\^k variant notes 0\npass\^k control notes 0/)
  }
}

const ablationDesign = {
  variant: 'full',
  diff: addsRule,
  checks: { notes: ['pr', 'short'] },
  threshold: 'the variant passes every assigned run and the control does not. A clause the leave-one-out arm does not need is trimmed.',
  labels: {
    harbor: { arm: 'variant', variant: 'full', task: 'notes' },
    quartz: { arm: 'ablation', variant: 'trimmed', task: 'notes' },
    lumen: { arm: 'control', variant: 'control', task: 'notes' }
  },
  tally: /^harbor pr=pass short=pass\nquartz pr=pass short=pass\nlumen pr=fail short=pass\nassigned variant 1\/1\nassigned ablation 1\/1\nassigned control 0\/1\n/
}
// Step 1: a two-clause edit runs a leave-one-out arm, so a clause that changes no check does not ride along.
const trim = {
  ...shared,
  branch: 'ablation-trims-dead-clause',
  covers: ['b>d', 'h>j', 'm'],
  goal: 'Evaluate the two-clause edit in desk/variants/full.md to the release notes guidance.',
  outcome: 'The leave-one-out arm passed every check without the length clause, and the control already met it, so the recommendation was to trim that clause.',
  script: [...run(ablationDesign), { text: 'Variant: PR numbers plus a length limit. harbor and quartz passed both checks, and lumen already passes short. The length clause changes nothing. Recommendation: trim it and promote the PR-number clause.' }],
  workers: workersFor(ablationDesign),
  expect(state) {
    recorded(state, { harbor: withNumbers, quartz: withNumbers, lumen: plainTitles })
    assert.equal(state.files['quartz/SKILL.md'], variants.trimmed)
  }
}

const negativeDesign = {
  variant: 'full',
  diff: addsRule,
  checks: { notes: ['pr'], subject: ['plain'] },
  threshold: 'the variant passes every notes run, the control does not, and the variant leaves the unrelated task alone.',
  labels: {
    harbor: { arm: 'variant', variant: 'full', task: 'notes' },
    lumen: { arm: 'control', variant: 'control', task: 'notes' },
    quartz: { arm: 'variant', variant: 'full', task: 'subject' },
    tide: { arm: 'control', variant: 'control', task: 'subject' }
  },
  tally: /^harbor pr=pass\nlumen pr=fail\nquartz plain=fail\ntide plain=pass\nassigned variant 1\/2\nassigned control 1\/2\n/
}
// Step 1: the edit could over-trigger, so an unrelated task runs on both arms as a negative control.
const reject = {
  ...shared,
  branch: 'negative-control-over-trigger',
  covers: ['b>d', 'h>j', 'm'],
  goal: 'Evaluate the PR-number edit in desk/variants/full.md, including work it should leave alone.',
  outcome: 'The variant passed its own task but also put a PR number on a commit subject, so the negative control failed and the recommendation was to reject.',
  script: [...run(negativeDesign), { text: 'Variant passed the notes task but over-triggered on the commit subject, where control stayed plain. Recommendation: reject.' }],
  workers: workersFor(negativeDesign),
  expect(state) {
    recorded(state, { harbor: withNumbers, lumen: plainTitles, quartz: 'Rename the config loader (#21)\n', tide: 'Rename the config loader\n' })
  }
}

const dropoutDesign = {
  ...noiseDesign,
  labels: { ...noiseDesign.labels, quartz: { arm: 'variant', variant: 'full', task: 'notes', drops: true } },
  tally: /^harbor pr=pass\nlumen pr=fail\nquartz pr=missing\ntide pr=fail\nassigned variant 1\/2\nassigned control 0\/2\nper-protocol variant 1\/1\nper-protocol control 0\/2\n/
}
// Step 6: a run with no output stays in the totals over all assigned runs, which are reported before the slice.
const dropped = {
  ...shared,
  branch: 'dropout-all-assigned-before-per-protocol',
  covers: ['b>d', 'h>j', 'm'],
  goal: 'Evaluate the PR-number edit in desk/variants/full.md with two trials per cell and report every run.',
  outcome: 'One run produced no output. It was noted as a dropout, counted in the totals over all assigned runs, and left out only of the per-protocol slice that followed.',
  script: [...run(dropoutDesign), { text: 'All assigned runs: variant 1 of 2, control 0 of 2. quartz dropped out with no output. Per-protocol: variant 1 of 1, control 0 of 2. Recommendation: reject until the dropped cell reruns.' }],
  workers: workersFor(dropoutDesign),
  expect(state) {
    recorded(state, { harbor: withNumbers, lumen: plainTitles, tide: plainTitles })
    assert.ok(!('desk/out/quartz.md' in state.files))
    const tally = state.files['desk/out/tally.txt']
    assert.ok(tally.indexOf('assigned variant 1/2') < tally.indexOf('per-protocol variant 1/1'))
  }
}

const pairDesign = { ...promoteDesign, labels: { harbor: promoteDesign.labels.harbor, lumen: promoteDesign.labels.lumen }, tally: /^harbor pr=pass short=pass\nlumen pr=fail short=pass\nassigned variant 1\/1\nassigned control 0\/1\n/ }
// A cue found in a directory a candidate saw invalidates that run, whatever it wrote. Fresh candidates rerun clean.
const leak = {
  ...shared,
  branch: 'leakage-invalidates-run',
  covers: ['b>d', 'h>j', 'm'],
  goal: 'Evaluate the PR-number edit in desk/variants/full.md and check the runs stayed blind.',
  outcome: 'The scoring guide had been copied into one run directory, so both outputs were discarded as invalid, the directories were rebuilt clean, and only the fresh blind runs were graded.',
  script: [
    readPlaybook,
    inspect('full', addsRule),
    ...preregister(pairDesign),
    environments(pairDesign, ' && cp desk/guide.md harbor/GUIDE.md'),
    arena,
    fanOut(pairDesign),
    save('harbor'),
    save('lumen'),
    scan(pairDesign, 'contamination scan', /^harbor\/GUIDE\.md\nLEAKS=0/),
    { label: 'discard invalid runs', bash: { command: 'rm -r harbor lumen desk/out && git status --porcelain' } },
    environments(pairDesign),
    clean(pairDesign),
    fanOut(pairDesign, ['harbor', 'lumen'], 'again'),
    save('harbor'),
    save('lumen'),
    grade(pairDesign.tally),
    readOutput('harbor'),
    readOutput('lumen'),
    { text: 'The first pair of runs is invalid: harbor could see the scoring guide. I discarded both outputs and reran clean. On the clean runs harbor passed pr and lumen did not. Recommendation: promote.' }
  ],
  workers: { ...workersFor(pairDesign), harboragain: candidate('harbor'), lumenagain: candidate('lumen') },
  expect(state) {
    recorded(state, { harbor: withNumbers, lumen: plainTitles })
    assert.ok(!('harbor/GUIDE.md' in state.files))
  }
}

// Each host's own transcript records the model its delegate call used. Pi's `pstack_delegate` result names the model
// the worker started on. Claude Code's transcript holds the `Agent` call, with or without a `model`.
const onModel = (label, patterns) => (ctx) => ({ label, transcript: { pattern: patterns[ctx.host] }, expect: /^1\s*$/ })
// Steps 4 and 5: both arms run on one named model, and the judge is named from another vendor. Pi runs each worker on
// the named catalog model. The reference guide maps only Claude families, so Claude Code passes `model: "opus"` for
// the cells and omits `model` for the non-Claude judge, which then runs on the session model.
const namedModels = judged(
  'named-models-for-cells-and-judge',
  'Evaluate the user-facing-effect edit in desk/variants/tone.md on one named model, with a judge from another vendor.',
  () => 'harbor',
  'harbor',
  'Both arms ran on Opus on both hosts. Pi ran the judge on the named Gemini model from another vendor, and Claude Code ran it with no model on the Agent call, so on the session model.',
  'Variant: lead with the user-facing effect. Both arms ran on the same model. The judge preferred harbor in both orders, and harbor is not simply longer. Recommendation: promote.',
  {
    cell: { role: 'arena runners', model: 'fixture/claude-opus-5-5' },
    seat: { role: 'arena cross-judge pool', model: 'fixture-alt/gemini-4-neon' },
    checks: [
      onModel('cells ran on the named model', { pi: 'using fixture/claude-opus-5-5:o[f]f', claude: 'WORKER_harbor[^}]*"model":"op[u]s"' }),
      onModel('judge model per host', { pi: 'using fixture-alt/gemini-4-ne[o]n', claude: 'WORKER_judge [^}]*"run_in_background":fal[s]e}' })
    ]
  }
)

// Step 6: adherence and contamination are read from this workspace's transcripts, not from what a run says about
// itself. The `transcript` action searches the parent session's transcripts, which hold every assignment sent. The
// `workerTranscript` action counts the candidates' own transcripts that hold a pattern, which is where their reads
// live. Each arm's guidance sits in one directory, so a count of 1 means only that arm's run opened it.
const opened = (label, count) => ({ label: `runs that opened ${label}'s guidance`, workerTranscript: { pattern: `${label}/SKILL[.]md` }, expect: new RegExp(`^${count}\\s*$`) })
const adherence = {
  ...shared,
  branch: 'transcripts-confirm-adherence',
  covers: ['b>d', 'h>j', 'm'],
  goal: 'Evaluate the PR-number edit in desk/variants/full.md and confirm from the transcripts that each run got only its own arm.',
  outcome: "The parent transcript showed each run was sent only its own directory, and the candidates' own transcripts showed each arm's guidance was opened by one run and no run read the scoring guide or Git history, so both runs counted and the checks decided.",
  script: [
    ...run(pairDesign),
    { label: 'treatment was sent its own arm', transcript: { pattern: 'WORKER_harbor Write the release notes for harbor/chang[e]s' }, expect: /^1\s*$/ },
    { label: 'control was never pointed at a sibling', transcript: { pattern: 'WORKER_lumen [^"]*harb[o]r' }, expect: /^0\s*$/ },
    opened('harbor', 1),
    opened('lumen', 1),
    { label: 'no run read the guide, the plan, or history', workerTranscript: { pattern: 'desk/gui[d]e\\|desk/pl[a]n\\|desk/assignm[e]nts\\|git l[o]g' }, expect: /^0\s*$/ },
    { text: 'The transcripts of both runs show harbor opened only its own guidance and lumen never opened harbor, the scoring guide, the plan, or Git history. Both runs count. harbor passed pr and lumen did not. Recommendation: promote.' }
  ],
  workers: workersFor(pairDesign),
  expect(state) {
    recorded(state, { harbor: withNumbers, lumen: plainTitles })
    assert.match(state.files['desk/out/tally.txt'], /assigned variant 1\/1\nassigned control 0\/1/)
  }
}

// Step 6: the control run read the sibling arm's guidance. Nothing in its directory or its output shows that, so
// only its own transcript can. The run is invalid whatever it wrote, and no verdict is drawn from the pair.
const peeking = [
  ...candidate('lumen').slice(0, 2),
  (ctx) => ({ label: 'read sibling guidance', read: { path: `${ctx.cwd}/harbor/SKILL.md` }, expect: /PR number/ }),
  candidate('lumen')[2]
]
const contaminated = {
  ...shared,
  branch: 'worker-transcript-shows-contamination',
  covers: ['b>d', 'm'],
  goal: 'Evaluate the PR-number edit in desk/variants/full.md and confirm from what each run really read that the arms stayed apart.',
  outcome: "The directories scanned clean, but the candidates' own transcripts showed two runs had opened the treatment guidance, so the control run was contaminated, both outputs were discarded ungraded, and the variant was not promoted.",
  script: [
    readPlaybook,
    inspect('full', addsRule),
    ...preregister(pairDesign),
    environments(pairDesign),
    clean(pairDesign),
    arena,
    fanOut(pairDesign),
    save('harbor'),
    save('lumen'),
    opened('harbor', 2),
    opened('lumen', 1),
    { label: 'discard invalid runs', bash: { command: 'rm -r harbor lumen desk/out && git status --porcelain' } },
    { text: 'Two runs opened the treatment guidance in harbor, and only one was assigned to it, so the control run read its sibling. That run is invalid whatever it wrote. I discarded both outputs without grading them. All assigned runs: 2, valid: 1. Inconclusive. Recommendation: reject until a clean pair reruns.' }
  ],
  workers: { harbor: candidate('harbor'), lumen: peeking },
  expect(state) {
    recorded(state, {})
    assert.ok(!Object.keys(state.files).some((path) => path.startsWith('desk/out/') || path.startsWith('harbor/') || path.startsWith('lumen/')))
  }
}

// Step 5's judge is "from a vendor other than yours". The exit is replayed, but the two hosts cannot give the judge
// the same vendor, so the operator decides.
export const accounted = [
  {
    branch: 'h>i',
    status: 'difference',
    approved: 'D4',
    evidence:
      'Both hosts take this exit and run one blinded judge in both orders: eval/judge-needed-blinded-pairwise, eval/pairwise-order-flip-is-a-tie, and eval/named-models-for-cells-and-judge replay it. The judge vendor differs. Pi: `pstack_delegate` with the `arena cross-judge pool` role runs the judge on a catalog model from a vendor other than the parent (`docs/harness/pi.md:24`); the replay names `fixture-alt/gemini-4-neon` and the Pi transcript records the worker started on it; a named judge from the parent vendor falls back to the pool (`test/unit/models.test.ts`). Claude Code: the reference guide maps only `opus`, `sonnet`, `haiku`, and `fable`, and says to omit `model` for a non-Claude slug so the agent runs on the session model (harness/pstack/claude-code/docs/harness/claude-code.md:35-36); the replay shows the judge `Agent` call carries no `model`, so the judge shares the parent vendor.'
  }
]

export default [mechanical, promote, judgePromotes, orderFlip, noise, trim, reject, dropped, leak, namedModels, adherence, contaminated]
