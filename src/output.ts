import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from '@earendil-works/pi-coding-agent'

/** Stated in every tool description, as docs/extensions.md#output-truncation asks. */
const BYTES_PER_KB = 1024
export const OUTPUT_LIMIT_NOTE = `Output is truncated to ${DEFAULT_MAX_BYTES / BYTES_PER_KB}KB or ${DEFAULT_MAX_LINES} lines.`

/** Pi's head truncation at its default ceiling, with a notice saying where the rest is. */
export function boundedText(text: string, rest = 'Narrow the request to see the rest.'): string {
  const truncated = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES })
  return truncated.truncated ? `${truncated.content}\n\n[Output truncated. ${rest}]` : truncated.content
}
