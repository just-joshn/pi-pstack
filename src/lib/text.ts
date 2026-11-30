import { stripTerminalSequences } from '@earendil-works/pi-tui'

const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu
const LINE_BREAKS = new Set(['\n', '\t'])

export function sanitizeTerminal(value: string, limit: number) {
  return stripTerminalSequences(value)
    .replace(CONTROL, (char) => (LINE_BREAKS.has(char) ? char : ' '))
    .slice(0, limit)
}
