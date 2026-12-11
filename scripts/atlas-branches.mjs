// Lists every branch the atlas draws: each edge out of a node with more than one exit, and each node with no exit.
// `parity:verify` checks the branch ledger against this list, so no atlas branch can go unaccounted for.
import { readFileSync } from 'node:fs'

const decode = (value) =>
  value
    .replaceAll('&#45;', '-')
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replace(/\s+/g, ' ')
    .trim()
const texts = (body) => decode([...body.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((match) => match[1]).join(' '))

export function atlasBranches(html) {
  const branches = []
  for (const [, section, body] of html.matchAll(/<section id="([^"]+)">([\s\S]*?)<\/section>/g)) {
    const nodes = new Map(
      [...body.matchAll(/<g id="[^"]*" class="node">\s*<title>([^<]*)<\/title>([\s\S]*?)<\/g>/g)].map((match) => [
        decode(match[1]),
        texts(match[2])
      ])
    )
    const edges = [...body.matchAll(/<g id="[^"]*" class="edge">\s*<title>([^<]*)<\/title>([\s\S]*?)<\/g>/g)].map(
      (match) => {
        const [from, to] = decode(match[1]).split('->')
        return { from, to, label: texts(match[2]) }
      }
    )
    const exits = Object.groupBy(edges, (edge) => edge.from)
    for (const [id, label] of nodes) {
      const out = exits[id] ?? []
      if (out.length === 0) branches.push({ section, id: `${id}`, text: `${label} (end)` })
      if (out.length > 1)
        for (const edge of out)
          branches.push({ section, id: `${id}>${edge.to}`, text: `${label} -> ${edge.label || nodes.get(edge.to)}` })
    }
  }
  return branches
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const branches = atlasBranches(readFileSync(process.argv[2], 'utf8'))
  for (const branch of branches) console.log(`${branch.section}\t${branch.id}\t${branch.text}`)
}
