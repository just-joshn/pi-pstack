import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { mcpGrantFlag, parseMcpGrant, readMcpJson } from '../lib/mcp-access.ts'

export default function (pi: ExtensionAPI) {
  pi.registerFlag(mcpGrantFlag, { type: 'string', description: 'File of MCP servers approved for this worker' })
  pi.on('session_start', async () => {
    const path = pi.getFlag(mcpGrantFlag)
    if (typeof path !== 'string') return
    const grant = parseMcpGrant(await readMcpJson(path))
    for (const [name, config] of Object.entries(grant)) pi.registerMcpServer(name, config)
  })
}
