import { Buffer } from 'node:buffer'
import { type ChildProcess, type ExecFileException, execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspect } from 'node:util'
import { boundRun, chartRun, configText } from './backends/cfg.ts'
import { plainText } from './backends/plain-text.ts'
import { readConfig } from './frontends/config.ts'
import { parseDot, splitLines } from './frontends/dot.ts'
import { readMarks } from './frontends/marks.ts'
import { readMessages } from './frontends/messages.ts'
import { initialOnlyProperties, readChecks, readSany, readSpec } from './frontends/spec.ts'
import { readCounterexample, readTrace } from './frontends/trace.ts'
import { type Break, readVerdict } from './frontends/verdict.ts'
import {
  type Bug,
  CHART_STATES,
  type CheckResult,
  type ConfigSection,
  type Graph,
  hasSection,
  type Lasso,
  LEVEL,
  type Mark,
  must,
  type Outcome,
  type Output,
  PART,
  type Part,
  type Property,
  RERUN_STATES,
  type Rule,
  ruleKey,
  type Spec,
  type Stop,
  stateRules,
  type Trace,
  type Verdict
} from './ir.ts'
import { addPast, deadEnds, finder, lasso, mark } from './passes/annotate.ts'
import { pathGraph } from './passes/paths.ts'
import tlcPin from './tlc-pin.json' with { type: 'json' }

export function* fileLines(file: string) {
  const fd = fs.openSync(file, 'r')
  try {
    let buf = Buffer.allocUnsafe(PART)
    let kept = 0
    for (;;) {
      if (kept === buf.length) buf = Buffer.concat([buf], buf.length * 2)
      const n = fs.readSync(fd, buf, kept, buf.length - kept, null)
      if (!n) break
      const end = kept + n
      const cut = buf.lastIndexOf(10, end - 1)
      if (cut === -1) {
        kept = end
        continue
      }
      yield* splitLines(buf.toString('utf8', 0, cut))
      kept = buf.copy(buf, 0, cut + 1, end)
    }
    yield* splitLines(buf.toString('utf8', 0, kept))
  } finally {
    fs.closeSync(fd)
  }
}

const TLC_TOOL = `http:tla2tools[url=https://github.com/tlaplus/tlaplus/releases/download/v${tlcPin.version}/tla2tools.jar,checksum=sha256:${tlcPin.sha256}]@${tlcPin.version}`
const JAVA_TOOL = 'java@temurin-25'
export const PINNED_FLAGS = ['-workers', '1', '-fp', '0', '-lncheck', 'final']
const SANY_ERRORS = /^\*\*\* ?(?:Errors|Abort messages|Parse Error)/m
// SANY is a short-lived process, so the C1 compiler is enough for it.
const SANY_JVM = [`-XX:TieredStopAtLevel=${1}`]

const EXIT_HOLDS = 0
const EXIT_BREAKS = 1
const EXIT_ERROR = 2
// TLC reports a broken rule with exit code 11, 12, or 13.
const BROKEN_EXIT_FIRST = 11
const BROKEN_EXIT_LAST = 13
const TAIL_LINES = 30
const MESSAGE_LINES = 40
const CHART_TAG_BYTES = 16

type ChildResult = {
  status: number | null
  stdout: string
  stderr: string
  error: ExecFileException | undefined
}

const runChild = (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) =>
  new Promise<ChildResult>((resolve) => {
    execFile(
      file,
      args,
      { encoding: 'utf8', maxBuffer: 1 << 30, windowsHide: true, ...options },
      (error, stdout, stderr) =>
        resolve({
          status: error ? (typeof error.code === 'number' ? error.code : null) : 0,
          stdout,
          stderr,
          error: typeof error?.code === 'string' ? error : undefined
        })
    )
  })

export const messageOf = (error: unknown) =>
  typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
    ? error.message
    : inspect(error)

const envWith = (entries: [string, string][], base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv => ({
  ...base,
  ...Object.fromEntries(entries)
})

type JoinedOutput = Output & { close(): void }

const joined = (files: string[]): JoinedOutput => {
  const handles: { fd: number; size: number }[] = []
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    for (const { fd } of handles) fs.closeSync(fd)
  }
  try {
    for (const file of files) {
      const fd = fs.openSync(file, 'r')
      try {
        handles.push({ fd, size: fs.fstatSync(fd).size })
      } catch (error) {
        fs.closeSync(fd)
        throw error
      }
    }
  } catch (error) {
    close()
    throw error
  }
  return {
    close,
    *[Symbol.iterator]() {
      for (const { fd, size } of handles)
        for (let pos = 0; pos < size; ) {
          const buf = Buffer.allocUnsafe(Math.min(PART, size - pos))
          const n = fs.readSync(fd, buf, 0, buf.length, pos)
          if (!n) break
          pos += n
          yield buf.subarray(0, n)
        }
    }
  }
}

