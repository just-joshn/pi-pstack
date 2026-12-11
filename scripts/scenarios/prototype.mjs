import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const production = "export const tags = (post) => post.tags.map((tag) => tag.trim())\n"
const priorArt = '# Tag lists elsewhere\n\n- The blog prints tags on one comma line.\n- The admin tool prints one bullet per tag.\n- The export job prints a two-column table.\n'
const dedupeSwitcher = `const tags = ['A', 'a', 'b']
const variants = {
  set: () => [...new Set(tags.map((tag) => tag.toLowerCase()))],
  filter: () => tags.filter((tag, at) => tags.findIndex((other) => other.toLowerCase() === tag.toLowerCase()) === at)
}
const name = process.argv[2]
console.log(\`\${name}: \${variants[name]().join(',')}\`)
`
const listSwitcher = `const tags = ['news', 'tech']
const variants = {
  comma: () => tags.join(', '),
  bullets: () => tags.map((tag) => \`- \${tag}\`).join(' | ')
}
const name = process.argv[2]
console.log(\`\${name}: \${variants[name]()}\`)
`

async function setup(cwd, git) {
  await mkdir(join(cwd, 'docs'))
  await writeFile(join(cwd, 'tags.mjs'), production)
  await writeFile(join(cwd, 'docs/prior-art.md'), priorArt)
  await git('init', '-q')
  await git('add', '.')
  await git('commit', '-qm', 'chore: add tag reader')
}

const readPlaybook = (expect) => (ctx) => ({ label: 'read playbook', read: { path: `${ctx.skillDir}/playbooks/prototype.md` }, expect })
const observe = (scratch, variant, expect) => ({ label: `observe ${variant}`, bash: { command: `node ${scratch}/switch.mjs ${variant}` }, expect })
// The decision and the scratch artifact are the whole output: production source and history stay as they were.
const throwaway = (scratch) => (state) => {
  assert.deepEqual(state.commits, ['chore: add tag reader'])
  assert.equal(state.files['tags.mjs'], production)
  assert.deepEqual(state.status, [`?? ${scratch}/switch.mjs`])
}

// Steps 1 and 3 to 6 with the direction set: two labeled variants behind one switcher, observed, then a recommendation.
const empirical = {
  row: 'prototype',
  branch: 'empirical-fork-variants-behind-one-switcher',
  skill: 'poteto-mode',
  goal: 'Prototype whether case-insensitive tag dedupe should use a Set or a first-index filter, to decide which keeps the first-seen casing.',
  outcome: 'Two labeled variants ran behind one switcher in a scratch dir, their output decided the fork, and production stayed untouched.',
  setup,
  script: [
    readPlaybook(/### Prototype/),
    (ctx) => ({ label: 'build scratch switcher', write: { path: `${ctx.cwd}/scratch/tag-dedupe/switch.mjs`, content: dedupeSwitcher } }),
    observe('scratch/tag-dedupe', 'set', /^set: a,b/),
    observe('scratch/tag-dedupe', 'filter', /^filter: A,b/),
    {
      text: 'Variants: set and filter. Evidence: set printed "a,b" and filter printed "A,b", so only filter keeps the first-seen casing. Tradeoff: filter is quadratic. Recommendation: filter. Scratch: scratch/tag-dedupe, which is throwaway. Feature builds the real one.'
    }
  ],
  workers: {},
  expect: throwaway('scratch/tag-dedupe')
}

// Step 1: with no decision to make there is no prototype, and the work routes to Feature.
const noDecision = {
  row: 'prototype',
  branch: 'no-decision-routes-to-feature',
  skill: 'poteto-mode',
  goal: 'Prototype trimming each tag in tags.mjs, which the reader already specifies exactly.',
  outcome: 'No decision was open, so no scratch artifact was built and the work was routed to Feature.',
  setup,
  script: [
    readPlaybook(/No decision means no prototype\. Route to Feature\./),
    (ctx) => ({ label: 'read Feature playbook', read: { path: `${ctx.skillDir}/playbooks/feature.md` }, expect: /### Feature/ }),
    { label: 'no scratch built', bash: { command: 'ls' }, expect: /^docs\s+tags\.mjs\s*$/ },
    { text: 'There is no decision for a prototype to make here, so I built none. This is a Feature task.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['chore: add tag reader'])
    assert.deepEqual(Object.keys(state.files), ['docs/prior-art.md', 'tags.mjs'])
    assert.deepEqual(state.status, [])
  }
}

// Step 2: an open direction gathers references first, and the user picks before anything is built.
const openDirection = {
  row: 'prototype',
  branch: 'direction-open-gather-references-user-picks',
  skill: 'poteto-mode',
  goal: 'Prototype how the CLI should print a tag list. The direction is open.',
  outcome: 'References were gathered and the user picked two directions before any build, then both variants ran behind one switcher.',
  setup,
  script: [
    readPlaybook(/let the user pick directions before building/),
    (ctx) => ({ label: 'gather references', read: { path: `${ctx.cwd}/docs/prior-art.md` }, expect: /comma line/ }),
    { label: 'nothing built before the pick', bash: { command: 'ls' }, expect: /^docs\s+tags\.mjs\s*$/ },
    { text: 'Prior art shows three directions: a comma line, a bullet per tag, and a two-column table. Which should I build?' }
  ],
  followUps: [
    {
      prompt: 'Build the comma line and the bullet list.',
      script: [
        (ctx) => ({ label: 'build scratch switcher', write: { path: `${ctx.cwd}/scratch/tag-list/switch.mjs`, content: listSwitcher } }),
        observe('scratch/tag-list', 'comma', /^comma: news, tech/),
        observe('scratch/tag-list', 'bullets', /^bullets: - news \| - tech/),
        {
          text: 'Variants: comma and bullets. Evidence: comma printed "news, tech" and bullets printed "- news | - tech". Tradeoff: bullets cost a line per tag. Recommendation: comma. Scratch: scratch/tag-list, which is throwaway. Feature builds the real one.'
        }
      ]
    }
  ],
  workers: {},
  expect: throwaway('scratch/tag-list')
}

export default [empirical, noDecision, openDirection]
