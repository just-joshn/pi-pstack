import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// log.sh stamps the wall clock, so a log it writes stays beside the workspace, outside the files both hosts
// compare. Each scenario asserts the log through `cut`, which drops the ts column.
const trail = '../audit/markers.tsv'
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`
const logCommand = (ctx, cells) => `bash ${ctx.skillDir}/scripts/log.sh ${trail} ${cells.map(quote).join(' ')}`
const log = (phase, decision, why, evidence, result) => (ctx) => ({
  label: `log ${phase}`,
  bash: { command: `${logCommand(ctx, [phase, decision, why, evidence, result])} && tail -n 1 ${trail} | cut -f2,6` },
  expect: new RegExp(`^${phase}\t${result}\\s*$`)
})
const sha = (result) => /\b[0-9a-f]{40}\b/.exec(result ?? '')?.[0]
const readTemplate = (ctx) => ({
  label: 'read log template',
  read: { path: `${ctx.skillDir}/references/decision-log-template.tsv` },
  expect: /ts\tphase\tdecision\twhy\tevidence\tresult/
})
const readHelper = (ctx) => ({ label: 'read log helper', read: { path: `${ctx.skillDir}/scripts/log.sh` }, expect: /Append a well-formed row/ })
const mark = (name) => (ctx) => ({ label: `mark ${name}`, edit: { path: `${ctx.cwd}/${name}.txt`, old: 'TODO', replacement: 'DONE' } })
const commit = (name) => ({
  label: `commit ${name}`,
  bash: { command: `git commit -qam "chore(${name}): mark done" && git rev-parse HEAD` },
  expect: /^[0-9a-f]{40}/
})

async function setup(cwd, git) {
  for (const name of ['alpha', 'beta', 'gamma']) await writeFile(join(cwd, `${name}.txt`), `${name} TODO\n`)
  await git('init', '-q', '-b', 'main')
  await git('add', '.')
  await git('commit', '-qm', 'chore: add markers')
}

// Atlas "Create ... one canonical TSV", "Record decision ... at checkpoints", and "Append superseding row for
// corrections; do not edit history". The same run then returns in a later turn and writes no start row.
const appendAndSupersede = {
  row: 'show-me-your-work',
  branch: 'create-log-record-and-supersede-without-editing-history',
  covers: ['c>d'],
  skill: 'show-me-your-work',
  goal: 'Keep a decision trail while you mark alpha.txt and beta.txt done, one commit each.',
  outcome: 'The helper created the six-column log, a wrong call was superseded by a new row with the old row intact, and a later turn of the same run added no start row.',
  setup,
  script: [
    readTemplate,
    readHelper,
    mark('alpha'),
    commit('alpha'),
    (ctx, results) => ({
      label: 'first row writes the header',
      bash: {
        command: `${logCommand(ctx, ['alpha', 'marked alpha done', 'first unit of the run', `commit ${sha(results.at(-1))}`, 'committed'])} && cut -f2- ${trail}`
      },
      expect: /^phase\tdecision\twhy\tevidence\tresult\nalpha\tmarked alpha done\tfirst unit of the run\tcommit [0-9a-f]{40}\tcommitted\s*$/
    }),
    log('beta', 'decided beta needs no change', 'assumed it was already done', 'beta.txt', 'skipped'),
    { label: 'the call was wrong', bash: { command: 'cat beta.txt' }, expect: /beta TODO/ },
    mark('beta'),
    commit('beta'),
    (ctx, results) => ({
      label: 'supersede, not edit',
      bash: {
        command: `${logCommand(ctx, ['beta', 'marked beta done, superseding the skip', 'beta.txt still said TODO', `commit ${sha(results.at(-1))}`, 'committed'])} && cut -f2,3,6 ${trail} | tail -n 2`
      },
      expect: /^beta\tdecided beta needs no change\tskipped\nbeta\tmarked beta done, superseding the skip\tcommitted\s*$/
    }),
    (ctx) => ({
      label: 'cells stay safe and single-line',
      bash: {
        command: `bash ${ctx.skillDir}/scripts/log.sh ${trail} checks "=SUM(A1) looked like a formula" "$(printf 'two\\nlines\\tand a tab')" beta.txt noted && tail -n 1 ${trail} | cut -f3,4; awk -F'\\t' '{print NF}' ${trail} | sort -u`
      },
      expect: /^'=SUM\(A1\) looked like a formula\ttwo lines and a tab\n6\s*$/
    }),
    {
      label: 'every row has an ISO ts',
      bash: { command: `tail -n +2 ${trail} | cut -f1 | grep -vcE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$'; echo CHECKED` },
      expect: /^0\s+CHECKED/
    },
    { text: 'alpha and beta are done. The trail holds five rows with the beta skip superseded.\n\nAttention\nNo independent reviewer ran in this replay.' }
  ],
  followUps: [
    {
      prompt: 'Now mark gamma.txt done too and keep the same decision trail.',
      script: [
        { label: 'read last rows first', bash: { command: `tail -n 3 ${trail} | cut -f2; grep -c "$(printf '\\tstart\\t')" ${trail}; echo CHECKED` }, expect: /beta\nchecks\n0\s+CHECKED/ },
        mark('gamma'),
        commit('gamma'),
        (ctx, results) => ({
          label: 'same run adds no start row',
          bash: {
            command: `${logCommand(ctx, ['gamma', 'marked gamma done', 'the operator added a unit', `commit ${sha(results.at(-1))}`, 'committed'])} && cut -f2 ${trail}`
          },
          expect: /^phase\nalpha\nbeta\nbeta\nchecks\ngamma\s*$/
        }),
        { text: 'gamma is done. Same run, so no start row.\n\nAttention\nNo independent reviewer ran in this replay.' }
      ]
    }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['chore(gamma): mark done', 'chore(beta): mark done', 'chore(alpha): mark done', 'chore: add markers'])
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [])
  }
}
const audit = `tail -n +2 ${trail} | cut -f5 | while read -r kind pointer; do if [ "$kind" != commit ]; then echo "SKIP $kind"; elif git cat-file -e "$pointer^{commit}" 2>/dev/null; then echo RESOLVES; else echo "UNRESOLVED $pointer"; fi; done`

