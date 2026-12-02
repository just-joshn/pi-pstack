import { SUPPORTED_LEAN } from './ir.ts'
import leanPin from './lean-pin.json' with { type: 'json' }

export type PlatformKey = 'darwin_aarch64' | 'darwin_x86_64' | 'linux_x86_64' | 'linux_aarch64'

export type LeanRelease = {
  version: string
  assets: Record<PlatformKey, { filename: string; sha256: string }>
}

export const SUPPORTED_RELEASES: Readonly<Record<string, LeanRelease>> = { [SUPPORTED_LEAN]: leanPin }

export function parseLeanToolchain(raw: string): string {
  const line = raw
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0 && !entry.startsWith('#'))
  if (!line) throw new Error('lean-toolchain is empty.')
  const colon = line.lastIndexOf(':')
  const tag = colon === -1 ? line : line.slice(colon + 1)
  if (!tag) throw new Error(`Cannot read Lean version from lean-toolchain entry ${line}.`)
  return tag.startsWith('v') ? tag : `v${tag}`
}

export function assertSupportedLean(version: string): string {
  if (!Object.hasOwn(SUPPORTED_RELEASES, version))
    throw new Error(`Unsupported Lean toolchain ${version}. statechart supports only ${SUPPORTED_LEAN}.`)
  return version
}

export function platformKeyOf(input: { platform: string; arch: string }): PlatformKey | undefined {
  if (input.platform === 'darwin' && input.arch === 'arm64') return 'darwin_aarch64'
  if (input.platform === 'darwin' && input.arch === 'x64') return 'darwin_x86_64'
  if (input.platform === 'linux' && input.arch === 'x64') return 'linux_x86_64'
  if (input.platform === 'linux' && input.arch === 'arm64') return 'linux_aarch64'
  return undefined
}

export function miseLeanTool(input: { version: string; platform: PlatformKey }): string | undefined {
  const release = Object.hasOwn(SUPPORTED_RELEASES, input.version) ? SUPPORTED_RELEASES[input.version] : undefined
  if (!release) return undefined
  const asset = release.assets[input.platform]
  const bare = input.version.replace(/^v/, '')
  const url = `https://github.com/leanprover/lean4/releases/download/${input.version}/${asset.filename}`
  return `http:lean[url=${url},checksum=sha256:${asset.sha256}]@${bare}`
}
