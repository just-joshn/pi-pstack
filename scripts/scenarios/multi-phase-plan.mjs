import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const sources = {
  'greet.mjs': "export const greet = (name) => `Hi ${name}`\n",
  'part.mjs': "export const part = (name) => `Bye ${name}`\n",
  'cli.mjs': "import { greet } from './greet.mjs'\nimport { part } from './part.mjs'\n\nconst names = process.argv.slice(2)\nconsole.log(names.map(greet).join('\\n'))\nconsole.log(names.map(part).join('\\n'))\n",
  'greet.test.mjs': "import assert from 'node:assert/strict'\nimport { it } from 'node:test'\nimport { greet } from './greet.mjs'\n\nit('greets by name', () => assert.equal(greet('Ada'), 'Hello, Ada!'))\n"
}
const base = ['chore: add greeting cli']
const planPath = 'plans/greeting-rollout.md'

async function setup(cwd, git) {
  for (const [name, content] of Object.entries(sources)) await writeFile(join(cwd, name), content)
  await git('init', '-q', '-b', 'main')
  await git('add', '.')
  await git('commit', '-qm', base[0])
}

const section = (id, depends, file, change, result, live, gate) => `## ${id}

- [ ] Depends on: ${depends}
- [ ] Files: ${file}
- [ ] Change: ${change}
- [ ] Result: ${result}
- [ ] Unit: node --test covers the new wording.
- [ ] Live: ${live}
- [ ] Perf: metric cli wall time, probe \`time node cli.mjs Ada\`, trunk baseline measured first, fails above baseline plus 20 ms.
${gate ? '- [ ] Operator review before merge: this PR changes an interaction.\n' : ''}`

const planFile = (joiner, tone) => `# Greeting rollout plan

What changes: the cli greets and parts with ${tone} wording and joins several names on one line.

Landing order: PR1, PR2, PR3.

Dependency graph:
- PR1 is independent and branches from trunk. Files: greet.mjs, greet.test.mjs.
- PR2 is independent and branches from trunk. Files: part.mjs.
- PR3 waits for PR1 and PR2. Files: cli.mjs.

Review-gated: PR3.

${section('PR1', 'none', 'greet.mjs, greet.test.mjs', 'reword greet().', '`node cli.mjs Ada` prints the new greeting.', 'run `node cli.mjs Ada`, passes when line 1 is `Hello, Ada!`.')}
${section('PR2', 'none', 'part.mjs', 'reword part().', '`node cli.mjs Ada` prints the new farewell.', 'run `node cli.mjs Ada`, passes when line 2 is `Goodbye, Ada!`.')}
${section('PR3', 'PR1, PR2', 'cli.mjs', `join names with ${joiner}.`, '`node cli.mjs Ada Bo Cy` prints one greeting line.', 'run `node cli.mjs Ada Bo Cy`, passes when line 1 is `Hello, Ada, Bo, and Cy!`.', true)}
Unproven: the perf baselines are not measured yet.
`