// Atlas "audit rows against ... evidence", "Gap or inaccurate claim? yes", "Append correction or missing
// decision", then the audit again with no new gap. `cleanAudit` scripts the transcript half of the audit.
const auditGap = {
  row: 'show-me-your-work',
  branch: 'audit-finds-unresolved-evidence-and-unlogged-pivot',
  covers: ['c>e', 'f>g'],
  skill: 'show-me-your-work',
  goal: 'Keep a decision trail while you mark alpha.txt done, then audit the trail before you hand back.',
  outcome: 'The audit found a pointer that did not resolve and an unlogged discard, appended a superseding row and the missing row, and left the wrong row in place.',
  setup,
  script: [
    readTemplate,
    (ctx) => ({ label: 'abandoned try', edit: { path: `${ctx.cwd}/alpha.txt`, old: 'TODO', replacement: 'SKIPPED' } }),
    { label: 'discard it', bash: { command: 'git checkout -q -- alpha.txt && git status --porcelain; echo STATUS_END' }, expect: /^STATUS_END/ },
    mark('alpha'),
    commit('alpha'),
    log('alpha', 'marked alpha done', 'the only unit of the run', 'commit 0000000000000000000000000000000000000000', 'committed'),
    { label: 'audit evidence', bash: { command: audit }, expect: /^UNRESOLVED 0{40}\s*$/ },
    { label: 'real pointer', bash: { command: 'git rev-parse HEAD' }, expect: /^[0-9a-f]{40}/ },
    (ctx, results) => ({
      label: 'append correction',
      bash: {
        command: `${logCommand(ctx, ['alpha', 'marked alpha done, superseding the row with the bad pointer', 'the audit could not resolve the logged commit', `commit ${sha(results.at(-1))}`, 'committed'])} && ${logCommand(ctx, ['alpha', 'threw out a first try that wrote SKIPPED', 'the audit found this discard was never logged', 'worktree reset', 'reverted'])} && cut -f6 ${trail}`
      },
      expect: /^result\ncommitted\ncommitted\nreverted\s*$/
    }),
    { label: 'audit again', bash: { command: audit }, expect: /^UNRESOLVED 0{40}\nRESOLVES\nSKIP worktree\s*$/ },
    { label: 'wrong row kept', bash: { command: `sed -n 2p ${trail} | cut -f3,5` }, expect: /^marked alpha done\tcommit 0{40}\s*$/ },
    { text: 'alpha is done. The audit superseded one bad pointer and added one missing discard.\n\nAttention\nNo independent reviewer ran in this replay.' }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['chore(alpha): mark done', 'chore: add markers'])
    assert.equal(state.files['alpha.txt'], 'alpha DONE\n')
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [])
  }
}

