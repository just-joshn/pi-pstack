import { expect, test } from 'vitest'

import {
  checkProbe,
  isCommit,
  isolationNote,
  normalizeRepo,
  parseRemoteConfig,
  type RemoteTarget,
  receiptGate,
  targetKind,
  transportCommand,
  transportEnv
} from '../../src/lib/remote-workers.ts'

const absolute = process.platform === 'win32' ? 'C:\\tools\\runner.exe' : '/usr/local/bin/runner'
const COMMIT_LENGTH = 40
const environmentOf = (...pairs: [name: string, value: string][]) => Object.fromEntries(pairs)
const repeated = (digit: string) => digit.repeat(COMMIT_LENGTH)
const sha = repeated('c')
const OVERSIZED_DESCRIPTION = 600
const SLICE_TAIL = -7

const uppercaseName = ['Build'].join('')
const ssh = { type: 'ssh', host: 'build.internal', user: 'pstack', port: 2222, runner: '/opt/pstack/remote-runner' }
const exec = { type: 'exec', command: [absolute, '--flag'] }
const environment = { id: 'build-1', isolation: 'machine', description: 'Dedicated VM' }
const target = (over: object = {}) => ({
  transport: ssh,
  repo: 'git@example.com:org/repo.git',
  environment,
  ...over
})
const config = (targets: unknown, version: unknown = 1) => ({ version, targets })

test('parses both transports with defaults and keeps the operator-declared isolation', () => {
  const parsed = parseRemoteConfig(
    config({
      build: target({ repo: '  git@example.com:org/repo.git  ' }),
      lab: target({ transport: exec, timeoutMs: 60_000, passEnv: ['SSH_AUTH_SOCK'] })
    })
  )
  expect([...parsed.keys()]).toStrictEqual(['build', 'lab'])
  const build = parsed.get('build')
  expect(build).toMatchObject({
    name: 'build',
    repo: 'git@example.com:org/repo.git',
    timeoutMs: 1_800_000,
    passEnv: [],
    transport: { type: 'ssh', executable: 'ssh', host: 'build.internal', user: 'pstack', port: 2222 },
    environment: { id: 'build-1', isolation: 'machine', description: 'Dedicated VM' }
  })
  expect(parsed.get('lab')).toMatchObject({
    timeoutMs: 60_000,
    passEnv: ['SSH_AUTH_SOCK'],
    transport: { type: 'exec' }
  })
})

test.each([
  ['a non-object file', 'x', /the file must be an object/],
  ['an unknown top-level key', { version: 1, targets: { a: target() }, extra: 1 }, /unknown key: extra/],
  ['an unsupported version', config({ a: target() }, 2), /version must be 1/],
  ['no targets', config({}), /1 to 16 targets/],
  ['a non-object target list', config([]), /targets/],
  ['an uppercase target name', config({ [uppercaseName]: target() }), /name that is not lowercase/],
  ['a typo in a target key', config({ a: { ...target(), isolaton: 'machine' } }), /unknown key: isolaton/],
  [
    'a typo in the environment',
    config({ a: target({ environment: { id: 'x', isolaton: 'machine' } }) }),
    /unknown key: isolaton/
  ],
  ['an unknown transport type', config({ a: target({ transport: { type: 'telnet' } }) }), /must be "ssh" or "exec"/],
  [
    'a host that looks like an ssh option',
    config({ a: target({ transport: { ...ssh, host: '-oProxyCommand=sh' } }) }),
    /host/
  ],
  ['a host with a space', config({ a: target({ transport: { ...ssh, host: 'a b' } }) }), /host/],
  ['a user with a shell metacharacter', config({ a: target({ transport: { ...ssh, user: 'a;b' } }) }), /user/],
  ['a relative runner', config({ a: target({ transport: { ...ssh, runner: 'runner' } }) }), /runner/],
  ['a runner with shell syntax', config({ a: target({ transport: { ...ssh, runner: '/opt/run; id' } }) }), /runner/],
  [
    'a runner with command substitution',
    config({ a: target({ transport: { ...ssh, runner: '/opt/$(id)' } }) }),
    /runner/
  ],
  ['a port of zero', config({ a: target({ transport: { ...ssh, port: 0 } }) }), /port/],
  ['a textual port', config({ a: target({ transport: { ...ssh, port: '22' } }) }), /port/],
  ['a relative ssh executable', config({ a: target({ transport: { ...ssh, executable: 'ssh' } }) }), /executable/],
  ['an empty exec command', config({ a: target({ transport: { type: 'exec', command: [] } }) }), /command/],
  ['a relative exec binary', config({ a: target({ transport: { type: 'exec', command: ['launch'] } }) }), /absolute/],
  [
    'a non-string exec argument',
    config({ a: target({ transport: { type: 'exec', command: [absolute, 1] } }) }),
    /command/
  ],
  ['an unknown isolation', config({ a: target({ environment: { id: 'x', isolation: 'none' } }) }), /isolation/],
  ['an environment without an id', config({ a: target({ environment: { isolation: 'vm' } }) }), /id/],
  [
    'an oversized description',
    config({
      a: target({ environment: { id: 'x', isolation: 'vm', description: 'd'.repeat(OVERSIZED_DESCRIPTION) } })
    }),
    /description/
  ],
  ['a timeout below the floor', config({ a: target({ timeoutMs: 5 }) }), /timeoutMs/],
  ['a timeout above the ceiling', config({ a: target({ timeoutMs: 99_999_999 }) }), /timeoutMs/],
  ['a bad pass-through name', config({ a: target({ passEnv: ['A=B'] }) }), /passEnv/],
  [
    'too many pass-through names',
    config({ a: target({ passEnv: Array.from({ length: 17 }, (_, i) => `V${i}`) }) }),
    /passEnv/
  ],
  ['a repository that cannot be attributed', config({ a: target({ repo: 'ext::sh' }) }), /repo/]
])('rejects %s', (_name, value, message) => {
  expect(() => parseRemoteConfig(value)).toThrow(message)
})

