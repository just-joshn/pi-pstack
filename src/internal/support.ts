import { Buffer } from 'node:buffer'
import { join } from 'node:path'

import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  truncateHead
} from '@earendil-works/pi-coding-agent'

import { AUTHORIZATION_ENTRY, type AuthorizationEntry } from '../lib/audit.ts'

export const piBin = () => process.env.PSTACK_PI_BIN ?? 'pi'
export const artifacts = (ctx: ExtensionContext) =>
  join(getAgentDir(), 'pstack', 'sessions', ctx.sessionManager.getSessionId())
export const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2))
const TRUNCATION_NOTICE = '\n[Output truncated. Request a narrower result or read the listed artifacts.]'

export function result(value: unknown) {
  const output = text(value) ?? ''
  const first = truncateHead(output)
  const bounded = first.truncated
    ? truncateHead(first.content, {
        maxBytes: DEFAULT_MAX_BYTES - Buffer.byteLength(TRUNCATION_NOTICE),
        maxLines: DEFAULT_MAX_LINES - 1
      }).content + TRUNCATION_NOTICE
    : output
  return { content: [{ type: 'text' as const, text: bounded }], details: undefined }
}
export function fail(message: string): never {
  throw new Error(message)
}
export function unreachable(value: never): never {
  throw new Error(`Unhandled case: ${String(value)}`)
}
export function tsvRow(values: unknown[]) {
  const cells = values.map((value) => {
    const cell = String(value).replaceAll(/[\t\r\n]/g, ' ')
    return /^[=+@-]/.test(cell.trimStart()) ? `'${cell}` : cell
  })
  return `${cells.join('\t')}\n`
}
export function appendAuthorization(pi: ExtensionAPI, entry: AuthorizationEntry) {
  pi.appendEntry(AUTHORIZATION_ENTRY, entry)
}
export type Notify = (ctx: ExtensionContext, message: string) => void
export const notifier =
  (pi: ExtensionAPI): Notify =>
  (ctx, message) => {
    if (ctx.hasUI) ctx.ui.notify(message, 'info')
    else pi.sendMessage({ customType: 'pstack-output', content: message, display: true })
  }
