import { extname, isAbsolute } from 'node:path'

export const isNodeScript = (bin: string) => isAbsolute(bin) && /^(?:\.cjs|\.mjs|\.js)$/i.test(extname(bin))

export function piCommand(bin: string, args: string[]): [file: string, args: string[]] {
  if (isNodeScript(bin)) return [process.execPath, ['--', bin, ...args]]
  return [bin, args]
}
