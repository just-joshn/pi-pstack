import { EventEmitter } from 'node:events'
import { vi } from 'vitest'

export const spawnMock = vi.fn()

const FAKE_PID = 9_100

/** What one fake process does: print, then exit, or fail to start, or run until it is killed. */
export type Reply = {
  stdout?: string
  stderr?: string
  status?: number
  startError?: Error
  /** Error reported by a child that did start. It still exits afterwards. */
  runtimeError?: Error
  /** Emit `close` even after a start error, as a real child can. */
  closeAfterStartError?: boolean
  hang?: boolean
  before?: () => void
}

export type Call = { file: string; args: string[]; cwd: string | undefined }

export class FakeChild extends EventEmitter {
  readonly stdout = Object.assign(new EventEmitter(), { setEncoding: () => undefined })
  readonly stderr = Object.assign(new EventEmitter(), { setEncoding: () => undefined })
  readonly signals: NodeJS.Signals[] = []
  pid: number | undefined = FAKE_PID

  kill(signal: NodeJS.Signals) {
    this.signals.push(signal)
    this.emit('close', null, signal)
    return true
  }

  play(reply: Reply) {
    setImmediate(() => {
      if (reply.startError) {
        this.pid = undefined
        this.emit('error', reply.startError)
        if (reply.closeAfterStartError) this.emit('close', null, null)
        return
      }
      if (reply.runtimeError) this.emit('error', reply.runtimeError)
      reply.before?.()
      if (reply.hang) return
      if (reply.stdout) this.stdout.emit('data', reply.stdout)
      if (reply.stderr) this.stderr.emit('data', reply.stderr)
      this.emit('close', reply.status ?? 0, null)
    })
  }
}

/** Route every spawn through `handler`. Calls are recorded in order. */
export const fakeProcesses = (handler: (call: Call) => Reply) => {
  const calls: Call[] = []
  const children: FakeChild[] = []
  spawnMock.mockImplementation((file: string, args: string[], options?: { cwd?: string }) => {
    const call = { file, args, cwd: options?.cwd }
    calls.push(call)
    const child = new FakeChild()
    children.push(child)
    child.play(handler(call))
    return child
  })
  return { calls, children }
}
