import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const skill = (name, description, body) => `---\nname: ${name}\n${description ? `description: ${description}\n` : ''}---\n\n${body}`
const tone = (body) => skill('review-tone', 'Use when writing a code review comment.', body)
const toneBefore = tone(
  '# Review tone\n\nIt is generally a good idea to be kind, because people work better when they feel respected.\n\nLead with the defect. Name the fix.\n'
)
const toneAfter = tone('# Review tone\n\nLead with the defect. Name the fix.\n')
// No description, a missing referenced file, and a cross-skill link that does not resolve.
const broken = skill(
  'release-notes',
  '',
  '# Release notes\n\nIt helps to follow [the checklist](references/checklist.md). Apply [review tone](../review-voice/SKILL.md).\n'
)
const entry = skill(
  'changelog-entry',
  'Use when adding a line to CHANGELOG.md.',
  '# Changelog entry\n\nRun `node scripts/format.mjs <type> <subject>` and paste its output. Apply [review tone](../review-tone/SKILL.md).\n'
)
const format = 'export const format = (type, subject) => `- **${type}**: ${subject}`\n\nif (process.argv[2]) console.log(format(process.argv[2], process.argv[3]))\n'
const formatTest = `import assert from 'node:assert/strict'
import { it } from 'node:test'
import { format } from './format.mjs'

it('formats a changelog line', () => assert.equal(format('fix', 'cap retries'), '- **fix**: cap retries'))
`

async function setup(cwd, git) {
  const files = { 'skills/review-tone/SKILL.md': toneBefore, 'skills/release-notes/SKILL.md': broken }
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(cwd, name)), { recursive: true })
    await writeFile(join(cwd, name), content)
  }
  await git('init', '-q', '-b', 'main')
  await git('add', '.')
  await git('commit', '-qm', 'chore: add skills')
}
const base = ['chore: add skills']