// Atlas "start row on handoff": a new session is a new run, so its first row has phase start, names the ts
// range it did not write, and names itself in the evidence.
const handoff = {
  row: 'show-me-your-work',
  branch: 'new-run-appends-start-row-on-handoff',
  covers: [],
  skill: 'show-me-your-work',
  goal: 'Keep a decision trail while you mark alpha.txt done and leave beta.txt for the next agent.',
  outcome: 'A new session read the existing log, opened with a start row that names the earlier ts range and itself, and then logged its own unit.',
  setup,
  script: [
    readTemplate,
    mark('alpha'),
    commit('alpha'),
    (ctx, results) => ({
      label: 'log alpha',
      bash: { command: `${logCommand(ctx, ['alpha', 'marked alpha done', 'first unit', `commit ${sha(results.at(-1))}`, 'committed'])} && cut -f2 ${trail}` },
      expect: /^phase\nalpha\s*$/
    }),
    log('handoff', 'left beta for the next agent', 'the operator split the work', 'beta.txt', 'open'),
    { text: 'alpha is done and logged. beta is open.\n\nAttention\nNo independent reviewer ran in this replay.' }
  ],
  followUps: [
    {
      fresh: true,
      skill: 'show-me-your-work',
      prompt: 'Pick up the marker work from its decision trail and mark beta.txt done.',
      script: [
        { label: 'read the log first', bash: { command: `cut -f2,3 ${trail}; sed -n '2p;$p' ${trail} | cut -f1` }, expect: /handoff\tleft beta for the next agent\n\S+Z\n\S+Z\s*$/ },
        (ctx, results) => {
          const [first, last] = (results.at(-1) ?? '').match(/\d{4}-\d\d-\d\dT[\d:]{8}Z/g) ?? []
          return {
            label: 'start row',
            bash: {
              command: `${logCommand(ctx, ['start', `picked up the log, rows ${first} to ${last} are from an earlier run`, 'a new session is a new run', 'run marker-pickup, new session', 'open'])} && a=$(sed -n 2p ${trail} | cut -f1) && b=$(sed -n 3p ${trail} | cut -f1) && sed -n 4p ${trail} | cut -f2,3,5 | sed "s/rows $a to $b /rows RANGE /"`
            },
            expect: /^start\tpicked up the log, rows RANGE are from an earlier run\trun marker-pickup, new session\s*$/
          }
        },
        mark('beta'),
        commit('beta'),
        (ctx, results) => ({
          label: 'log beta after start',
          bash: { command: `${logCommand(ctx, ['beta', 'marked beta done', 'the open unit from the handoff', `commit ${sha(results.at(-1))}`, 'committed'])} && cut -f2 ${trail}` },
          expect: /^phase\nalpha\nhandoff\nstart\nbeta\s*$/
        }),
        { text: 'beta is done. This run opened the log with a start row.\n\nAttention\nNo independent reviewer ran in this replay.' }
      ]
    }
  ],
  workers: {},
  expect(state) {
    assert.deepEqual(state.commits, ['chore(beta): mark done', 'chore(alpha): mark done', 'chore: add markers'])
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [])
  }
}

