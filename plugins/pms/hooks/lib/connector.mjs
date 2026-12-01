// Reading a tool call as a board call: shared by pm-sync.mjs and pm-heartbeat.mjs.

/** Group tools take { action, arguments }; one tool per action carries them at the top level. */
export const AUTO_CONNECTOR = 'auto'
export const GROUP_TOOLS = new Set(['boards', 'items', 'inbox', 'files', 'structure', 'automations', 'admin', 'recycle_bin'])

/**
 * The tool name after the connector prefix, or null when the call is not the board's. With
 * `connector: auto` any MCP server name counts (Codex and Grok name the server whatever the
 * person chose): the mirror keeps only responses about this board, so another server's
 * look-alike tool changes no card.
 */
export function connectorSuffix(config, toolName) {
  if (config.connector === AUTO_CONNECTOR) return /^mcp__.+__([A-Za-z0-9_]+)$/.exec(toolName)?.[1] ?? null
  return toolName.startsWith(config.connector) ? toolName.slice(config.connector.length) : null
}

/** The board call a tool name and input describe, in either tool layout, or null. */
export function connectorCall(config, toolName, toolInput) {
  const suffix = connectorSuffix(config, toolName)
  if (!suffix) return null
  if (GROUP_TOOLS.has(suffix)) {
    const action = typeof toolInput?.action === 'string' ? toolInput.action : ''
    return action ? { action, args: toolInput?.arguments ?? {} } : null
  }
  return { action: suffix, args: toolInput ?? {} }
}
