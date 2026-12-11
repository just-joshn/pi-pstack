import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { atlasBranches } from './atlas-branches.mjs'
import { loadModules } from './scenarios/index.mjs'

const base = new URL('../', import.meta.url)
const table = readFileSync(new URL('docs/atlas-coverage.md', base), 'utf8')
const rows = [...table.matchAll(/^\| `([^`]+)`[^|]* \|.*\*\*(Verified|Approved difference|Blocked)\*\*/gm)]
const counts = { Verified: 0, 'Approved difference': 0, Blocked: 0 }
const [atlas, flag, ledgerPath] = process.argv.slice(2)
if (atlas) {
  const html = readFileSync(atlas, 'utf8')
  const sections = [...html.matchAll(/<section id="([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual([...new Set(rows.map((row) => row[1]))], sections)
  const playbooks = readdirSync(new URL('skills/poteto-mode/playbooks/', base)).map((file) => file.replace(/\.md$/, ''))
  for (const name of playbooks) assert.ok(sections.includes(name), `Missing playbook in atlas: ${name}`)
} else {
  assert.equal(new Set(rows.map((row) => row[1])).size, 40, 'Atlas section coverage')
}
assert.equal(rows.length, 46, 'Includes the default role table and five principle subsections')
for (const row of rows) counts[row[2]]++
// Every repository path a verdict cites as evidence must exist, so a verdict cannot point at a missing check.
const cited = (text) => [...text.matchAll(/`((?:scripts|test|src|docs)\/[^`\s]+?)(?::\d+)?`/g)].map((match) => match[1])
for (const line of table.split('\n').filter((value) => /\*\*(Verified|Approved difference|Blocked)\*\*/.test(value))) {
  for (const path of cited(line.split(' | ').at(-1) ?? '')) assert.ok(existsSync(new URL(path, base)), `Cited evidence is missing: ${path}`)
}

// Branch accounting. Every branch the atlas draws must be replayed by a scenario that `covers` it, or listed in its
// module's `accounted` entries. A blocked branch, or a difference the operator has not approved, keeps the row from
// counting as parity.
// `replay` in an accounted entry names scenarios in other rows that drive this branch, such as a route into a playbook.
const statuses = ['replay', 'test', 'reference', 'blocked', 'difference']
const rank = { Blocked: 0, 'Approved difference': 1, Verified: 2 }
// An approval names a decision the operator made, recorded in docs/approved-differences.md.
const decisions = new Set(
  [...readFileSync(new URL('docs/approved-differences.md', base), 'utf8').matchAll(/^\| (D\d+) \| Approved /gm)].map((match) => match[1])
)
function checkEntry(where, entry, scenarioIds) {
  assert.ok(statuses.includes(entry.status), `${where}: unknown status ${entry.status}.`)
  assert.ok(entry.evidence, `${where}: give the evidence.`)
  for (const path of cited(entry.evidence)) assert.ok(existsSync(new URL(path, base)), `Cited evidence is missing: ${path}`)
  if (entry.status === 'test') assert.ok(cited(entry.evidence).length, `${where}: name the test file.`)
  if (entry.status === 'replay')
    for (const id of entry.evidence.split(/,\s*/)) assert.ok(scenarioIds.has(id), `${where}: no scenario ${id}.`)
  if (entry.approved) assert.ok(decisions.has(entry.approved), `${where}: no recorded decision ${entry.approved}.`)
  assert.ok(!entry.approved || entry.status === 'difference', `${where}: only a difference is approved.`)
}
const earns = (status, entry, earned) => {
  if (status === 'blocked' || (status === 'difference' && !entry.approved)) return 'Blocked'
  if (status === 'difference' && earned === 'Verified') return 'Approved difference'
  return earned
}
if (atlas) {
  const branches = Object.groupBy(atlasBranches(readFileSync(atlas, 'utf8')), (branch) => branch.section)
  const modules = await loadModules()
  const scenarioIds = new Set([...modules.values()].flatMap(({ scenarios }) => scenarios.map((item) => `${item.row}/${item.branch}`)))
  const ledger = []
  const mismatches = []
  for (const [section, list] of Object.entries(branches)) {
    const module = modules.get(section)
    const known = new Set(list.map((branch) => branch.id))
    const replayed = new Map()
    for (const scenario of module?.scenarios ?? []) {
      for (const id of scenario.covers ?? []) {
        assert.ok(known.has(id), `${section}/${scenario.branch} covers ${id}, which the atlas does not draw.`)
        replayed.set(id, [...(replayed.get(id) ?? []), `${section}/${scenario.branch}`])
      }
    }
    const accounted = new Map()
    for (const entry of module?.accounted ?? []) {
      assert.ok(known.has(entry.branch), `${section} accounts for ${entry.branch}, which the atlas does not draw.`)
      checkEntry(`${section} ${entry.branch}`, entry, scenarioIds)
      accounted.set(entry.branch, entry)
    }
    let earned = 'Verified'
    for (const branch of list) {
      const entry = accounted.get(branch.id)
      const how = replayed.get(branch.id)
      assert.ok(how || entry, `${section}: atlas branch ${branch.id} "${branch.text}" is not replayed or accounted for.`)
      const status = how ? 'replay' : entry.status
      earned = earns(status, entry, earned)
      ledger.push({ section, branch, status, evidence: how ? how.join(', ') : entry.evidence, approved: entry?.approved })
    }
    // Source-level steps the atlas does not draw as branches still count toward the row's verdict.
    for (const entry of module?.sourceLevel ?? []) {
      checkEntry(`${section} source "${entry.branch}"`, entry, scenarioIds)
      earned = earns(entry.status, entry, earned)
      ledger.push({ section, branch: { id: 'source', text: entry.branch }, status: entry.status, evidence: entry.evidence, approved: entry.approved })
    }
    for (const row of rows.filter((item) => item[1] === section))
      if (rank[row[2]] > rank[earned]) mismatches.push(`${section} is marked ${row[2]}, but its branches earn ${earned}.`)
  }
  const tally = Object.groupBy(ledger, (item) => item.status)
  console.log(JSON.stringify(Object.fromEntries(Object.entries(tally).map(([key, value]) => [key, value.length]))))
  if (flag === '--ledger' && ledgerPath) {
    const lines = ledger.map(
      ({ section, branch, status, evidence, approved }) =>
        `| \`${section}\` | \`${branch.id}\` | ${branch.text.replaceAll('|', '\\|')} | ${status}${approved ? ` (approved ${approved})` : ''} | ${evidence.replaceAll('|', '\\|')} |`
    )
    writeFileSync(
      new URL(ledgerPath, base),
      `# Atlas branch ledger\n\nGenerated by \`npm run parity:verify -- <atlas> --ledger docs/branch-ledger.md\`. Each row is one branch the atlas draws: an exit from a decision node, or an end node. A \`replay\` branch is compared on Pi and the Claude Code reference by the named scenarios. Every other status cites its evidence.\n\n| Row | Branch | Atlas | Status | Evidence |\n| --- | --- | --- | --- | --- |\n${lines.join('\n')}\n`
    )
  }
  assert.deepEqual(mismatches, [], 'Row verdicts claim more than their branches earn.')
}
console.log(JSON.stringify(counts))