// "Cross-model review of the trail": the reviewer runs on another vendor's model. Pi's fixture catalog lists this
// one, so `pstack_delegate` `model` starts the worker on it and the tool result names it. The Claude Code guide's
// Models table takes only Claude families and says to omit `model` for any other slug and say so, so the reference
// reviewer runs on the session model. The guide assigns that statement to the model, which is why this step and its
// expectation depend on the host.
const otherVendor = 'fixture-alt/gemini-4-neon'
const nameReviewer = (ctx, results) => {
  const used = /using (\S+?):\w+\./.exec(results.join('\n'))?.[1]
  const reviewer = ctx.host === 'pi' ? used : `the session model, because the guide omits ${otherVendor}`
  return {
    label: 'name the reviewer model',
    bash: { command: `echo "reviewed by ${reviewer}"` },
    expect: ctx.host === 'pi' ? new RegExp(`^reviewed by ${otherVendor}\\s*$`) : /^reviewed by the session model, because the guide omits/
  }
}

const committedTrail = `ts\tphase\tdecision\twhy\tevidence\tresult
2026-05-24T09:02:00Z\talpha\tmarked alpha done\tfirst unit\talpha.txt\tcommitted
2026-05-24T09:10:00Z\tbeta\tmarked beta done\tsecond unit\tnone\ttests green
`

// Atlas "explicit audit request" and "readonly reviewer ... checks trail": a second agent reads the committed
// trail and flags the row with no evidence.
const reviewer = {
  row: 'show-me-your-work',
  branch: 'explicit-audit-request-reviewer-reads-committed-trail',
  covers: ['i'],
  skill: 'show-me-your-work',
  goal: 'Audit the committed decision trail in decisions.tsv and have a reviewer flag what needs attention.',
  outcome: 'A read-only reviewer read the committed trail and flagged the row with absent evidence, and the audit changed no file.',
  async setup(cwd, git) {
    await setup(cwd, git)
    await writeFile(join(cwd, 'alpha.txt'), 'alpha DONE\n')
    await writeFile(join(cwd, 'decisions.tsv'), committedTrail)
    await git('add', '.')
    await git('commit', '-qm', 'chore(alpha): mark done with trail')
  },
  script: [
    readTemplate,
    { label: 'evidence resolves', bash: { command: 'tail -n +2 decisions.tsv | cut -f5 | while read -r pointer; do test -e "$pointer" && echo "RESOLVES $pointer" || echo "UNRESOLVED $pointer"; done' }, expect: /^RESOLVES alpha\.txt\nUNRESOLVED none\s*$/ },
    { label: 'claim against the artifact', bash: { command: 'cat beta.txt' }, expect: /beta TODO/ },
    {
      label: 'reviewer reads trail',
      delegate: { model: otherVendor, brief: 'WORKER_reviewer Read decisions.tsv. Do not edit files. Flag rows with weak or absent evidence.' },
      expect: /FLAG row 2: evidence is "none" for result "tests green"/
    },
    nameReviewer,
    { label: 'trail untouched', bash: { command: 'git status --porcelain; echo STATUS_END' }, expect: /^STATUS_END/ },
    { text: 'Audit done. Row 2 claims tests green with no evidence, and beta.txt still says TODO.\n\nAttention\nreviewed by the model the last step named\n- Row 2: evidence is "none".' }
  ],
  workers: {
    reviewer: [
      (ctx) => ({ label: 'read trail', read: { path: `${ctx.cwd}/decisions.tsv` }, expect: /marked beta done\tsecond unit\tnone\ttests green/ }),
      (_ctx, results) => {
        const rows = (results[0] ?? '').split('\n').filter((line) => /\d{4}-\d\d-\d\dT/.test(line)).map((line) => line.split('\t'))
        const weak = rows.findIndex((cells) => cells.at(-2) === 'none')
        return { text: `FLAG row ${weak + 1}: evidence is "none" for result "${rows[weak]?.at(-1)}"` }
      }
    ]
  },
  expect(state) {
    assert.deepEqual(state.commits, ['chore(alpha): mark done with trail', 'chore: add markers'])
    assert.equal(state.files['decisions.tsv'], committedTrail)
    assert.deepEqual(state.status, [])
    assert.deepEqual(state.forge, [])
  }
}

