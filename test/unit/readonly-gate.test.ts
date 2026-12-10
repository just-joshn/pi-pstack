import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { describe, expect, it } from 'vitest'
import { READONLY_TOOLS, readonlyCommandProblem, registerReadonlyGate, tokenize } from '../../src/readonly-gate.ts'

const ALLOWED = [
  'git log --oneline -5',
  'git -C ../other diff HEAD~1 -- src',
  'git --no-pager show HEAD:README.md',
  "rg -n 'foo$' src",
  "rg 'a|b' src",
  'git log | head -20',
  'cat a.ts | wc -l',
  "find . -name '*.ts' -type f",
  'ls src/*.ts',
  'sort -u names.txt',
  'git log --oneline --stat',
  'git diff --name-only HEAD~1',
  'echo hi'
]

const REFUSED: readonly (readonly [string, string])[] = [
  ['echo x > f', 'the command uses `>`'],
  ['cat <<EOF', 'the command uses `<`'],
  ['cd x && git log', 'the command uses `&`'],
  ['git log; rm x', 'the command uses `;`'],
  ['rg a||rm', 'the command uses `||`'],
  ['git log $(id)', 'the command uses `$`'],
  ['git log `id`', 'the command uses a backtick'],
  ['git log\nrm x', 'the command uses a newline'],
  ['(git log)', 'the command uses `(`'],
  ['rg "a$b"', 'the command uses expansion inside double quotes'],
  ["echo 'open", 'the command uses an unterminated quote'],
  ['rm -rf /', '`rm` is not on the read-only command list'],
  ['/bin/rm x', '`/bin/rm` is not on the read-only command list'],
  ['FOO=1 git log', '`FOO=1` is not on the read-only command list'],
  ['git commit -m x', 'git commit is not a read-only git command'],
  ['git -c core.pager=sh log', 'git -c is not a read-only git command'],
  ['git', 'git needs a read-only subcommand'],
  ['git diff --output=x', '`git --output=x` can write files or run programs'],
  ['git grep -O foo', '`git -O` can write files or run programs'],
  ['find . -delete', '`find -delete` can write files or run programs'],
  ['find . -exec rm {} ;', 'the command uses `{`'],
  ['find . -exec rm x ;', 'the command uses `;`'],
  ['find . -name *.ts', 'quote glob patterns passed to find'],
  ['rg --pre cat x', '`rg --pre` can write files or run programs'],
  ['sort -uo out f', '`sort -uo` can write files or run programs'],
  ['tree -o f', '`tree -o` can write files or run programs'],
  ['git log | ', 'an empty pipeline segment'],
  ['git grep -lOrm needle', '`git -lOrm` can write files or run programs'],
  ['git grep -l --op=rm needle', '`git --op=rm` can write files or run programs'],
  ['git grep --open-files-in-pag=rm x', '`git --open-files-in-pag=rm` can write files or run programs'],
  ['sort {--output=out,in.txt}', 'the command uses `{`'],
  ['find v {-delete,-print}', 'the command uses `{`'],
  ['git log -1 {--output=out,-p}', 'the command uses `{`'],
  ['sort --out\\\nput=out in', 'the command uses a newline'],
  ['sort "--out\\\nput=out" in', 'the command uses a newline'],
  ['sort --outp=out in', '`sort --outp=out` can write files or run programs'],
  ['sort --co=sh f', '`sort --co=sh` can write files or run programs'],
  ['tree -R -L 1 -H . sub', '`tree -R` can write files or run programs'],
  ['git log --textconv -p', '`git --textconv` can write files or run programs']
]

describe('read-only bash gate', () => {
  it('[CC-SUB-READONLY] allows read-only pipelines', () => {
    for (const command of ALLOWED) expect(readonlyCommandProblem(command), command).toBeUndefined()
  })

  it('[CC-SUB-READONLY] refuses writes, shell escapes, unknown commands, and anything it cannot model', () => {
    for (const [command, reason] of REFUSED) expect(readonlyCommandProblem(command), command).toBe(reason)
  })

  it('[CC-SUB-READONLY] tokenizes quotes and escapes the way bash does', () => {
    const words = tokenize(`rg -e 'a b' "c d" e\\ f | wc`).segments.map((s) => s.map((w) => w.text))
    expect(words).toEqual([['rg', '-e', 'a b', 'c d', 'e f'], ['wc']])
  })

  it('[CC-SUB-READONLY] blocks every non-allowlisted tool and unsafe bash through tool_call', () => {
    let handler: ((event: unknown) => unknown) | undefined
    const on = (_name: string, fn: (event: unknown) => unknown) => {
      handler = fn
    }
    const pi: ExtensionAPI = Object.assign(Object.create(null), { on })
    registerReadonlyGate(pi)
    const call = (toolName: string, input: Record<string, unknown>) => handler?.({ type: 'tool_call', toolName, input })
    expect(READONLY_TOOLS).toEqual(['read', 'grep', 'find', 'ls', 'bash'])
    expect(call('write', { path: 'x', content: 'y' })).toEqual({
      block: true,
      reason: 'Read-only task: write is not available.'
    })
    expect(call('read', { path: 'x' })).toBeUndefined()
    expect(call('bash', { command: 'git status' })).toBeUndefined()
    expect(call('bash', { command: 'touch x' })).toMatchObject({ block: true })
  })
})