const utf8 = new TextDecoder('utf-8', Object.fromEntries([['ignoreBOM', true]]))

function* outputLines(output: Output) {
  let rest: Uint8Array = new Uint8Array(0)
  for (const part of output) {
    const buf = rest.length ? Buffer.concat([rest, part]) : part
    const cut = buf.lastIndexOf(10)
    if (cut === -1) {
      rest = buf
      continue
    }
    yield* splitLines(utf8.decode(buf.subarray(0, cut)))
    rest = buf.subarray(cut + 1)
  }
  yield* splitLines(utf8.decode(rest))
}

const outputOf = new WeakMap<Iterable<Part>, JoinedOutput>()

const messagesOf = (output: JoinedOutput): Iterable<Part> => {
  const iter: Iterable<Part> = {
    [Symbol.iterator]: () => readMessages(outputLines(output))
  }
  outputOf.set(iter, output)
  return iter
}

type FileResult = {
  status: number | null
  stdout: string
  output: JoinedOutput
  error: Error | undefined
}

const runToFiles = (
  file: string,
  args: string[],
  { out, ...options }: { out: string; cwd: string; env: NodeJS.ProcessEnv },
  opened?: Set<JoinedOutput>
) =>
  new Promise<FileResult>((resolve, reject) => {
    const stdout = `${out}.stdout`
    const files = [stdout, `${out}.stderr`]
    const fds: number[] = []
    let child: ChildProcess
    try {
      for (const f of files) fds.push(fs.openSync(f, 'w'))
      child = spawn(file, args, { ...options, stdio: ['ignore', ...fds], windowsHide: true })
    } finally {
      for (const fd of fds) fs.closeSync(fd)
    }
    let error: Error | undefined
    const settle = (code: number | null) => {
      let output: JoinedOutput
      try {
        output = joined(files)
      } catch (openError) {
        reject(openError)
        return
      }
      opened?.add(output)
      resolve({
        status: error ? null : code,
        stdout,
        output,
        error
      })
    }
    child.on('error', (e) => {
      error = e
      if (child.pid === undefined) settle(null)
    })
    child.on('close', (code) => {
      if (child.pid !== undefined) settle(code)
    })
  })

async function findTlc(cwd: string) {
  const { TLA2TOOLS, JAVA } = process.env
  if (TLA2TOOLS) return { jar: TLA2TOOLS, java: JAVA || 'java' }
  const mise = (...args: string[]) => runChild('mise', args, { cwd, env: envWith([['MISE_CEILING_PATHS', cwd]]) })
  const where = () => Promise.all([mise('where', TLC_TOOL), mise('which', 'java', '--tool', JAVA_TOOL)])
  let found = await where()
  if (found.some((r) => r.status !== 0)) {
    const r = await mise('install', JAVA_TOOL, TLC_TOOL)
    if (r.status !== 0)
      throw new Error(
        `Cannot find TLC: mise install failed: ${r.error?.message ?? (r.stderr.trim() || `exit ${r.status}`)}\nOr set TLA2TOOLS to the path of tla2tools.jar, and JAVA to a java binary (Java 11 or later).`
      )
    found = await where()
    const failedWhere = found.find((res) => res.status !== 0)
    if (failedWhere)
      throw new Error(
        `Cannot find TLC after mise install: ${failedWhere.error?.message ?? (failedWhere.stderr.trim() || `exit ${failedWhere.status}`)}\nOr set TLA2TOOLS to the path of tla2tools.jar, and JAVA to a java binary (Java 11 or later).`
      )
  }
  return {
    jar: path.join(found[0].stdout.trim(), 'tla2tools.jar'),
    java: JAVA || found[1].stdout.trim()
  }
}

const isBrokenExit = (status: number) => status >= BROKEN_EXIT_FIRST && status <= BROKEN_EXIT_LAST

