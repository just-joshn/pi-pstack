"""Rewrites each diagrammed row's verdict in docs/atlas-coverage.md from docs/branch-ledger.md."""
import re
from collections import defaultdict

ledger = open('docs/branch-ledger.md').read()
stats = defaultdict(lambda: {'atlas': 0, 'source': 0, 'replay': 0, 'test': 0, 'difference': 0, 'decisions': set()})
for line in ledger.splitlines():
    m = re.match(r'^\| `([^`]+)` \| `([^`]+)` \| .* \| (replay|test|reference|blocked|difference)(?: \(approved (D\d+)\))? \| .* \|$', line)
    if not m:
        continue
    section, branch, status, decision = m.groups()
    row = stats[section]
    row['source' if branch == 'source' else 'atlas'] += 1
    row[status] += 1
    if decision:
        row['decisions'].add(decision)

def count(number, noun):
    return f'{number} {noun}' + ('' if number == 1 else 's')


def verdict(section, row):
    label = 'Approved difference' if row['difference'] else 'Verified'
    parts = [f"{row['replay']} replayed on Pi and the Claude Code reference"]
    if row['test']:
        parts.append(f"{row['test']} checked by a named test")
    if row['difference']:
        names = ', '.join(sorted(row['decisions'], key=lambda d: int(d[1:])))
        parts.append(f"{count(row['difference'], 'approved difference')} ({names}, `docs/approved-differences.md`)")
    extra = f" and {count(row['source'], 'source-level step')}" if row['source'] else ''
    module = f" Scenarios and ledger entries: `scripts/scenarios/{section}.mjs`." if section else ''
    return f"**{label}**. `docs/branch-ledger.md` accounts for {'the' if row['atlas'] == 1 else 'all'} {count(row['atlas'], 'atlas branch').replace('branchs', 'branches')}{extra}: {', '.join(parts)}.{module}"

table = open('docs/atlas-coverage.md').read().split('\n')
for i, line in enumerate(table):
    m = re.match(r'^\| `([^`]+)`( default role table)? \|', line)
    if not m or m.group(1) not in stats:
        continue
    cells = line.split(' | ')
    if m.group(2):
        cells[-1] = '**Approved difference**. Pi resolves role seats, budget effort, and the judge pool in `pstack_delegate`, approved as D4 in `docs/approved-differences.md`. `test/unit/models.test.ts` and `test/integration/delegate-model.test.ts` check ordered seats, alias seats, supported effort, the other-vendor judge, a named model, and its fallback. |'
    else:
        cells[-1] = verdict(m.group(1), stats[m.group(1)]) + ' |'
    table[i] = ' | '.join(cells)
open('docs/atlas-coverage.md', 'w').write('\n'.join(table))
print({k: (v['atlas'], v['replay'], v['test'], v['difference']) for k, v in stats.items()})
