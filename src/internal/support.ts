import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  truncateHead
} from '@earendil-works/pi-coding-agent'

import { isRecord, stringEnum } from '../lib/validation.ts'

export { stringEnum }
export const agentDir = () => getAgentDir()
export const piBin = () => process.env.PSTACK_PI_BIN ?? 'pi'
export const artifacts = (ctx: ExtensionContext) =>
  join(agentDir(), 'pstack', 'sessions', ctx.sessionManager.getSessionId())
export const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2))
const TRUNCATION_NOTICE = '\n[Output truncated. Request a narrower result or read the listed artifacts.]'
const PRIVATE_FILE_MODE = 0o600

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
export const hasErrorCode = (error: unknown, code: string) => isRecord(error) && error.code === code
export async function atomicWrite(path: string, data: string) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  const file = await open(temporary, 'wx', PRIVATE_FILE_MODE)
  try {
    try {
      await file.writeFile(data)
    } finally {
      await file.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true }).catch((cleanupError: unknown) => {
      throw new AggregateError([error, cleanupError], 'Atomic write and cleanup failed', {
        cause: error
      })
    })
    throw error
  }
}
export function tsvRow(values: unknown[]) {
  const cells = values.map((value) => {
    const cell = String(value).replaceAll(/[\t\r\n]/g, ' ')
    return /^[=+@-]/.test(cell.trimStart()) ? `'${cell}` : cell
  })
  return `${cells.join('\t')}\n`
}
export type Notify = (ctx: ExtensionContext, message: string) => void
export const notifier =
  (pi: ExtensionAPI): Notify =>
  (ctx, message) => {
    if (ctx.hasUI) ctx.ui.notify(message, 'info')
    else pi.sendMessage({ customType: 'pstack-output', content: message, display: true })
  }