test('rejects more than sixteen targets', () => {
  const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`t${i}`, target()]))
  expect(() => parseRemoteConfig(config(many))).toThrow(/1 to 16 targets/)
})

test.each([
  ['git@github.com:Org/Repo.git', 'github.com/Org/Repo'],
  ['https://GitHub.com/Org/Repo.git/', 'github.com/Org/Repo'],
  ['ssh://git@github.com:22/Org/Repo', 'github.com/Org/Repo'],
  ['git@github.com:Org/Repo', 'github.com/Org/Repo'],
  ['file:///srv/git/repo.git', 'file:srv/git/repo'],
  ['/srv/git/repo.git', 'file:srv/git/repo']
])('normalizes %s to one repository identity', (url, expected) => {
  expect(normalizeRepo(url)).toBe(expected)
})

test.each(['', '   ', '-x', '--upload-pack=sh', 'ext::sh', 'ext::cmd arg', 'no-host-or-path', 'a\0b'])(
  'does not attribute %j to a repository',
  (url) => {
    expect(normalizeRepo(url)).toBeUndefined()
  }
)

test('an ssh and an https spelling of one repository are the same, and two repositories are not', () => {
  expect(normalizeRepo('git@github.com:o/r.git')).toBe(normalizeRepo('https://github.com/o/r'))
  expect(normalizeRepo('git@github.com:o/r.git')).not.toBe(normalizeRepo('git@github.com:o/other.git'))
})

const parsed = (transport: object, over: object = {}): RemoteTarget => {
  const found = parseRemoteConfig(config({ lab: target({ transport, ...over }) })).get('lab')
  if (!found) throw new Error('the target was not parsed')
  return found
}

test('an ssh command is fixed options, an option terminator, the host and one shell-inert runner path', () => {
  const run = transportCommand(parsed(ssh), 'run')
  expect(run.bin).toBe('ssh')
  expect(run.args.slice(0, 1)).toStrictEqual(['-T'])
  expect(run.args.slice(SLICE_TAIL)).toStrictEqual([
    '-p',
    '2222',
    '-l',
    'pstack',
    '--',
    'build.internal',
    '/opt/pstack/remote-runner'
  ])
  const options = run.args.flatMap((arg, i) => (run.args[i - 1] === '-o' ? [arg] : []))
  expect(options).toStrictEqual([
    'batchmode=yes',
    'stricthostkeychecking=yes',
    'clearallforwardings=yes',
    'forwardagent=no',
    'forwardx11=no',
    'permitlocalcommand=no',
    'connecttimeout=15',
    'serveraliveinterval=10'
  ])
  expect(transportCommand(parsed(ssh), 'probe').args.at(-1)).toBe('/opt/pstack/remote-runner --probe')
  expect(transportCommand(parsed({ ...ssh, user: undefined, port: undefined }), 'run').args).not.toContain('-p')
})

test('an exec command is the operator argv, with the probe flag only when probing', () => {
  const lab = parsed(exec)
  expect(transportCommand(lab, 'run')).toStrictEqual({ bin: absolute, args: ['--flag'] })
  expect(transportCommand(lab, 'probe')).toStrictEqual({ bin: absolute, args: ['--flag', '--probe'] })
  expect(targetKind(lab)).toBe(`exec ${absolute}`)
  expect(targetKind(parsed(ssh))).toBe('ssh build.internal')
})

test('the transport environment is a short allowlist plus what the operator named', () => {
  const parent = environmentOf(
    ['PATH', '/bin'],
    ['HOME', '/home/op'],
    ['ANTHROPIC_API_KEY', 'k'],
    ['GITHUB_TOKEN', 't'],
    ['SSH_AUTH_SOCK', '/agent'],
    ['LANG', 'C']
  )
  expect(transportEnv(parsed(ssh), parent)).toStrictEqual(
    environmentOf(['PATH', '/bin'], ['HOME', '/home/op'], ['LANG', 'C'])
  )
  expect(transportEnv(parsed(ssh, { passEnv: ['SSH_AUTH_SOCK', 'ABSENT'] }), parent)).toStrictEqual(
    environmentOf(['PATH', '/bin'], ['HOME', '/home/op'], ['LANG', 'C'], ['SSH_AUTH_SOCK', '/agent'])
  )
})