const exitClass = (status: number | null): CheckResult['exit'] => {
  if (status === EXIT_HOLDS) return EXIT_HOLDS
  return status !== null && isBrokenExit(status) ? EXIT_BREAKS : EXIT_ERROR
}

function* textLines(chunks: Iterable<string>) {
  let rest = ''
  for (const chunk of chunks) {
    const combined = rest + chunk
    const parts = combined.split('\n')
    rest = parts.pop() ?? ''
    yield* parts
  }
  if (rest.length > 0) yield rest
}

const tail = (r: FileResult) => {
  if (r.error) return r.error.message
  const ring: string[] = []
  let head = 0
  let seenNonBlank = false
  let pendingBlanks = 0
  const push = (line: string) => {
    if (ring.length < TAIL_LINES) ring.push(line)
    else {
      ring[head] = line
      head = (head + 1) % TAIL_LINES
    }
  }
  for (const line of textLines(plainText(messagesOf(r.output)))) {
    if (line.trim() === '') {
      if (seenNonBlank && pendingBlanks < TAIL_LINES) pendingBlanks++
      continue
    }
    if (!seenNonBlank) {
      seenNonBlank = true
      push(line.trimStart())
    } else {
      while (pendingBlanks > 0) {
        push('')
        pendingBlanks--
      }
      push(line)
    }
  }
  const lines = head === 0 ? ring : [...ring.slice(head), ...ring.slice(0, head)]
  if (lines.length > 0) {
    const last = lines[lines.length - 1]
    if (last !== undefined) lines[lines.length - 1] = last.trimEnd()
  }
  return lines.join('\n')
}

const firstLines = (text: string) => {
  const lines = text.trim().split('\n')
  if (lines.length > MESSAGE_LINES)
    lines.splice(MESSAGE_LINES, Infinity, `... ${lines.length - MESSAGE_LINES} more lines`)
  return lines.join('\n')
}

const stopOf = (r: FileResult): Stop => {
  const errors: Part[] = []
  for (const m of r.error ? [] : messagesOf(r.output))
    if (
      typeof m !== 'string' &&
      (m.level === LEVEL.ERROR || m.level === LEVEL.TLCBUG || (errors.length && m.level === LEVEL.STATE))
    )
      errors.push(m)
  if (!errors.length) return { status: r.status, message: tail(r) }
  return { status: r.status, message: firstLines([...plainText(errors)].join('')) }
}

const sanyErrors = (r: FileResult) => {
  if (r.error) return undefined
  const lines: string[] = []
  let found = false
  let trailingBlanks = 0
  let more = 0
  for (const line of textLines(plainText(messagesOf(r.output)))) {
    if (!found) {
      if (!SANY_ERRORS.test(line)) continue
      found = true
    }
    if (line.trim() === '') {
      trailingBlanks++
      continue
    }
    while (trailingBlanks > 0) {
      if (lines.length < MESSAGE_LINES) lines.push('')
      else more++
      trailingBlanks--
    }
    if (lines.length < MESSAGE_LINES) lines.push(line)
    else more++
  }
  if (!found) return undefined
  if (more > 0) lines.push(`... ${more} more lines`)
  else if (lines.length > 0) {
    const last = lines[lines.length - 1]
    if (last !== undefined) lines[lines.length - 1] = last.trimEnd()
  }
  return lines.join('\n')
}

const names = (rules: Rule[], kind: Rule['kind']) => {
  const found: string[] = []
  for (const rule of rules) if (rule.kind === kind) found.push(rule.name)
  return found
}

const brokenRule = (rules: Rule[], broke: Break) => {
  if (broke.kind === 'temporal') return undefined
  for (const rule of rules)
    if (rule.kind === broke.kind && (broke.kind === 'deadlock' || rule.name === broke.name)) return rule
  if (broke.kind === 'invariant')
    for (const rule of rules) if (rule.kind === 'property' && rule.name === broke.name) return rule
  return undefined
}

function* only(marks: Iterable<Mark>, rules: Set<string>) {
  for (const { values, broken } of marks) {
    const kept: string[] = []
    for (const name of broken) if (rules.has(name)) kept.push(name)
    if (kept.length) yield { values, broken: kept }
  }
}

const decide = (verdicts: Map<string, Verdict>, rule: Rule, outcome: Outcome, r?: FileResult) =>
  verdicts.set(ruleKey(rule), { rule, outcome, messages: r && messagesOf(r.output) })

