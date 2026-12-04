// The one place a hook talks to the board, and only with a hook key. It speaks the same
// MCP endpoint the agent's connector does, one tools/call per request, and it can reach
// only the hook tools the server allows that key (heartbeat, my_claims, next_work,
// list_notifications). Every call is bounded by a short timeout and never throws: a hook
// must not slow or break the agent's work because the board is slow or away.
export const DEFAULT_MCP_URL = 'https://pm.digitalresearchgroup.com/api/v1/platform-mcp'
export const CALL_TIMEOUT_MS = 4000
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The board address the key may be sent to, or null. https only, except loopback http
 * for a local server. A value that is still an unexpanded ${...} placeholder is ignored.
 */
export function safeUrl(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('${')) return null
  let url
  try { url = new URL(value.trim()) } catch { return null }
  if (url.username || url.password) return null
  if (url.protocol === 'https:') return url.href
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return url.href
  return null
}

/** The first usable address: the config's, the plugin's option, the --url argument, then the default. */
export function resolveUrl({ config, env = {}, argv = [] } = {}) {
  const at = argv.indexOf('--url')
  const candidates = [config?.claims?.url, env.CLAUDE_PLUGIN_OPTION_MCP_URL, at === -1 ? null : argv[at + 1], DEFAULT_MCP_URL]
  for (const candidate of candidates) {
    const url = safeUrl(candidate)
    if (url) return url
  }
  return DEFAULT_MCP_URL
}

let nextId = 0

/**
 * Call one hook tool. Resolves to { ok: true, data } or { ok: false, reason }, where
 * reason is a short fixed phrase (never server text, which is board data).
 */
export async function callTool({ url, key, name, args = {}, timeoutMs = CALL_TIMEOUT_MS, fetchImpl = globalThis.fetch, version = '0' }) {
  const target = safeUrl(url)
  if (!target) return { ok: false, reason: 'no safe board address' }
  if (!key) return { ok: false, reason: 'no hook key' }
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'this Node has no fetch' }
  let response
  try {
    response = await fetchImpl(target, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'user-agent': `pms-plugin-hook/${version}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++nextId, method: 'tools/call', params: { name, arguments: args } }),
    })
  } catch (error) {
    return { ok: false, reason: error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'the board did not answer in time' : 'the board could not be reached' }
  }
  if (response.status === 401) return { ok: false, reason: 'the hook key was refused', refused: true }
  if (response.status === 429) return { ok: false, reason: 'rate limited' }
  if (!response.ok) return { ok: false, reason: `the board answered ${response.status}` }
  let message
  try { message = await response.json() } catch { return { ok: false, reason: 'the board sent an unreadable answer' } }
  // `unavailable`: this key may not call the tool at all. `rejected`: the board answered and said no.
  // Both are answers, not outages: the caller must not read either as a renewal.
  if (message?.error) return { ok: false, reason: message.error?.message === 'Tool not available' ? 'this connection does not hold that tool' : 'the board refused the call', unavailable: message.error?.message === 'Tool not available', rejected: true }
  const result = message?.result
  const text = Array.isArray(result?.content) ? result.content.find((part) => typeof part?.text === 'string')?.text : null
  const limited = typeof text === 'string' && text.startsWith('Rate limited')
  if (result?.isError) return { ok: false, reason: limited ? 'rate limited' : 'the board refused the call', rejected: !limited }
  try { return { ok: true, data: JSON.parse(text) } } catch { return { ok: false, reason: 'the board sent an unreadable answer' } }
}