test('isolation is the operator declaration and is never marked verified', () => {
  for (const isolation of ['machine', 'vm'] as const) {
    expect(isolationNote(isolation)).toMatchObject({ machineIsolation: true, verifiedByPstack: false })
    expect(isolationNote(isolation).note).toMatch(/cannot verify the host boundary/)
  }
  for (const isolation of ['container', 'shared'] as const) {
    expect(isolationNote(isolation)).toMatchObject({
      declared: isolation,
      machineIsolation: false,
      verifiedByPstack: false
    })
    expect(isolationNote(isolation).note).toMatch(/not equivalent to isolated cloud workers/)
  }
})

const expected = { id: 'worker-1-abcd1234', repo: 'git@example.com:org/repo.git', sha }
const goodReceipt = {
  type: 'pstack_remote_receipt',
  v: 1,
  ...expected,
  head: sha,
  node: 'v',
  platform: 'p',
  arch: 'a',
  host: 'h'
}

test('the gate accepts one exact receipt first, then the worker stream', () => {
  const gate = receiptGate(expected)
  expect(gate.receipt()).toBeUndefined()
  expect(gate.onRecord(goodReceipt)).toBeUndefined()
  expect(gate.receipt()).toMatchObject({ head: sha })
  expect(gate.onRecord({ type: 'agent_start' })).toBeUndefined()
  expect(gate.onRecord(goodReceipt)).toBe('remote runner sent a second receipt')
})

test.each([
  ['output first', { type: 'agent_start' }, 'remote runner sent output before its checkout receipt'],
  ['another protocol', { ...goodReceipt, v: 2 }, 'remote runner sent a malformed receipt'],
  ['a missing field', { ...goodReceipt, host: undefined }, 'remote runner sent a malformed receipt'],
  ['another worker', { ...goodReceipt, id: 'worker-2-ffffffff' }, 'remote receipt names a different worker'],
  ['another repository', { ...goodReceipt, repo: 'x' }, 'remote receipt names a different repository'],
  ['another commit', { ...goodReceipt, sha: repeated('d') }, `remote checkout is at ${sha}, not the dispatched ${sha}`],
  [
    'a checkout elsewhere',
    { ...goodReceipt, head: repeated('e') },
    `remote checkout is at ${repeated('e')}, not the dispatched ${sha}`
  ]
])('the gate stops a stream that starts with %s', (_name, record, reason) => {
  const gate = receiptGate(expected)
  expect(gate.onRecord(record)).toBe(reason)
  expect(gate.receipt()).toBeUndefined()
})

const probe = {
  v: 1,
  host: 'build-1',
  git: 'git version 2.50.0',
  pi: '1.7.0',
  allowedRepos: ['git@example.com:org/repo.git'],
  maxRuntimeMs: 3_600_000
}

test('a probe is ready only when every check passes', () => {
  const lab = parsed(exec)
  expect(checkProbe(probe, lab, 'parent-host').ready).toBe(true)
  const names = (value: Record<string, unknown>) =>
    checkProbe(value, lab, 'parent-host')
      .checks.filter((check) => !check.ok)
      .map((check) => check.name)
  expect(names({ ...probe, v: 9 })).toStrictEqual(['protocol'])
  expect(names({ ...probe, allowedRepos: ['other'] })).toStrictEqual(['repository'])
  expect(names({ ...probe, allowedRepos: 'x' })).toStrictEqual(['repository'])
  expect(names({ ...probe, git: '' })).toStrictEqual(['git'])
  expect(names({ ...probe, pi: null })).toStrictEqual(['pi'])
  expect(names({ ...probe, maxRuntimeMs: 1000 })).toStrictEqual(['runtime limit'])
  expect(names({ ...probe, host: undefined })).toStrictEqual(['separate host'])
  expect(names({})).toStrictEqual(['protocol', 'repository', 'git', 'pi', 'runtime limit', 'separate host'])
})

test('a machine or VM boundary is contradicted when the runner reports the parent host', () => {
  const machine = parsed(exec, { environment })
  expect(checkProbe({ ...probe, host: 'build-1' }, machine, 'parent-host').ready).toBe(true)
  const same = checkProbe({ ...probe, host: 'parent-host' }, machine, 'parent-host')
  expect(same.ready).toBe(false)
  expect(same.checks.at(-1)).toMatchObject({ name: 'separate host', ok: false })
  const shared = parsed(exec, { environment: { id: 'x', isolation: 'shared' } })
  expect(checkProbe({ ...probe, host: 'parent-host' }, shared, 'parent-host').ready).toBe(true)
  expect(isolationNote('machine', true)).toMatchObject({ machineIsolation: false, onLocalHost: true })
  expect(isolationNote('machine', true).note).toMatch(/did not hold/)
  expect(isolationNote('shared', true).note).toMatch(/not declared as a machine/)
})

test('only a full forty-digit commit id is a commit', () => {
  expect(isCommit(sha)).toBe(true)
  for (const value of ['abc123', repeated('C'), `${sha}0`, '--upload-pack=x']) expect(isCommit(value)).toBe(false)
})