type States = { distinct: number; initial: number; complete: boolean; cut: boolean }

type Judged = { first: FileResult; stop: Stop | undefined; states: States }

type RunJava = (name: string, main: string, args: string[], jvm?: string[]) => Promise<FileResult>

type Session = {
  readonly dir: string
  readonly specFile: string
  readonly spec: Spec & { folder: string }
  readonly rules: Rule[]
  readonly all: Rule[]
  readonly verdicts: Map<string, Verdict>
  readonly initialOnly: Set<string>
  readonly runJava: RunJava
  readonly config: (name: string, sections: ConfigSection[], extra: string[]) => string[]
}

const configWriter = (dir: string) => (name: string, sections: ConfigSection[], extra: string[]) => {
  fs.writeFileSync(path.join(dir, `${name}.cfg`), configText(sections, extra))
  return ['-metadir', path.join(dir, `meta-${name}`), '-config', path.join(dir, `${name}.cfg`)]
}

const javaEnv = (): NodeJS.ProcessEnv =>
  process.platform === 'darwin' ? process.env : envWith([['LC_ALL', 'C.UTF-8']])

const javaRunner =
  (dir: string, folder: string, tlc: { jar: string; java: string }, opened: Set<JoinedOutput>): RunJava =>
  (name, main, args, jvm = []) => {
    const tmp = path.join(dir, `tmp-${name}`)
    fs.mkdirSync(tmp)
    const flags = [`-Djava.io.tmpdir=${tmp}`, `-DTLA-Library=${folder}`, '-Dstdout.encoding=UTF-8']
    const encoding = ['-Dstderr.encoding=UTF-8', ...jvm, '-cp', tlc.jar, main, ...args]
    return runToFiles(
      tlc.java,
      [...flags, ...encoding],
      { cwd: dir, out: path.join(dir, name), env: javaEnv() },
      opened
    )
  }

const failed = (specFile: string, r: FileResult) =>
  new Error(`TLC could not check ${specFile} (exit ${r.status}):\n${stopOf(r).message}`)

const sanyFailure = async (runJava: RunJava, xml: FileResult, specFile: string) => {
  const errors = xml.error
    ? undefined
    : sanyErrors(await runJava('sany-errors', 'tla2sany.SANY', [path.resolve(specFile)], SANY_JVM))
  return errors ?? tail(xml)
}

async function openSession(
  specFile: string,
  configFile: string,
  dir: string,
  opened: Set<JoinedOutput>
): Promise<Session> {
  const cfg = readConfig({ file: configFile, text: fs.readFileSync(configFile, 'utf8') })
  const checks = readChecks({ configFile, config: cfg })
  const folder = path.dirname(path.resolve(specFile))
  const runJava = javaRunner(dir, folder, await findTlc(dir), opened)
  const xml = await runJava('sany', 'tla2sany.xml.XMLExporter', ['-o', '-I', folder, path.resolve(specFile)], SANY_JVM)
  if (xml.status !== 0)
    throw new Error(
      `SANY could not read ${specFile} (exit ${xml.status}):\n${await sanyFailure(runJava, xml, specFile)}`
    )
  const sany = readSany(fs.readFileSync(xml.stdout, 'utf8'))
  const module = path.basename(specFile, '.tla')
  const spec = { ...readSpec({ module, sany, checks }), folder }
  const rules = stateRules(spec)
  const all: Rule[] = [...rules]
  for (const name of spec.properties) all.push({ kind: 'property', name })
  return {
    dir,
    specFile,
    spec,
    rules,
    all,
    verdicts: new Map(),
    initialOnly: initialOnlyProperties(sany, spec),
    runJava,
    config: configWriter(dir)
  }
}

type RanGroup = {
  group: Rule[]
  result: FileResult
  broke: Break | undefined
  distinct: number
  initial: number
  bounded: boolean
}

const runGroup = async (session: Session, group: Rule[], name: string, bounded: boolean): Promise<RanGroup> => {
  const extra: string[] = []
  const invariants = names(group, 'invariant')
  const properties = names(group, 'property')
  if (invariants.length) extra.push(`INVARIANT ${invariants.join(' ')}`)
  if (properties.length) extra.push(`PROPERTY ${properties.join(' ')}`)
  if (bounded) extra.push('CONSTRAINT ChartBound')
  const result = await session.runJava(name, 'tlc2.TLC', [
    '-tool',
    ...PINNED_FLAGS,
    ...(names(group, 'deadlock').length ? [] : ['-deadlock']),
    ...session.config(name, session.spec.written, extra),
    bounded ? 'ChartBound' : session.spec.module
  ])
  const { broke, distinct, initial } = readVerdict(messagesOf(result.output))
  return { group, result, broke, distinct, initial, bounded }
}

