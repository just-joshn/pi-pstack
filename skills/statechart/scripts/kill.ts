import { spawn } from 'node:child_process'

/**
 * Kill a worker process together with every process in its group.
 *
 * Resolves when the kill request is out or the group is already gone (ESRCH),
 * and rejects on unexpected POSIX kill errors such as EPERM or EINVAL.
 */
export const killGroup = (pid: number) =>
  new Promise<void>((resolve, reject) => {
    if (!Number.isInteger(pid) || pid <= 1) return resolve()
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore' })
        .on('error', () => resolve())
        .on('exit', () => resolve())
      return
    }
    try {
      process.kill(-pid, 'SIGKILL')
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) return reject(error)
    }
    resolve()
  })
