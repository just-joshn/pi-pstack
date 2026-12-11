import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const revision = '8b41f6814e682e6c9614ab8537724a0dc72bdc3a'
const root = fileURLToPath(new URL('../', import.meta.url))
const manifestPath = join(root, 'upstream', 'manifest.json')
const kit = ['control-cli', 'control-ui', 'deslop']
const args = process.argv.slice(2)
const check = args.includes('--check')
const sourceIndex = args.indexOf('--source')
const source = sourceIndex === -1 ? undefined : args[sourceIndex + 1]

function inventory(directory, prefix = '') {
  return readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name < right.name ? -1 : Number(left.name > right.name))
    .flatMap((entry) => {
      if (entry.name === 'node_modules') return []
      const path = join(directory, entry.name)
      const key = `${prefix}${entry.name}`
      if (entry.isDirectory()) return inventory(path, `${key}/`)
      if (!entry.isFile()) throw new Error(`Refusing to read non-regular resource ${key}`)
      const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex')
      return [{ path: key, sha256 }]
    })
}

function manifest(directory) {
  return {
    revision,
    source: 'https://github.com/cursor/plugins',
    resources: ['skills', 'agents', 'docs/guide'].flatMap((path) => inventory(join(directory, path), `${path}/`))
  }
}

function adaptSkill(name, folder) {
  const path = join(folder, 'SKILL.md')
  let body = readFileSync(path, 'utf8')
  const adapter = '\nIn Pi, read [the Pi adaptor guide](../../docs/harness/pi.md) before following this skill. It maps host names and identifies unavailable operations.\n'
  if (name === 'setup-pstack') {
    const frontmatter = body.match(/^---\n[\s\S]*?\n---\n/)?.[0]
    if (!frontmatter) throw new Error('Expected setup-pstack frontmatter')
    body = `${frontmatter}\n# Setup pstack\n\nRun \`/setup-pstack\` in Pi to discover models and confirm the role table. Use the native dialog to set the reasoning budget. Do not write model settings directly.\n`
  } else if (!name.startsWith('principle-')) {
    const end = body.indexOf('\n---\n', 4)
    if (end < 0) throw new Error(`Expected skill frontmatter for ${name}`)
    body = `${body.slice(0, end + 5)}${adapter}${body.slice(end + 5)}`
  }
  writeFileSync(path, body)
}

function exportPinned(checkout, temp) {
  const paths = ['pstack/skills', 'pstack/agents', 'pstack/docs/guide', ...kit.map((name) => `cursor-team-kit/skills/${name}`)]
  const archive = join(temp, 'source.tar')
  execFileSync('git', ['-C', resolve(checkout), 'archive', '--format=tar', '--output', archive, revision, ...paths])
  execFileSync('tar', ['-xf', archive, '-C', temp])
  const resources = join(temp, 'pstack')
  for (const name of kit) {
    const upstream = join(temp, 'cursor-team-kit', 'skills', name)
    const target = join(resources, 'skills', name)
    mkdirSync(target, { recursive: true })
    for (const { path } of inventory(upstream)) {
      const destination = join(target, path)
      mkdirSync(dirname(destination), { recursive: true })
      copyFileSync(join(upstream, path), destination)
    }
  }
  for (const name of readdirSync(join(resources, 'skills'))) {
    if (!kit.includes(name)) adaptSkill(name, join(resources, 'skills', name))
  }
  return resources
}

function install(from, content) {
  const ownedPaths = new Set(content.resources.map(({ path }) => path))
  const tracked = execFileSync('git', ['ls-files', '-z', '--', 'skills', 'agents', 'docs/guide'], { cwd: root, encoding: 'utf8' })
  for (const path of tracked.split('\0').filter(Boolean)) {
    if (!ownedPaths.has(path)) rmSync(join(root, path), { force: true })
  }
  for (const { path } of content.resources) {
    const input = join(from, path)
    const destination = join(root, path)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(input, destination)
    chmodSync(destination, statSync(input).mode & 0o777)
  }
  writeFileSync(manifestPath, `${JSON.stringify(content, null, 2)}\n`)
}

const expected = check ? readFileSync(manifestPath, 'utf8') : undefined
const verify = (content) => {
  if (`${JSON.stringify(content, null, 2)}\n` !== expected) throw new Error('Pstack resources differ from the pinned manifest.')
}
if (check) verify(manifest(root))
if (source) {
  const temp = mkdtempSync(join(tmpdir(), 'pstack-upstream-'))
  try {
    const resources = exportPinned(source, temp)
    if (check) verify(manifest(resources))
    else install(resources, manifest(resources))
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
} else if (!check) {
  throw new Error('Usage: node scripts/generate-pstack-pi-adaptor.mjs --source /path/to/cursor/plugins [--check]')
}
