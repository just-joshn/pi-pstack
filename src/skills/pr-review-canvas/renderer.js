const minMovedLines = 3
const maxMoveSpan = 40
const moveMatchRatio = 0.7
const emptyDiffMarkup = '<div style="padding:12px;color:#777;font-size:12px;">No diff data</div>'

function toggle(hdr) {
  const body = hdr.nextElementSibling,
    chevron = hdr.querySelector('.chev')
  body.classList.toggle('open')
  chevron.classList.toggle('open')
}

function isImport(line) {
  const code = line.replace(/^[+ -]/, '').trim()
  return code.startsWith('import ') || code.startsWith('import{') || code.startsWith('} from ')
}

function isWhitespaceOnly(del, add) {
  return del.replace(/^-/, '').replace(/\s/g, '') === add.replace(/^\+/, '').replace(/\s/g, '')
}

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function normWs(s) {
  return s.replace(/\s+/g, ' ').trim()
}

function toLines(input) {
  if (!input) return []
  if (Array.isArray(input)) return input
  if (typeof input === 'string') return input.split('\n')
  return []
}

function collectMoveGroup(entries, start, taken) {
  const group = [start]
  for (let index = start + 1; index < entries.length && index - start < maxMoveSpan; index++) {
    if (!entries[index].consecutive || taken[index]) break
    group.push(index)
  }
  return group
}

function normalizeGroup(entries, group) {
  return group.map((index) => normWs(entries[index].code))
}

function countMatchingLines(delCodes, addCodes) {
  const compared = Math.min(delCodes.length, addCodes.length)
  let matches = 0
  for (let index = 0; index < compared; index++) {
    if (delCodes[index] === addCodes[index]) matches++
  }
  return { compared, matches }
}

function findMoveMatch(dels, adds, start, moves) {
  const delGroup = collectMoveGroup(dels, start, moves.movedDels)
  if (delGroup.length < minMovedLines) return null
  const delCodes = normalizeGroup(dels, delGroup)
  for (let addStart = 0; addStart < adds.length; addStart++) {
    if (moves.movedAdds[addStart]) continue
    const addGroup = collectMoveGroup(adds, addStart, moves.movedAdds)
    if (addGroup.length < minMovedLines) continue
    const addCodes = normalizeGroup(adds, addGroup)
    const { compared, matches } = countMatchingLines(delCodes, addCodes)
    if (matches >= minMovedLines && matches >= compared * moveMatchRatio) {
      return { delGroup, addGroup, delCodes, addCodes, compared }
    }
  }
  return null
}

function markMoved(moves, match) {
  const movedDels = { ...moves.movedDels }
  const movedAdds = { ...moves.movedAdds }
  for (let index = 0; index < match.compared; index++) {
    const exact = match.delCodes[index] === match.addCodes[index]
    movedDels[match.delGroup[index]] = { exact }
    movedAdds[match.addGroup[index]] = { exact }
  }
  return { movedDels, movedAdds }
}

function detectMoves(dels, adds) {
  let moves = { movedDels: {}, movedAdds: {} }
  for (let delStart = 0; delStart < dels.length; delStart++) {
    if (moves.movedDels[delStart]) continue
    const match = findMoveMatch(dels, adds, delStart, moves)
    if (match) moves = markMoved(moves, match)
  }
  return moves
}

function sameWhitespaceShape(dels, adds) {
  if (dels.length !== adds.length) return false
  for (let index = 0; index < dels.length; index++) {
    if (!isWhitespaceOnly(dels[index], adds[index])) return false
  }
  return true
}

function filterDiffLines(lines) {
  return lines.filter((line) => {
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('@@') || line.startsWith('diff '))
      return true
    return !isImport(line)
  })
}

function collapseWhitespaceOnly(lines) {
  const output = []
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].startsWith('-')) {
      const dels = [lines[index]]
      let addStart = index + 1
      while (addStart < lines.length && lines[addStart].startsWith('-')) {
        dels.push(lines[addStart])
        addStart++
      }
      const adds = []
      let nextStart = addStart
      while (nextStart < lines.length && lines[nextStart].startsWith('+')) {
        adds.push(lines[nextStart])
        nextStart++
      }
      if (sameWhitespaceShape(dels, adds)) {
        for (const add of adds) output.push(` ${add.slice(1)}`)
        index = nextStart - 1
        continue
      }
    }
    output.push(lines[index])
  }
  return output
}

function readHunkStart(line) {
  const match = line.match(/@@ -(\d+)(?:,\d+)? \+(\d+)/)
  if (!match) return null
  return { oldLine: Number.parseInt(match[1], 10), newLine: Number.parseInt(match[2], 10) }
}

function nextState(state, changes) {
  return { ...state, ...changes }
}

