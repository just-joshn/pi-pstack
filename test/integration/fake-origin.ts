/**
 * Stand-in for the `origin` CLI, modelled on the installed 2026.09.24 build: the same strict flag handling, the
 * same `pr checks --watch` frames and exit codes, and the same `pr view --checks` layout. It reads only its own
 * scenario table, never the network, and records every call next to the script. It implements the two read-only
 * subcommands pstack uses and rejects everything else, so a test that issues a write would fail.
 *
 * The change number selects a scenario.
 */
export const FAKE_ORIGIN = `const fs = require('node:fs')
const path = require('node:path')
const argv = process.argv.slice(2)
const out = (text) => process.stdout.write(text)
const err = (text) => process.stderr.write(text)
const fail = (text) => {
  err(text + '\\n')
  process.exit(1)
}

// The real CLI rejects unknown flags with its usage text and exit 1.
const accepted = { 'pr view': ['checks', 'color', 'repo', 'json'], 'pr checks': ['watch', 'color', 'repo'] }
const [group, subcommand, ...rest] = argv
const flagNames = accepted[group + ' ' + subcommand]
if (!flagNames) fail('Unsupported command: origin ' + argv.join(' '))
const flags = {}
const positionals = []
for (const arg of rest) {
  const match = /^--([a-z-]+)(?:=(.*))?$/.exec(arg)
  if (!match) positionals.push(arg)
  else if (!flagNames.includes(match[1])) fail('Unknown argument: ' + match[1])
  else flags[match[1]] = match[2] === undefined ? true : match[2]
}
if (positionals.length !== 1 || !/^[1-9][0-9]*$/.test(positionals[0])) fail('Expected one change number')
if (flags.color !== undefined && !['always', 'never', 'auto'].includes(flags.color)) fail('Invalid values: --color')
if (flags.repo !== undefined && !/^[^/]+\\/[^/]+$/.test(flags.repo)) fail('Invalid repo format: ' + flags.repo)

const pr = Number(positionals[0])
fs.appendFileSync(
  path.join(__dirname, 'calls.ndjson'),
  JSON.stringify({
    argv,
    pr,
    pid: process.pid,
    cwd: process.cwd(),
    env: {
      cursorKey: 'CURSOR_API_KEY' in process.env,
      modelKey: 'OPENAI_API_KEY' in process.env,
      githubToken: 'GH_TOKEN' in process.env,
      nonInteractive: process.env.ORIGIN_NON_INTERACTIVE === '1',
      noColor: process.env.NO_COLOR === '1',
      noUpdateNotice: process.env.CO_NO_UPDATE_NOTIFIER === '1'
    }
  }) + '\\n'
)
const secret = process.env.CURSOR_API_KEY ?? ''
const notAuthenticated = 'Error: Not authenticated. Run \`origin auth login\` or set CURSOR_API_KEY.'
if (pr === 4) fail(notAuthenticated)

const HEADER = 'Refreshing checks status every 10 seconds. Press Ctrl+C to quit.'
const PENDING = [['build', 'queued'], ['lint', 'in_progress']]
const MIXED = [['build', 'in_progress'], ['lint', 'completed', 'success']]
const PASSED = [['build', 'completed', 'success'], ['lint', 'completed', 'success']]
const FAILED = [['build', 'completed', 'success'], ['test', 'completed', 'failure']]
const checkLine = (indent, [name, status, conclusion]) =>
  indent + '    - ' + name + ': ' + status + (status === 'completed' && conclusion ? ' (' + conclusion + ')' : '') + ' - https://ci.example/' + name.slice(0, 40)
const list = (runs, indent = '') =>
  runs.length ? [indent + 'CI checks:', indent + '  - ci', ...runs.map((run) => checkLine(indent, run))].join('\\n') : indent + 'No checks reported.'
const poll = (runs) => out(HEADER + '\\n' + list(runs) + '\\n')
const finish = (runs, code) => {
  out(list(runs) + '\\n')
  process.exitCode = code
}
const hang = () => setInterval(() => {}, 1000)

const watching = {
  1: () => {
    poll(PENDING)
    poll(MIXED)
    poll(MIXED)
    finish(PASSED, 0)
  },
  2: () => {
    poll(PENDING)
    finish(FAILED, 1)
  },
  3: () => {
    poll(PENDING)
    hang()
  },
  5: () => {
    poll(PENDING)
    err('Error: fetch failed\\n')
    process.exitCode = 1
  },
  6: () => finish([], 1),
  10: () => {
    for (let i = 0; i < 700; i++) poll(Array.from({ length: 5 }, (_, n) => [i + '-' + n + 'x'.repeat(900), 'in_progress']))
    finish(PASSED, 0)
  },
  11: () => {
    poll([['leak-' + secret, 'queued']])
    err('Error: token ' + secret + ' was rejected\\n')
    process.exitCode = 1
  },
  12: () => {
    out(HEADER + '\\n')
    process.exitCode = 0
  }
}

const description = (n) =>
  n === 7 ? Array.from({ length: 4000 }, (_, i) => 'line ' + i + ' ' + 'd'.repeat(90)).join('\\n')
  : n === 11 ? 'token ' + secret
  : 'Fixes the widget. \\u001b[31mred\\u001b[0m\\u0007'
const view = (runs) => {
  const lines = [
    'Widget fix #' + pr,
    'acme/widgets \\u2022 open \\u2022 feature \\u2192 main',
    'Version 1 of 1 \\u2022 aaaaaaaaaaaa \\u2190 bbbbbbbbbbbb',
    'Created 2026-09-24T00:00:00Z',
    'Updated 2026-09-24T00:00:00Z',
    'URL: https://review.example/acme/widgets/pull/' + pr,
    '',
    description(pr),
    '',
    'Checks:',
    '  Mergeable:           no',
    '  CI passing:          no',
    '  Meets approvals:     yes',
    '  Merge conflicts:     no',
    list(runs, '  ')
  ]
  out(lines.join('\\n') + '\\n')
}

if (group + ' ' + subcommand === 'pr checks') {
  if (!flags.watch) fail('This fixture only models --watch')
  ;(watching[pr] ?? watching[1])()
} else {
  if (pr === 8) fail('Error: server unavailable')
  view(pr === 9 ? PENDING : MIXED)
}
`
