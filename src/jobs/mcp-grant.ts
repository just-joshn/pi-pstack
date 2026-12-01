import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { mcpGrantFlag, parseMcpGrant, readMcpJson } from '../lib/mcp-access.ts'

/**
 * Loaded only by write workers that pstack_delegate granted project MCP servers. It registers exactly the
 * approved entries from the grant file; the checkout's own .pi/mcp.json stays unread because the worker
 * does not trust it. An unreadable or invalid grant throws, so no server starts.
 */
export default function (pi: ExtensionAPI) {
  pi.registerFlag(mcpGrantFlag, { type: 'string', description: 'File of MCP servers approved for this worker' })
  pi.on('session_start', async () => {
    const path = pi.getFlag(mcpGrantFlag)
    if (typeof path !== 'string') return
    const grant = parseMcpGrant(await readMcpJson(path))
    for (const [name, config] of Object.entries(grant)) pi.registerMcpServer(name, config)
  })
}
