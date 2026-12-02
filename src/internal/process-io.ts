import type { ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

import { hasErrorCode } from '../lib/validation.ts'
import { signalGroup } from './worker-lease.mjs'

const LINE_FEED = 0x0a

export function signalChildGroup(child: ChildProcess, sig: NodeJS.Signals, onSignalError: () => void) {
  if (process.platform !== 'win32' && child.pid) {
    if (signalGroup(child.pid, sig) !== undefined) onSignalError()
    return
  }
  try {
    child.kill(sig)
  } catch (error) {
    if (!hasErrorCode(error, 'ESRCH')) onSignalError()
  }
}

export interface LineFraming {
  push(chunk: Buffer, shouldStop: () => boolean): void
  flush(): string
}

export function createLineFraming(
  limitBytes: number,
  onLine: (line: string) => void,
  onOverflow: () => void
): LineFraming {
  const decoder = new StringDecoder('utf8')
  let buffer = ''
  let bytes = 0
  return {
    push(chunk, shouldStop) {
      for (let offset = 0; offset < chunk.length && !shouldStop(); ) {
        const newline = chunk.indexOf(LINE_FEED, offset)
        const end = newline === -1 ? chunk.length : newline
        bytes += end - offset
        if (bytes > limitBytes) {
          onOverflow()
          break
        }
        buffer += decoder.write(chunk.subarray(offset, end))
        if (newline === -1) break
        const line = (buffer + decoder.end()).replace(/\r$/, '')
        buffer = ''
        bytes = 0
        onLine(line)
        offset = newline + 1
      }
    },
    flush() {
      const pending = buffer + decoder.end()
      buffer = ''
      bytes = 0
      return pending
    }
  }
}