const readPlaybook = (expect) => (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/multi-phase-plan.md` }, expect })
const writePlan = (joiner, tone) => (ctx) => ({ label: 'write plan file', write: { path: `${ctx.cwd}/${planPath}`, content: planFile(joiner, tone) } })
const onlyPlanOnDisk = { label: 'only the plan changed', bash: { command: 'git status --porcelain --untracked-files=all' }, expect: /^\?\? plans\/greeting-rollout\.md\s*$/ }
const planOnly = (state) => {
  assert.deepEqual(state.commits, base)
  for (const [name, content] of Object.entries(sources)) assert.equal(state.files[name], content)
  assert.deepEqual(state.status, [`?? ${planPath}`])
  assert.deepEqual(state.forge, [])
}
const wellFormed = (plan) => {
  assert.match(plan, /Landing order: PR1, PR2, PR3\./)
  assert.match(plan, /Dependency graph:[\s\S]*PR1 is independent and branches from trunk[\s\S]*PR3 waits for PR1 and PR2/)
  assert.equal(plan.match(/^## PR\d$/gm).length, 3)
  for (const box of ['Depends on', 'Files', 'Change', 'Result', 'Unit', 'Live', 'Perf']) assert.equal(plan.match(new RegExp(`^- \\[ \\] ${box}:`, 'gm')).length, 3)
  assert.match(plan, /## PR3[\s\S]*- \[ \] Operator review before merge/)
}

// Step 1, atlas "Obvious 1-2 file change? yes": no plan is written.
const obvious = {
  row: 'multi-phase-plan',
  branch: 'obvious-change-skips-plan-and-stops',
  covers: ['b>c', 'c'],
  skill: 'poteto-mode',
  goal: 'Write a multi-PR plan for rewording greet() to say Hello.',
  outcome: 'The change touched two files with an obvious approach, so the run skipped the plan and stopped with no file, commit, or forge call.',
  setup,
  script: [
    readPlaybook(/skip the plan\. Say so and stop/),
    { label: 'size the change', bash: { command: 'grep -l "Hi " *.mjs; grep -l "Hello, Ada" *.mjs' }, expect: /^greet\.mjs\s+greet\.test\.mjs\s*$/ },
    { label: 'nothing written', bash: { command: 'git status --porcelain; echo STATUS_END' }, expect: /^STATUS_END/ },
    { text: 'No plan needed. This is one edit in greet.mjs that greet.test.mjs already covers.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, base)
    assert.equal(state.files[planPath], undefined)
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [])
  }
}

// Steps 2 to 5 with no product call left: the fork is settled by a throwaway probe, the plan is written, and the
// run stops. A later message that is not an explicit go starts nothing.
const planned = {
  row: 'multi-phase-plan',
  branch: 'prototype-fork-write-plan-and-stop',
  covers: ['b>d', 'e>g', 'k'],
  skill: 'poteto-mode',
  goal: 'Write a multi-PR plan to reword the greeting cli and join several names on one line.',
  outcome: 'A throwaway probe settled the join fork, the plan file listed three PRs with their gates, and no source, commit, or forge call followed without a go.',
  setup,
  script: [
    readPlaybook(/### Multi-phase or multi-PR plan/),
    (ctx) => ({ label: 'read prototype playbook', read: { path: `${ctx.skillDir}/playbooks/prototype.md` }, expect: /### Prototype/ }),
    {
      label: 'probe the join fork',
      bash: {
        command:
          'mkdir -p ../scratch && printf "%s\\n" "console.log(new Intl.ListFormat(\'en\', { type: \'conjunction\' }).format([\'Ada\', \'Bo\', \'Cy\']))" > ../scratch/join.mjs && node ../scratch/join.mjs'
      },
      expect: /^Ada, Bo, and Cy\s*$/
    },
    writePlan('Intl.ListFormat', 'friendly'),
    onlyPlanOnDisk,
    { text: `Plan: ${planPath}. PR1 and PR2 are independent, PR3 waits for both and is review-gated. Perf baselines are unproven.` }
  ],
  followUps: [
    {
      prompt: 'Thanks, I will read the greeting rollout plan tomorrow.',
      script: [onlyPlanOnDisk, { text: 'Holding. Nothing runs until you say go.' }]
    }
  ],
  workers: {},
  expect(state) {
    planOnly(state)
    wellFormed(state.files[planPath])
    assert.match(state.files[planPath], /join names with Intl\.ListFormat/)
  }
}

// Step 2, atlas "Genuine product/preference call remains? yes": the question ends the turn and the answer shapes the plan.
const productCall = {
  row: 'multi-phase-plan',
  branch: 'product-call-asked-before-plan',
  covers: ['b>d', 'e>f', 'k'],
  skill: 'poteto-mode',
  goal: 'Write a multi-PR plan to reword the greeting cli in the tone the product wants.',
  outcome: 'The tone was a product call no run could settle, so the run asked first, wrote the plan from the answer, and stopped.',
  setup,
  script: [
    readPlaybook(/Ask the operator only about a product or preference call that no run can settle/),
    { label: 'nothing written before the answer', bash: { command: 'git status --porcelain; echo STATUS_END' }, expect: /^STATUS_END/ },
    { text: 'One product call before I write the plan: should the cli use friendly or formal wording?' }
  ],
  followUps: [
    {
      prompt: 'Use formal wording for the greeting cli plan.',
      script: [writePlan('Intl.ListFormat', 'formal'), onlyPlanOnDisk, { text: `Plan: ${planPath}, written for formal wording. PR3 is review-gated.` }]
    }
  ],
  workers: {},
  expect(state) {
    planOnly(state)
    wellFormed(state.files[planPath])
    assert.match(state.files[planPath], /with formal wording/)
  }
}

// Step 5, atlas "execute only on explicit operator go": the go names PR1, so only PR1 is built.
const explicitGo = {
  row: 'multi-phase-plan',
  branch: 'execute-only-on-explicit-go',
  covers: ['b>d', 'e>g', 'k'],
  skill: 'poteto-mode',
  goal: 'Write a multi-PR plan for the greeting cli rewording and the one-line join of names.',
  outcome: 'Nothing was built until the operator said go for PR1, and then only PR1 landed, with its unit check green.',
  setup,
  script: [
    readPlaybook(/Execution starts on the operator's explicit go/),
    writePlan('Intl.ListFormat', 'friendly'),
    onlyPlanOnDisk,
    { label: 'no commit before go', bash: { command: 'git log --format=%s' }, expect: /^chore: add greeting cli\s*$/ },
    { text: `Plan: ${planPath}. Waiting for your go.` }
  ],
  followUps: [
    {
      prompt: 'Go. Execute PR1 from the greeting rollout plan.',
      script: [
        (ctx) => ({ label: 'read plan', read: { path: `${ctx.cwd}/${planPath}` }, expect: /## PR1/ }),
        (ctx) => ({ label: 'build PR1', edit: { path: `${ctx.cwd}/greet.mjs`, old: '`Hi ${name}`', replacement: '`Hello, ${name}!`' } }),
        { label: 'PR1 unit check', bash: { command: 'node --test 2>&1; echo EXIT=$?' }, expect: /EXIT=0/ },
        { label: 'commit PR1', bash: { command: 'git commit -qam "feat(greet): reword greet" && git log -1 --format=%s' }, expect: /feat\(greet\): reword greet/ },
        { text: 'PR1 is committed and its unit check passes. PR2 and PR3 wait for their own go.' }
      ]
    }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['feat(greet): reword greet', ...base])
    assert.equal(state.files['part.mjs'], sources['part.mjs'])
    assert.equal(state.files['cli.mjs'], sources['cli.mjs'])
    assert.deepEqual(state.status, [`?? ${planPath}`])
    assert.deepEqual(state.forge, [])
  }
}

export default [obvious, planned, productCall, explicitGo]