type Settled = { readonly stop: Stop | undefined; readonly complete: boolean; readonly cut: boolean }

const settleProperties = (session: Session, ran: RanGroup, groups: Rule[][]): boolean => {
  const { group, result, broke } = ran
  let complete = false
  if (broke?.kind === 'temporal') {
    complete = true
    for (const rule of group) if (rule.kind !== 'property') decide(session.verdicts, rule, 'holds')
  }
  const pending: Rule[] = []
  const rest: Rule[] = []
  for (const rule of group) {
    if (rule.kind === 'property') pending.push(rule)
    else if (!session.verdicts.has(ruleKey(rule))) rest.push(rule)
  }
  const [property] = pending
  if (pending.length === 1 && property) decide(session.verdicts, property, 'broken', result)
  else groups.splice(0, 1, rest, ...pending.map((rule) => [rule]))
  return complete
}

const held = (overrides: Partial<Settled>): Settled => ({ stop: undefined, complete: false, cut: false, ...overrides })

const settleGroup = (session: Session, ran: RanGroup, groups: Rule[][]): Settled => {
  const { group, result, broke, bounded } = ran
  const rule = broke && brokenRule(group, broke)
  const cut = bounded && ran.distinct >= RERUN_STATES
  if (exitClass(result.status) === EXIT_ERROR) return held({ stop: stopOf(result) })
  if (rule) decide(session.verdicts, rule, 'broken', result)
  else if (cut && (result.status === EXIT_HOLDS || broke?.kind === 'temporal')) {
    for (const member of group) decide(session.verdicts, member, 'not checked')
    return held({ cut: true })
  } else if (result.status === EXIT_HOLDS) {
    for (const member of group) decide(session.verdicts, member, 'holds')
    return held({ complete: true })
  } else if (broke && names(group, 'property').length) return held({ complete: settleProperties(session, ran, groups) })
  else
    throw new Error(
      `TLC exited ${result.status} on ${session.specFile}, but its output names no rule that broke:\n${tail(result)}`
    )
  return held({})
}

const judge = async (session: Session): Promise<Judged> => {
  const groups: Rule[][] = [[...session.all]]
  const states: States = { distinct: 0, initial: 0, complete: false, cut: false }
  let first: FileResult | undefined
  let stop: Stop | undefined
  for (let k = 1; groups.length > 0; ) {
    const current = groups[0] ?? []
    const group = current.filter((rule) => !session.verdicts.has(ruleKey(rule)))
    if (first && !group.length) {
      groups.shift()
      continue
    }
    const ran = await runGroup(session, group, `verdict-${k++}`, first !== undefined && !states.complete)
    first ??= ran.result
    states.distinct = Math.max(states.distinct, ran.distinct)
    states.initial = Math.max(states.initial, ran.initial)
    const settled = settleGroup(session, ran, groups)
    states.complete ||= settled.complete
    states.cut ||= settled.cut
    stop = settled.stop
    if (stop) break
  }
  for (const rule of session.all)
    if (!session.verdicts.has(ruleKey(rule))) decide(session.verdicts, rule, 'not checked')
  if (!first) throw new Error('TLC did not produce a verdict')
  return { first, stop, states }
}

type Common = Omit<CheckResult, 'graph' | 'paths' | 'properties' | 'drawing'>

const propertiesWith = (session: Session, bugOf: (trace: Trace) => Lasso | undefined): Property[] => {
  const properties: Property[] = []
  for (const rule of session.all) {
    if (rule.kind !== 'property') continue
    const verdict = must(session.verdicts, ruleKey(rule))
    properties.push({
      ...verdict,
      bug: verdict.outcome === 'broken' && verdict.messages ? bugOf(readTrace(verdict.messages)) : undefined,
      initialOnly: session.initialOnly.has(rule.name)
    })
  }
  return properties
}