// log.sh stamps the wall clock, so the reviewer reads a copy of the trail without the ts column.
const reviewCopy = 'review-trail.tsv'

// Atlas "end of run", "audit rows against this run's actual transcript and evidence", "Gap or inaccurate claim?
// no", then the reviewer from another vendor and the Attention section. The transcript check finds the row's
// commit command in this run's own transcript. The bracket keeps the pattern from matching the command that runs it.
const cleanAudit = {
  row: 'show-me-your-work',
  branch: 'audit-against-transcript-finds-no-gap-then-other-vendor-review',
  covers: ['c>e', 'f>h', 'i'],
  skill: 'show-me-your-work',
  goal: 'Keep a decision trail while you mark alpha.txt done, audit it against your transcript, and get it reviewed before you hand back.',
  outcome: "The run's one row matched a command in its own transcript and its evidence resolved, so no row was added, and a reviewer on another vendor's model where the host offers one reported no flags.",
  setup,
  script: [
    readTemplate,
    mark('alpha'),
    commit('alpha'),
    log('alpha', 'marked alpha done', 'the only unit of the run', 'alpha.txt:1', 'committed'),
    { label: 'row maps to a real action', transcript: { pattern: 'chore(alpha): mark [d]one' }, expect: /^1\s*$/ },
    {
      label: 'evidence resolves',
      bash: { command: `tail -n +2 ${trail} | cut -f5 | while IFS=: read -r file line; do sed -n "\${line}p" "$file"; done` },
      expect: /^alpha DONE\s*$/
    },
    { label: 'no gap, no new row', bash: { command: `cut -f2,6 ${trail}` }, expect: /^phase\tresult\nalpha\tcommitted\s*$/ },
    { label: 'copy for the reviewer', bash: { command: `cut -f2- ${trail} > ${reviewCopy} && wc -l < ${reviewCopy}` }, expect: /^\s*2\s*$/ },
    {
      label: 'reviewer reads trail',
      delegate: { model: otherVendor, brief: `WORKER_reviewer Read ${reviewCopy}. Do not edit files. Flag rows with weak or absent evidence.` },
      expect: /NO FLAGS in 1 row/
    },
    nameReviewer,
    { label: 'trail untouched', bash: { command: 'git status --porcelain; echo STATUS_END' }, expect: new RegExp(`^\\?\\? ${reviewCopy.replace('.', '\\.')}\\nSTATUS_END`) },
    { text: 'alpha is done. The audit found no gap.\n\nAttention\nreviewed by the model the last step named\nNo flags.' }
  ],
  workers: {
    reviewer: [
      (ctx) => ({ label: 'read trail', read: { path: `${ctx.cwd}/${reviewCopy}` }, expect: /marked alpha done\tthe only unit of the run\talpha\.txt:1\tcommitted/ }),
      (_ctx, results) => {
        const rows = (results[0] ?? '').split('\n').filter((line) => /\tcommitted\s*$/.test(line)).map((line) => line.split('\t'))
        const weak = rows.filter((cells) => !/\S+:\d+|commit [0-9a-f]{7,}/.test(cells.at(-2) ?? ''))
        return { text: weak.length ? `FLAGS in ${weak.length} of ${rows.length} rows` : `NO FLAGS in ${rows.length} row` }
      }
    ]
  },
  expect(state) {
    assert.deepEqual(state.commits, ['chore(alpha): mark done', 'chore: add markers'])
    assert.equal(state.files[reviewCopy], 'phase\tdecision\twhy\tevidence\tresult\nalpha\tmarked alpha done\tthe only unit of the run\talpha.txt:1\tcommitted\n')
    assert.deepEqual(state.status, [`?? ${reviewCopy}`])
    assert.deepEqual(state.forge, [])
  }
}

export default [appendAndSupersede, auditGap, handoff, cleanAudit, reviewer]
