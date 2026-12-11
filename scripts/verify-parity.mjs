import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'

const base = new URL('../', import.meta.url)
const table = readFileSync(new URL('docs/atlas-coverage.md', base), 'utf8')
const rows = [...table.matchAll(/^\| `([^`]+)`[^|]* \|.*\*\*(Verified|Approved difference|Blocked)\*\*/gm)]
const counts = { Verified: 0, 'Approved difference': 0, Blocked: 0 }
const atlas = process.argv[2]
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
console.log(JSON.stringify(counts))