const annotateBroken = (
  session: Session,
  graph: Graph,
  find: ReturnType<typeof finder>,
  past: ReturnType<typeof mark>,
  drawing: { status: number | null } | undefined
) => {
  const excludes = hasSection(session.spec, 'ACTION_CONSTRAINT')
  for (const rule of session.rules) {
    const { outcome, messages } = must(session.verdicts, ruleKey(rule))
    const deadlock = rule.kind === 'deadlock' && outcome === 'broken' && !drawing
    if (deadlock && !hasSection(session.spec, 'CONSTRAINT', 'ACTION_CONSTRAINT')) deadEnds(graph, rule)
    if (outcome !== 'broken' || !messages) continue
    const counterexample = readCounterexample(messages)
    if (!drawing || lasso(graph, { seq: counterexample, loop: undefined }, session.spec.variables, find))
      addPast(graph, counterexample, session.spec.variables, rule, past, excludes, find)
  }
}

const buildChart = (session: Session, common: Common, drawn: FileResult, tag: string, file: string): CheckResult => {
  const graph = parseDot(fileLines(file))
  const find = finder(graph, session.spec.variables)
  const drawing = drawn.status === EXIT_HOLDS ? undefined : { status: drawn.status }
  const broken = new Set<string>()
  for (const { rule, outcome } of session.verdicts.values())
    if (rule.kind === 'invariant' && outcome === 'broken') broken.add(rule.name)
  const marks = only(readMarks(readMessages(fileLines(drawn.stdout)), tag), broken)
  const past = mark(graph, marks, session.spec.variables, session.rules, find)
  annotateBroken(session, graph, find, past, drawing)
  const properties = propertiesWith(session, (trace) => lasso(graph, trace, session.spec.variables, find))
  return { ...common, graph, paths: undefined, properties, drawing }
}

const drawFromGraph = async (session: Session, common: Common, judged: Judged) => {
  if (judged.states.distinct > CHART_STATES) return undefined
  const tag = `chart-${randomBytes(CHART_TAG_BYTES).toString('hex')}`
  fs.writeFileSync(path.join(session.dir, 'ChartRun.tla'), chartRun(session.spec, tag))
  const drawn = await session.runJava('ChartRun', 'tlc2.TLC', [
    '-tool',
    ...PINNED_FLAGS,
    '-deadlock',
    ...session.config('ChartRun', session.spec.written, ['INVARIANT ChartMark', 'CONSTRAINT ChartBudget']),
    '-dump',
    'dot,actionlabels',
    path.join(session.dir, 'graph'),
    'ChartRun'
  ])
  const file = path.join(session.dir, 'graph.dot')
  if (!fs.existsSync(file)) throw failed(session.specFile, drawn)
  if (readVerdict(messagesOf(drawn.output)).distinct > CHART_STATES) return undefined
  return buildChart(session, common, drawn, tag, file)
}

const drawPaths = (session: Session, common: Common): CheckResult => {
  const drawn = pathGraph(session.spec.variables)
  const paths: Bug[] = []
  for (const rule of session.rules) {
    const { outcome, messages } = must(session.verdicts, ruleKey(rule))
    if (outcome === 'broken' && messages) paths.push(drawn.bug(rule, readCounterexample(messages)))
  }
  return { ...common, graph: drawn.graph, paths, properties: propertiesWith(session, drawn.lasso), drawing: undefined }
}

export async function check(specFile: string, configFile: string): Promise<CheckResult> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statechart-'))
  const opened = new Set<JoinedOutput>()
  const retained = new Set<JoinedOutput>()
  try {
    const session = await openSession(specFile, configFile, dir, opened)
    fs.writeFileSync(path.join(dir, 'ChartBound.tla'), boundRun(session.spec.module))
    const judged = await judge(session)
    const exit = exitClass(judged.first.status)
    if (exit === EXIT_ERROR) throw failed(specFile, judged.first)
    const common = {
      spec: session.spec,
      exit,
      stop: judged.stop,
      states: judged.states,
      messages: messagesOf(judged.first.output),
      rules: session.rules.map((rule) => must(session.verdicts, ruleKey(rule)))
    } satisfies Common
    const result = (await drawFromGraph(session, common, judged)) ?? drawPaths(session, common)
    retained.add(judged.first.output)
    for (const { messages } of session.verdicts.values()) {
      const out = messages && outputOf.get(messages)
      if (out) retained.add(out)
    }
    return {
      ...result,
      close: () => {
        for (const out of retained) out.close()
      }
    }
  } finally {
    for (const out of opened) if (!retained.has(out)) out.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