function readHunk(line, state) {
  const start = readHunkStart(line)
  const entry = { type: 'hunk', text: line }
  const positioned = start ? nextState(state, { oldLine: start.oldLine, newLine: start.newLine }) : state
  return { entry, state: nextState(positioned, { previousDel: false, previousAdd: false }) }
}

function readAdd(line, state) {
  const entry = { type: 'add', code: line.slice(1), newLine: state.newLine, consecutive: state.previousAdd }
  return { entry, state: nextState(state, { newLine: state.newLine + 1, previousAdd: true, previousDel: false }) }
}

function readDel(line, state) {
  const entry = { type: 'del', code: line.slice(1), oldLine: state.oldLine, consecutive: state.previousDel }
  return { entry, state: nextState(state, { oldLine: state.oldLine + 1, previousDel: true, previousAdd: false }) }
}

function readContext(line, state) {
  const code = line.startsWith(' ') ? line.slice(1) : line
  const entry = { type: 'ctx', code, oldLine: state.oldLine, newLine: state.newLine }
  return {
    entry,
    state: nextState(state, {
      oldLine: state.oldLine + 1,
      newLine: state.newLine + 1,
      previousDel: false,
      previousAdd: false
    })
  }
}

function readStep(line, state) {
  if (line.startsWith('@@')) return readHunk(line, state)
  if (line.startsWith('+')) return readAdd(line, state)
  if (line.startsWith('-')) return readDel(line, state)
  return readContext(line, state)
}

function parseDiff(lines) {
  const output = { parsed: [], dels: [], adds: [] }
  let state = { oldLine: 0, newLine: 0, previousDel: false, previousAdd: false }
  for (const line of lines) {
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('diff ')) continue
    const step = readStep(line, state)
    state = step.state
    output.parsed.push(step.entry)
    if (step.entry.type === 'add') output.adds.push(step.entry)
    if (step.entry.type === 'del') output.dels.push(step.entry)
  }
  return output
}

function renderHunkRow(entry) {
  return `<tr class="diff-hunk"><td class="diff-ln"></td><td class="diff-ln"></td><td class="diff-code">${esc(entry.text)}</td></tr>`
}

function renderAddRow(entry, moved) {
  const cls = moved ? (moved.exact ? 'diff-moved-add' : 'diff-moved-add-edited') : 'diff-add'
  return `<tr class="${cls}"><td class="diff-ln"></td><td class="diff-ln">${entry.newLine}</td><td class="diff-code">${esc(entry.code)}</td></tr>`
}

function renderDelRow(entry, moved) {
  const cls = moved ? (moved.exact ? 'diff-moved-del' : 'diff-moved-del-edited') : 'diff-del'
  return `<tr class="${cls}"><td class="diff-ln">${entry.oldLine}</td><td class="diff-ln"></td><td class="diff-code">${esc(entry.code)}</td></tr>`
}

function renderContextRow(entry) {
  return `<tr class="diff-ctx"><td class="diff-ln">${entry.oldLine}</td><td class="diff-ln">${entry.newLine}</td><td class="diff-code">${esc(entry.code)}</td></tr>`
}

function renderRow(entry, moves, output) {
  if (entry.type === 'hunk') return renderHunkRow(entry)
  if (entry.type === 'add') return renderAddRow(entry, moves.movedAdds[output.adds.indexOf(entry)])
  if (entry.type === 'del') return renderDelRow(entry, moves.movedDels[output.dels.indexOf(entry)])
  return renderContextRow(entry)
}

/**
 * renderDiff(target, diffInput)
 *   target: DOM element, string ID, or CSS selector
 *   diffInput: array of diff lines, OR a single string (will be split on \n)
 */
function renderDiff(target, diffInput) {
  const el = typeof target === 'string' ? document.getElementById(target) || document.querySelector(target) : target
  if (!el) return

  const lines = toLines(diffInput)
  if (!lines.length) {
    el.innerHTML = emptyDiffMarkup
    return
  }

  const output = parseDiff(collapseWhitespaceOnly(filterDiffLines(lines)))
  const moves = detectMoves(output.dels, output.adds)
  const rows = output.parsed.map((entry) => renderRow(entry, moves, output))
  el.innerHTML = `<table class="diff-table"><tbody>${rows.join('')}</tbody></table>`
}

Object.assign(window, { toggle, renderDiff })
window.toggleBP = toggle

document.addEventListener('DOMContentLoaded', () => {
  const payload = document.getElementById('pr-diffs-json')
  if (!payload) return
  const targets = document.querySelectorAll('[data-diff]')
  let prDiffs = null
  try {
    prDiffs = JSON.parse(payload.textContent || '')
  } catch {
    for (const target of targets) target.textContent = 'Could not read PR diff data.'
    return
  }
  if (!prDiffs) return
  for (const el of targets) {
    const key = el.getAttribute('data-diff')
    if (key && Object.hasOwn(prDiffs, key)) {
      renderDiff(el, prDiffs[key])
    }
  }
})
