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
  covers: ['b>d', 'd>f', 'k'],
  skill: 'poteto-mode',
  goal: 'Prototype whether case-insensitive tag dedupe should use a Set or a first-index filter, to decide which keeps the first-seen casing.',
  outcome: 'Two labeled variants ran behind one switcher in a scratch dir, their output decided the fork, and production stayed untouched.',
  setup,
  script: [
    readPlaybook(/### Prototype/),
    (ctx) => ({ label: 'build scratch switcher', write: { path: `${ctx.cwd}/scratch/tag-dedupe/switch.mjs`, content: dedupeSwitcher } }),
    observe('scratch/tag-dedupe', 'set', /^set: a,b/),
    observe('scratch/tag-dedupe', 'filter', /^filter: A,b/),
    (ctx) => ({ label: 'hand the direction to Feature', read: { path: `${ctx.skillDir}/playbooks/feature.md` }, expect: /### Feature/ }),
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
  covers: ['b>c', 'c'],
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
  covers: ['b>d', 'd>e'],
  skill: 'poteto-mode',
  goal: 'Prototype how the CLI should print a tag list. The direction is open.',
  outcome: 'References were gathered and the user picked two directions before any build, then both variants ran behind one switcher.',
  setup,
  script: [
    readPlaybook(/let the user pick directions before building/),
    // Step 2 searches for prior art. Bash is the one search surface both hosts have, so the search stays in the workspace.
    { label: 'search for prior art', bash: { command: "grep -rli 'tag list' docs" }, expect: /^docs\/prior-art\.md\s*$/ },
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

// Each variant draws the same chip as a grid of one-character pixels, at rest and after the focus key.
const chipSwitcher = `const variants = {
  boxed: (focus) => ['+------+', focus ? '|[news]|' : '| news |', '+------+'],
  underline: (focus) => ['        ', focus ? ' [news] ' : '  news  ', ' ====== ']
}
export const names = Object.keys(variants)
export const render = (name, focus = false) => variants[name](focus)
`
// The capture drives the interaction, then writes one text screenshot per variant with both frames in it.
const chipCapture = `import { mkdirSync, writeFileSync } from 'node:fs'
import { names, render } from './switch.mjs'

const name = process.argv[2]
if (!names.includes(name)) {
  console.log('NO_VARIANT ' + name)
  process.exit(2)
}
const shot = ['variant: ' + name, 'rest:', ...render(name), 'after key f:', ...render(name, true)].join('\\n') + '\\n'
mkdirSync(new URL('./shots/', import.meta.url), { recursive: true })
writeFileSync(new URL('./shots/' + name + '.txt', import.meta.url), shot)
process.stdout.write(shot)
`
const chipShots = {
  boxed: 'variant: boxed\nrest:\n+------+\n| news |\n+------+\nafter key f:\n+------+\n|[news]|\n+------+\n',
  underline: 'variant: underline\nrest:\n        \n  news  \n ====== \nafter key f:\n        \n [news] \n ====== \n'
}
const chip = 'scratch/tag-chip'
const screenshot = (variant) => ({
  label: `screenshot ${variant}`,
  bash: { command: `node ${chip}/capture.mjs ${variant}` },
  expect: new RegExp(`^${chipShots[variant].trimEnd().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
})

// Step 5 for a visual decision: each variant is captured on its surface with the interaction driven, the parent
// compares the captures, and the user picks. Both hosts capture through one fixture script run by `bash`, as
// `visual-parity` does, so the control skill itself is not loaded on either host.
const visual = {
  row: 'prototype',
  branch: 'visual-fork-screenshot-each-variant',
  covers: ['b>d', 'd>f', 'k'],
  skill: 'poteto-mode',
  goal: 'Prototype how a tag chip should look in the terminal list: boxed or underlined. This is a visual decision.',
  outcome: 'Two labeled visual variants sat behind one switcher, each was captured at rest and after the focus key, the captures were compared, the user picked from them, and production stayed untouched.',
  setup,
  script: [
    readPlaybook(/For a visual decision, screenshot each variant via the control skill and drive the interaction/),
    (ctx) => ({ label: 'build scratch switcher', write: { path: `${ctx.cwd}/${chip}/switch.mjs`, content: chipSwitcher } }),
    (ctx) => ({ label: 'build capture', write: { path: `${ctx.cwd}/${chip}/capture.mjs`, content: chipCapture } }),
    screenshot('boxed'),
    screenshot('underline'),
    { label: 'one screenshot per variant', bash: { command: `ls ${chip}/shots` }, expect: /^boxed\.txt\s+underline\.txt\s*$/ },
    {
      label: 'compare screenshots',
      bash: { command: `diff ${chip}/shots/boxed.txt ${chip}/shots/underline.txt | grep -c '^<'; true` },
      expect: /^7\s*$/
    },
    {
      text: `Variants: boxed and underline. Evidence: the screenshots in ${chip}/shots, each at rest and after the focus key. They differ on 7 of 9 lines. Tradeoff: boxed spends two extra columns and reads as a button, underline is quieter but its focus brackets shift the label. Recommendation: boxed. Which should Feature build?`
    }
  ],
  followUps: [
    {
      prompt: 'Go with the boxed chip.',
      script: [
        (ctx) => ({ label: 'read the picked screenshot', read: { path: `${ctx.cwd}/${chip}/shots/boxed.txt` }, expect: /\|\[news\]\|/ }),
        (ctx) => ({ label: 'hand the direction to Feature', read: { path: `${ctx.skillDir}/playbooks/feature.md` }, expect: /### Feature/ }),
        { text: `Picked: boxed, as captured in ${chip}/shots/boxed.txt. Scratch: ${chip}, which is throwaway. Feature builds the real one.` }
      ]
    }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['chore: add tag reader'])
    assert.equal(state.files['tags.mjs'], production)
    assert.equal(state.files[`${chip}/shots/boxed.txt`], chipShots.boxed)
    assert.equal(state.files[`${chip}/shots/underline.txt`], chipShots.underline)
    assert.deepEqual(state.status, ['capture.mjs', 'shots/boxed.txt', 'shots/underline.txt', 'switch.mjs'].map((file) => `?? ${chip}/${file}`))
  }
}

// Source-level branches the atlas does not draw as exits. They still count toward the row's verdict.
export const sourceLevel = [
  {
    branch: 'Step 2: search for prior art on the web',
    status: 'difference',
    approved: 'D7',
    evidence:
      'Neither `docs/harness/pi.md` nor the reference guide maps a web search. Claude Code has a built-in WebSearch tool the model may call. Pi has no web tool, so its search runs through `bash`, as `prototype/direction-open-gather-references-user-picks` replays in the workspace on both hosts. A live web search is not replayed on either host, because its results are not deterministic.'
  },
  {
    branch: 'Step 5: screenshot each variant of a visual decision via the control skill',
    status: 'replay',
    evidence: 'prototype/visual-fork-screenshot-each-variant'
  }
]

export default [empirical, noDecision, openDirection, visual]