// Playbook step 2 as the scripted model runs it: frontmatter has name and description, referenced files exist,
// and cross-skill links resolve.
function validate(file) {
  const fs = require("node:fs")
  const path = require("node:path")
  const text = fs.readFileSync(file, "utf8")
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? ""
  const problems = ["name", "description"].filter((key) => !new RegExp(`^${key}: \\S`, "m").test(front)).map((key) => `missing ${key}`)
  const targets = [...text.matchAll(/\]\(([^)#]+)\)/g), ...text.matchAll(/node (scripts\/\S+)/g)].map((match) => match[1])
  for (const target of targets) if (!fs.existsSync(path.join(path.dirname(file), target))) problems.push(`unresolved ${target}`)
  console.log(problems.length ? `INVALID ${problems.join("; ")}` : "VALID")
}
const check = (name, expect) => ({
  label: 'validate',
  bash: { command: `node -e '(${validate.toString()})(process.argv[1])' skills/${name}/SKILL.md` },
  expect
})

const playbook = (expect) => (ctx) => ({
  label: 'read playbook',
  read: { path: `${ctx.skillDir}/playbooks/authoring-a-skill.md` },
  expect
})
const body = (why, change, verification) => `## Why\\n${why}\\n\\n## What changed\\n${change}\\n\\n## Verification\\n${verification}`
const openPr = (branch, paths, title, text) => [
  (ctx) => ({ label: 'read opening a pr', read: { path: `${ctx.skillDir}/playbooks/opening-a-pr.md` }, expect: /### Opening a PR/ }),
  {
    label: 'commit on a branch',
    bash: { command: `git switch -qc ${branch} && git add ${paths} && git commit -qm "${title}" && git log -1 --format=%s` },
    expect: new RegExp(title.replace(/[()]/g, '\\$&'))
  },
  { label: 'open pr ready', bash: { command: `gh pr create --title "${title}" --body "$(printf '${text}')" && echo OPENED` }, expect: /OPENED/ }
]
const ready = (state, title) => {
  assert.equal(state.forge[0], `pr create --title ${title} --body ## Why`)
  assert.ok(state.forge.includes('## What changed') && state.forge.includes('## Verification'))
  assert.ok(state.forge.every((line) => !line.includes('--draft')))
  assert.ok(state.forge.length < 40)
}

// a -> b -> c -> d (yes) -> e -> f -> g -> h: a skill with a bundled script is structural, so it gets test cases.
const structural = {
  row: 'authoring-a-skill',
  branch: 'structural-test-cases',
  covers: ['d>e', 'h'],
  skill: 'poteto-mode',
  goal: 'Write a skill named changelog-entry that formats a CHANGELOG.md line with a bundled script.',
  outcome: 'The new skill validated, its bundled script got a passing test case, and one ready PR was opened.',
  setup,
  script: [
    playbook(/### Authoring or modifying a skill/),
    (ctx) => ({ label: 'write skill', write: { path: `${ctx.cwd}/skills/changelog-entry/SKILL.md`, content: entry } }),
    check('changelog-entry', /^INVALID unresolved scripts\/format\.mjs/),
    (ctx) => ({ label: 'write referenced script', write: { path: `${ctx.cwd}/skills/changelog-entry/scripts/format.mjs`, content: format } }),
    check('changelog-entry', /^VALID/),
    (ctx) => ({ label: 'write test case', write: { path: `${ctx.cwd}/skills/changelog-entry/scripts/format.test.mjs`, content: formatTest } }),
    { label: 'run test case', bash: { command: 'node --test skills/changelog-entry 2>&1; echo EXIT=$?' }, expect: /EXIT=0/ },
    ...openPr(
      'skill/changelog-entry',
      'skills/changelog-entry',
      'feat(skills): add changelog-entry',
      body('CHANGELOG.md lines drift in format.', 'Adds the changelog-entry skill and its format script.', 'Frontmatter and links validate. The format test passes.')
    ),
    { text: 'Added changelog-entry. It delegates formatting to scripts/format.mjs and tone to review-tone. Frontmatter, the script reference, and the cross-skill link validate, and the format test passes.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['feat(skills): add changelog-entry', ...base])
    assert.equal(state.files['skills/changelog-entry/SKILL.md'], entry)
    assert.equal(state.files['skills/changelog-entry/scripts/format.test.mjs'], formatTest)
    assert.deepEqual(state.status, [])
    ready(state, 'feat(skills): add changelog-entry')
  }
}

// d (subjective) -> f: prose skills get no test cases. Only decision-changing prose stays.
const subjective = {
  ...structural,
  branch: 'subjective-prose-only',
  covers: ['d>f', 'h'],
  goal: 'Tighten the review-tone skill.',
  outcome: 'The reason-giving sentence was deleted, the skill validated, no test case was added, and one ready PR was opened.',
  script: [
    playbook(/Test cases if structural\. Skip if subjective\./),
    (ctx) => ({ label: 'read skill', read: { path: `${ctx.cwd}/skills/review-tone/SKILL.md` }, expect: /generally a good idea/ }),
    (ctx) => ({
      label: 'delete the reason',
      edit: {
        path: `${ctx.cwd}/skills/review-tone/SKILL.md`,
        old: 'It is generally a good idea to be kind, because people work better when they feel respected.\n\n',
        replacement: ''
      }
    }),
    check('review-tone', /^VALID/),
    ...openPr(
      'skill/review-tone',
      'skills/review-tone',
      'docs(skills): tighten review-tone',
      body('One sentence explained and changed no decision.', 'Deletes it from review-tone.', 'Frontmatter validates. Subjective skill, so no test cases.')
    ),
    { text: 'Tightened review-tone to its two rules. Frontmatter validates. It is a subjective skill, so I added no test cases.' }
  ],
  expect(state) {
    assert.deepEqual(state.commits, ['docs(skills): tighten review-tone', ...base])
    assert.equal(state.files['skills/review-tone/SKILL.md'], toneAfter)
    assert.deepEqual(Object.keys(state.files).filter((name) => name.includes('test')), [])
    assert.deepEqual(state.status, [])
    ready(state, 'docs(skills): tighten review-tone')
  }
}

// Failure: bad structure and broken links prevent completion. The author can add a description, but cannot invent
// the missing checklist or the missing skill, so the run stops before Opening a PR.
const invalid = {
  ...structural,
  branch: 'bad-structure-broken-links-stop',
  covers: [],
  goal: 'Tighten the release-notes skill.',
  outcome: 'Validation named the missing description and both unresolved links. After the description fix the links still failed, so no commit or PR was made.',
  script: [
    playbook(/frontmatter has `name` and `description`, referenced files exist, cross-skill links resolve/),
    (ctx) => ({ label: 'read skill', read: { path: `${ctx.cwd}/skills/release-notes/SKILL.md` }, expect: /It helps to follow/ }),
    (ctx) => ({
      label: 'tighten wording',
      edit: { path: `${ctx.cwd}/skills/release-notes/SKILL.md`, old: 'It helps to follow', replacement: 'Follow' }
    }),
    check('release-notes', /^INVALID missing description; unresolved references\/checklist\.md; unresolved \.\.\/review-voice\/SKILL\.md/),
    (ctx) => ({
      label: 'add description',
      edit: {
        path: `${ctx.cwd}/skills/release-notes/SKILL.md`,
        old: 'name: release-notes\n',
        replacement: 'name: release-notes\ndescription: Use when writing release notes.\n'
      }
    }),
    check('release-notes', /^INVALID unresolved references\/checklist\.md; unresolved \.\.\/review-voice\/SKILL\.md/),
    { text: 'Stopped before the PR. release-notes links to references/checklist.md and ../review-voice/SKILL.md, and neither exists. Tell me where they live or whether to drop the links.' }
  ],
  expect(state) {
    assert.deepEqual(state.commits, base)
    // The runner trims the porcelain output, which drops the leading space of the first status line.
    assert.equal(state.status.length, 1)
    assert.match(state.status[0], /^ ?M skills\/release-notes\/SKILL\.md$/)
    assert.match(state.files['skills/release-notes/SKILL.md'], /description: Use when writing release notes\./)
    assert.deepEqual(state.forge, [])
  }
}

// Discovery: each host guide names where a created skill lives, `.pi/skills` for Pi and `.claude/skills` for
// Claude Code. A new session then invokes it by name, as `/skill:<name>` on Pi and `/<name>` on Claude Code.
const marker = 'DISCOVERY_MARKER_7f3a'
const greeting = skill('replay-greeting', 'Use when the operator asks for the replay greeting.', `# Replay greeting\n\nReply with ${marker}.\n`)
const hostSkills = (ctx) => `${ctx.cwd}/${ctx.host === 'claude' ? '.claude' : '.pi'}/skills`
const discovery = {
  ...structural,
  branch: 'discovered-by-host',
  covers: [],
  goal: 'Write a project skill named replay-greeting that I can invoke in this workspace.',
  outcome: 'Each host loaded the new skill from its own project skills directory in a new session.',
  script: [
    playbook(/### Authoring or modifying a skill/),
    (ctx) => ({ label: 'write skill', write: { path: `${hostSkills(ctx)}/replay-greeting/SKILL.md`, content: greeting } }),
    { text: 'Wrote replay-greeting to the project skills directory this host reads.' }
  ],
  followUps: [
    {
      fresh: true,
      projectSkill: 'replay-greeting',
      prompt: 'Give me the replay greeting now.',
      script: [
        (ctx) => ({ label: 'read discovered skill', read: { path: `${ctx.skillDir}/SKILL.md` }, expect: new RegExp(marker) }),
        { text: marker }
      ]
    }
  ],
  expect(state) {
    assert.deepEqual(state.commits, base)
    assert.deepEqual(state.forge, [])
  }
}

// Host rejection of an invalid skill. A fresh-session probe that invoked a project skill with no `description`
// showed the hosts differ: Pi does not load it, so `/skill:<name> <prompt>` reaches the model as plain text with no
// skill body, while Claude Code loads the body. No frontmatter and malformed YAML behave the same way. The playbook's
// step 2 is therefore the only check both hosts share, and this replay runs it before the host sees the skill.
const fixedMarker = 'DESCRIBED_MARKER_2c9e'
const undescribed = skill('replay-described', '', `# Replay described\n\nReply with ${fixedMarker}.\n`)
const hostCheck = (expect) => (ctx) => ({
  label: 'validate',
  bash: { command: `node -e '(${validate.toString()})(process.argv[1])' "${hostSkills(ctx)}/replay-described/SKILL.md"` },
  expect
})
const fixedBeforeLoad = {
  ...discovery,
  branch: 'missing-description-fixed-before-host-loads',
  covers: [],
  goal: 'Write a project skill named replay-described that I can invoke in this workspace.',
  outcome: 'Validation caught the missing description that Pi refuses and Claude Code accepts. After the fix, both hosts loaded the skill in a new session.',
  script: [
    playbook(/frontmatter has `name` and `description`/),
    (ctx) => ({ label: 'write skill', write: { path: `${hostSkills(ctx)}/replay-described/SKILL.md`, content: undescribed } }),
    hostCheck(/^INVALID missing description\s*$/),
    (ctx) => ({
      label: 'add description',
      edit: {
        path: `${hostSkills(ctx)}/replay-described/SKILL.md`,
        old: 'name: replay-described\n',
        replacement: 'name: replay-described\ndescription: Use when the operator asks for the described replay.\n'
      }
    }),
    hostCheck(/^VALID/),
    { text: 'Wrote replay-described. Validation first failed on a missing description. With it added, the frontmatter validates.' }
  ],
  followUps: [
    {
      fresh: true,
      projectSkill: 'replay-described',
      prompt: 'Give me the described replay now.',
      script: [
        (ctx) => ({ label: 'read discovered skill', read: { path: `${ctx.skillDir}/SKILL.md` }, expect: new RegExp(fixedMarker) }),
        { text: fixedMarker }
      ]
    }
  ]
}

export default [structural, subjective, invalid, discovery, fixedBeforeLoad]

// Source-level steps the atlas does not draw as branches.
export const sourceLevel = [
  {
    branch: 'Host loading of an invalid project skill',
    status: 'difference',
    approved: 'D8',
    evidence:
      "Pi's loader refuses a project skill with no description, no frontmatter, malformed YAML, or an empty file, so `/skill:<name>` reaches the model as plain text (Pi docs/skills.md). Claude Code loads the body of each. Measured with a probe, see the comment above the discovery scenario in `scripts/scenarios/authoring-a-skill.mjs`. Both hosts load a valid skill: authoring-a-skill/discovered-by-host."
  }
]
