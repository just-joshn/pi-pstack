import { spawn } from 'node:child_process'

/**
 * Kill a worker process together with every process in its group.
 *
 * Resolves once the kill request is out and never rejects: the caller only uses
 * this to clean up a worker that may already have exited.
 */
export const killGroup = (pid: number) =>
  new Promise<void>((resolve) => {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore' })
        .on('error', () => resolve())
        .on('exit', () => resolve())
      return
    }
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // The group is already gone.
    }
    resolve()
  })
