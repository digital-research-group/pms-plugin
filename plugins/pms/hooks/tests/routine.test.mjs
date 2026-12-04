// The heartbeat hook against the board's agent routine: take_next and claim tokens, a hook
// key that may or may not call heartbeat, lost and stop, several accounts on one machine,
// and the outbox rule for a card that is no longer this session's.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { dropForCards, OUTBOX_RELATIVE, queueWrite, readOutbox, withoutClaim } from '../lib/outbox.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const HEARTBEAT = join(HERE, '..', 'pm-heartbeat.mjs')
const SYNC = join(HERE, '..', 'pm-sync.mjs')
const BOARD = '5e1f0c2a-7b3d-4c8e-9a10-2f4b6d8e0a11'
const CARD = '11111111-2222-4333-8444-555555555555'
const OTHER = '66666666-7777-4888-8999-aaaaaaaaaaaa'
const CONNECTOR = 'mcp__claude_ai_Project_Management_System__'
const KEY = `pmhk_${'k'.repeat(43)}_abc123`
// A claim token as the board makes them: eight characters. Never to be found on disk.
const TOKEN = 'Zq7Xw2Lp'
const T0 = Date.parse('2026-12-01T09:00:00.000Z')
const MINUTE = 60_000

const config = (url) => [
  '---', 'enabled: true', 'board:', '  name: Acme Web', `  id: ${BOARD}`, '  owner: Alex',
  'lanes:', '  Queue: 8c4d3e5f-6a7b-4c8d-ae9f-1a2b3c4d5e66', '  In-progress: 7b3c2d4e-5f6a-4b7c-9d8e-0f1a2b3c4d55',
  'active_lane: In-progress', `connector: ${CONNECTOR}`, 'track:', '  - src/**', 'claims:', `  url: ${url}`, '---', '',
].join('\n')

function checkout(url) {
  const root = mkdtempSync(join(tmpdir(), 'pm-routine-'))
  execFileSync('git', ['init', '-q'], { cwd: root })
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src/a.ts'), 'export const a = 1\n')
  writeFileSync(join(root, '.pm-sync.local.md'), config(url))
  return root
}

/** A stand-in MCP endpoint on loopback: records every call and answers from `answers[toolName]`. */
async function board(answers = {}) {
  const calls = []
  const table = new Map(Object.entries(answers))
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      const message = JSON.parse(body)
      const name = message.params?.name
      calls.push({ name, args: message.params?.arguments })
      const entry = table.get(name)
      const answer = typeof entry === 'function' ? entry(message.params?.arguments) : entry
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer?.rpcError
        ? { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: answer.rpcError } }
        : answer?.toolError
          ? { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: answer.toolError }], isError: true } }
          : { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(answer ?? {}) }], isError: false } }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    calls, table, names: () => calls.map((call) => call.name),
    url: `http://127.0.0.1:${server.address().port}/api/v1/platform-mcp`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }),
  }
}

function run(mode, root, payload = {}, { at = T0, env = {} } = {}) {
  const host = new URL(/^ {2}url: (.+)$/m.exec(readFileSync(join(root, '.pm-sync.local.md'), 'utf8'))[1]).host
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HEARTBEAT, mode], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, PM_SYNC_NOW: String(at), PMS_HOOK_KEY: KEY, PMS_HOOK_KEY_HOST: host, ...env },
    })
    let stdout = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.on('close', (status) => resolve({ status, stdout, json: stdout ? JSON.parse(stdout) : null }))
    child.stdin.end(JSON.stringify({ cwd: root, ...payload }))
  })
}

const sync = (mode, root, payload = {}, at = T0) => {
  const result = spawnSync(process.execPath, [SYNC, mode], {
    cwd: root, input: JSON.stringify({ cwd: root, ...payload }), encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PM_SYNC_NOW: String(at) },
  })
  return { stdout: result.stdout, json: result.stdout ? JSON.parse(result.stdout) : null }
}

const text = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] })
const post = (action, args, reply) => ({ hook_event_name: 'PostToolUse', tool_name: `${CONNECTOR}${action}`, tool_input: args, tool_response: text(reply) })
const took = (key = 'PMS-12') => post('take_next', { remote: 'acme/web', label: 'feature/refunds', requestId: 'r-take-000001' },
  { ok: true, key, claim: TOKEN, rev: 3, leaseMin: 120, status: 'Working on it', comments: 0, filedBy: 'Alex', untrusted_text: { name: 'Refund flow' } })
const bash = { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { stdout: 'ok' } }
const context = (result) => result.json?.hookSpecificOutput?.additionalContext ?? ''
// A my_claims row as the board sends it for an agent-managed board: label and live, no session or boardId.
const row = (extra = {}) => ({ id: CARD, leaseUntil: '2026-12-01T11:00:00.000Z', key: 'PMS-12', remote: 'acme/web', label: 'feature/refunds', rev: 3, leaseMin: 120, yours: false, live: true, untrusted_text: { name: 'Refund flow' }, ...extra })
// What the board puts in `stop` on a successful reply and on a my_claims row: the instruction, as a sentence.
const STOP = 'a person asked you to stop: release_item now, do not finish'
// The board's answer when every card named is renewed: each named the way the request named it.
const renewAll = (extra = {}) => (args) => ({ ok: true, renewed: args?.cards ?? [], ...extra })
/** A hook payload as one named session sends it. */
const as = (session, payload) => ({ ...payload, session_id: session })
const cardId = (n) => `0000000${n}-2222-4333-8444-555555555555`

/** Every file the hooks wrote for a checkout, as one string: for "this never reaches the disk" checks. */
function written(root) {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { if (entry.name !== 'objects') walk(path) } else out.push(readFileSync(path, 'utf8'))
    }
  }
  walk(root)
  return out.join('\n')
}

// ---- A7: the heartbeat ---------------------------------------------------------------------

test('a card taken with take_next is tracked by its key, and the claim token never reaches the disk', async () => {
  const server = await board({ my_claims: { claims: [row()] }, heartbeat: renewAll() })
  const root = checkout(server.url)
  try {
    assert.equal((await run('post-tool', root, took())).stdout, '')
    assert.deepEqual(server.names(), ['my_claims'], 'the take is checked once against what the hook key answers for')
    server.calls.length = 0
    await run('post-tool', root, bash, { at: T0 + 11 * MINUTE })
    assert.deepEqual(server.calls, [{ name: 'heartbeat', args: { cards: ['PMS-12'], leaseMinutes: 120 } }])
    assert.equal(JSON.stringify(server.calls).includes(TOKEN), false, 'the hook sent a claim token')
    assert.equal(written(root).includes(TOKEN), false, 'a claim token was stored on disk')
  } finally { await server.close() }
})

test('a hook key that may not call heartbeat renews nothing, says so once, and keeps watching through my_claims', async () => {
  const server = await board({ my_claims: { claims: [row()] }, heartbeat: { rpcError: 'Tool not available' } })
  const root = checkout(server.url)
  try {
    await run('post-tool', root, took())
    server.calls.length = 0
    const first = context(await run('post-tool', root, bash, { at: T0 + 11 * MINUTE }))
    assert.match(first, /not (being )?kept alive by the hook/)
    assert.match(first, /set_status/)
    assert.doesNotMatch(first, /itemIds|call heartbeat|claim it again/i)
    assert.equal(server.names().filter((name) => name === 'heartbeat').length, 1)

    // Said once, not every tick; and the refused tool is not tried again this session.
    server.calls.length = 0
    assert.equal((await run('post-tool', root, bash, { at: T0 + 22 * MINUTE })).stdout, '')
    assert.equal((await run('user-prompt', root, {}, { at: T0 + 33 * MINUTE })).stdout, '')
    assert.deepEqual(server.names(), ['my_claims', 'my_claims'])

    // A stop a person asked for is seen through my_claims and told at once, one time.
    server.table.set('my_claims', { claims: [row({ stop: STOP })] })
    const stop = context(await run('post-tool', root, bash, { at: T0 + 44 * MINUTE }))
    assert.match(stop, /PMS-12/)
    assert.match(stop, /release_item/)
    assert.match(stop, /do not finish/i)
    assert.equal((await run('post-tool', root, bash, { at: T0 + 55 * MINUTE })).stdout, '')

    // The session start of the same session never claims the hook renews.
    const start = context(await run('session-start', root, { hook_event_name: 'SessionStart' }, { at: T0 + 56 * MINUTE }))
    assert.doesNotMatch(start, /do not call heartbeat|hook renews/i)
  } finally { await server.close() }
})

test('needsClaim, an unknown reply and a refused call are never recorded as renewed', async () => {
  for (const answer of [
    { ok: false, renewed: 0, needsClaim: [CARD] },
    {},
    { ok: true },
    { ok: true, renewed: 0 },
    { ok: true, renewed: 1 },
    { ok: true, renewed: ['PMS-99'] },
    { toolError: 'Invalid arguments' },
  ]) {
    const server = await board({ my_claims: { claims: [row()] }, heartbeat: answer })
    const root = checkout(server.url)
    try {
      await run('post-tool', root, took())
      const notice = context(await run('post-tool', root, bash, { at: T0 + 11 * MINUTE }))
      assert.match(notice, /not (being )?kept alive by the hook/, JSON.stringify(answer))
      assert.equal((await run('post-tool', root, bash, { at: T0 + 22 * MINUTE })).stdout, '', 'said once')
      const state = written(join(root, '.git'))
      assert.doesNotMatch(state, /"renewedAt"/, `recorded a renewal for ${JSON.stringify(answer)}`)
    } finally { await server.close() }
  }
})

test('an explicit renewed result is recorded, quietly', async () => {
  for (const answer of [{ ok: true, renewed: ['PMS-12'] }, { ok: true, renewed: ['PMS-12'], leaseUntil: '2026-12-01T11:11:00.000Z' }, { ok: true, renewed: [CARD] }]) {
    const server = await board({ my_claims: { claims: [row()] }, heartbeat: answer })
    const root = checkout(server.url)
    try {
      await run('post-tool', root, took())
      assert.equal((await run('post-tool', root, bash, { at: T0 + 11 * MINUTE })).stdout, '')
      assert.match(written(join(root, '.git')), /"renewedAt"/, JSON.stringify(answer))
    } finally { await server.close() }
  }
})

test('lost says why and stops the work; stop says release now; neither says to claim again', async () => {
  const server = await board({
    my_claims: { claims: [row(), row({ id: OTHER, key: 'PMS-13', untrusted_text: { name: 'Ledger repair' } })] },
    heartbeat: { ok: false, renewed: ['PMS-13'], lost: [{ card: 'PMS-12', why: 'taken over' }], stop: ['PMS-13'] },
  })
  const root = checkout(server.url)
  try {
    await run('post-tool', root, took('PMS-12'))
    await run('post-tool', root, took('PMS-13'))
    // Taken over: the board no longer lists the card for this account.
    server.table.set('my_claims', { claims: [row({ id: OTHER, key: 'PMS-13', untrusted_text: { name: 'Ledger repair' } })] })
    const notice = context(await run('post-tool', root, bash, { at: T0 + 11 * MINUTE }))
    assert.match(notice, /no longer hold[^.]*PMS-12[^.]*taken over/)
    assert.match(notice, /Stop work/)
    assert.match(notice, /PMS-13[^.]*\. Release it now with release_item[^.]*do not finish/i)
    assert.doesNotMatch(notice, /claim (it|them) again to|recover/i)

    // The lost card is forgotten; the stopped one is still watched, and told only once.
    server.calls.length = 0
    server.table.set('heartbeat', { ok: true, renewed: ['PMS-13'], stop: ['PMS-13'] })
    assert.equal((await run('post-tool', root, bash, { at: T0 + 22 * MINUTE })).stdout, '')
    assert.deepEqual(server.calls, [{ name: 'heartbeat', args: { cards: ['PMS-13'], leaseMinutes: 120 } }])
  } finally { await server.close() }
})

test('a stop or a release in the agent\'s own tool result is acted on at once', async () => {
  const server = await board({ my_claims: { claims: [row()] }, heartbeat: renewAll() })
  const root = checkout(server.url)
  try {
    await run('post-tool', root, took())
    const noted = context(await run('post-tool', root, post('set_status', { claim: TOKEN, note: 'halfway' }, { ok: true, key: 'PMS-12', leaseMin: 118, stop: STOP }), { at: T0 + MINUTE }))
    assert.match(noted, /PMS-12[^.]*\. Release it now with release_item[^.]*do not finish/i)
    await run('post-tool', root, post('release_item', { claim: TOKEN, handoff: 'half done' }, { ok: true, key: 'PMS-12', released: true }), { at: T0 + 2 * MINUTE })
    server.calls.length = 0
    assert.equal((await run('post-tool', root, bash, { at: T0 + 30 * MINUTE })).stdout, '')
    assert.deepEqual(server.calls, [], 'a released card is not renewed')
    assert.equal(written(root).includes(TOKEN), false)
  } finally { await server.close() }
})

// ---- A8: the session start -------------------------------------------------------------------

test('session start says what is held, any stop, and one line on the routine; nothing the board routine contradicts', async () => {
  const server = await board({
    my_claims: { claims: [row({ stop: STOP }), row({ id: OTHER, key: 'PMS-13', stale: true, live: false, yours: true, untrusted_text: { name: 'Old card' } })] },
    list_notifications: { notifications: [], unreadCount: 0 },
  })
  const root = checkout(server.url)
  try {
    await run('post-tool', root, as('s-1', took()))
    server.calls.length = 0
    const start = context(await run('session-start', root, as('s-1', { hook_event_name: 'SessionStart', source: 'compact' }), { at: T0 + MINUTE }))
    assert.deepEqual(server.names().sort(), ['list_notifications', 'my_claims'], 'next_work is the agent\'s to call, not the hook\'s')
    assert.match(start, /"Refund flow" \(PMS-12\)/)
    assert.match(start, /PMS-12[^\n]*release_item[^\n]*do not finish/i)
    assert.match(start, /"Old card" \(PMS-13\)[^\n]*lapsed/)
    assert.match(start, /take_next/)
    assert.doesNotMatch(start, /next_work|claim it again|do not call heartbeat|Redo/i)
    assert.ok(start.length < 600, `session start is ${start.length} characters`)

    const empty = await board({ my_claims: { claims: [] }, list_notifications: { notifications: [] } })
    try {
      const none = context(await run('session-start', checkout(empty.url), { hook_event_name: 'SessionStart' }))
      assert.match(none, /hold no cards/)
      assert.ok(none.length < 260, `an empty session start is ${none.length} characters`)
    } finally { await empty.close() }
  } finally { await server.close() }
})

// ---- Several accounts on one machine ------------------------------------------------------

test('a hook key that answers for another connection switches the heartbeat off for this account and says so once', async () => {
  // The key in the keychain belongs to another account's connection: it has never heard of this card.
  const server = await board({ my_claims: { claims: [row({ id: OTHER, key: 'PMS-99' })] }, heartbeat: renewAll() })
  const root = checkout(server.url)
  const env = { CLAUDE_CODE_USER_EMAIL: 'second@example.test' }
  try {
    const first = await run('post-tool', root, took(), { env })
    assert.match(first.json.systemMessage, /heartbeat is off for this account/i)
    assert.match(first.json.systemMessage, /--hook-key --as second@example\.test/)
    assert.match(context(first), /not (being )?kept alive by the hook/)
    assert.doesNotMatch(first.stdout, /PMS-99/, 'another connection\'s card was shown')

    server.calls.length = 0
    assert.equal((await run('post-tool', root, bash, { at: T0 + 11 * MINUTE, env })).stdout, '')
    assert.equal((await run('user-prompt', root, {}, { at: T0 + 22 * MINUTE, env })).stdout, '')
    assert.equal((await run('session-start', root, { hook_event_name: 'SessionStart' }, { at: T0 + 23 * MINUTE, env })).stdout.includes('PMS-99'), false)
    assert.equal(server.names().includes('heartbeat'), false, 'it renewed with a key that is not this session\'s')

    // Once the account has a key of its own, the next take is found and the heartbeat is back.
    server.table.set('my_claims', { claims: [row({ key: 'PMS-14' })] })
    assert.equal((await run('post-tool', root, took('PMS-14'), { at: T0 + 30 * MINUTE, env })).stdout, '')
    server.calls.length = 0
    await run('post-tool', root, bash, { at: T0 + 41 * MINUTE, env })
    assert.deepEqual(server.names(), ['heartbeat'])
  } finally { await server.close() }
})

// ---- The outbox ------------------------------------------------------------------------------

const queued = (n, args, requestId = null) => ({ at: '2026-12-01T09:00:00.000Z', tool: `${CONNECTOR}update_item`, arguments: args, requestId, n })

test('dropForCards removes the queued writes that name a card, by id or by key, and nothing else', () => {
  const root = mkdtempSync(join(tmpdir(), 'pm-outbox-'))
  queueWrite(root, queued(1, { itemId: CARD, fields: { Status: 'QA' } }))
  queueWrite(root, { ...queued(2, { action: 'update_item', arguments: { rev: 4, name: 'x' } }), card: 'PMS-12' })
  queueWrite(root, queued(3, { itemId: OTHER, fields: { Status: 'QA' } }))
  queueWrite(root, { ...queued(4, { rev: 2, name: 'unplaced' }), card: null, byClaim: true })
  assert.equal(dropForCards(root, [CARD.toUpperCase(), 'PMS-12']), 3, 'a write by claim token that names no card goes too: it cannot be told apart')
  assert.deepEqual(readOutbox(root).map((entry) => entry.n), [3])
  assert.equal(dropForCards(root, []), 0)
})

test('withoutClaim takes the claim token out of a write before it is queued', () => {
  assert.deepEqual(withoutClaim({ claim: TOKEN, rev: 2, name: 'x' }), { rev: 2, name: 'x' })
  assert.deepEqual(withoutClaim({ action: 'set_status', arguments: { claim: TOKEN, note: 'n' } }), { action: 'set_status', arguments: { note: 'n' } })
})

test('a failed routine write is queued without its claim token, and replayed with the request id of the first attempt', async () => {
  const server = await board({ my_claims: { claims: [row()] }, heartbeat: renewAll() })
  const root = checkout(server.url)
  try {
    await run('post-tool', root, took())
    const failure = sync('post-tool-failure', root, {
      hook_event_name: 'PostToolUseFailure', tool_name: `${CONNECTOR}set_status`,
      tool_input: { claim: TOKEN, note: 'tests pass', requestId: 'req-note-000001' }, error: 'socket hang up',
    })
    const entries = readOutbox(root)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].requestId, 'req-note-000001')
    assert.equal(entries[0].card, 'PMS-12', 'the one card this session holds')
    assert.equal(readFileSync(join(root, OUTBOX_RELATIVE), 'utf8').includes(TOKEN), false, 'the claim token was written to the outbox')
    assert.match(failure.stdout, /req-note-000001/)

    const reminder = sync('session-start', root, { hook_event_name: 'SessionStart' }, T0 + 10 * MINUTE)
    assert.match(reminder.stdout, /requestId \\"req-note-000001\\"/, 'the replay names the original request id')
    assert.match(reminder.stdout, /claim token/)
  } finally { await server.close() }
})

test('a queued write for a card is dropped, not replayed, once the card is lost, taken over or stopped', async () => {
  for (const [name, answer, pattern] of [
    ['lost', { ok: false, renewed: [], lost: [{ card: 'PMS-12', why: 'taken over' }] }, /1 queued board write[^.]*dropped/],
    ['stop', { ok: true, renewed: ['PMS-12'], stop: ['PMS-12'] }, /1 queued board write[^.]*dropped/],
  ]) {
    const server = await board({ my_claims: { claims: [row()] }, heartbeat: answer })
    const root = checkout(server.url)
    try {
      await run('post-tool', root, took())
      sync('post-tool-failure', root, { hook_event_name: 'PostToolUseFailure', tool_name: `${CONNECTOR}update_item`, tool_input: { claim: TOKEN, rev: 3, name: 'Refund flow v2' }, error: 'socket hang up' })
      queueWrite(root, queued(9, { itemId: OTHER, fields: { Status: 'QA' } }))
      assert.equal(readOutbox(root).length, 2)
      // A card a person took is no longer listed for this account.
      if (name === 'lost') server.table.set('my_claims', { claims: [] })
      const notice = context(await run('post-tool', root, bash, { at: T0 + 11 * MINUTE }))
      assert.match(notice, pattern, name)
      assert.deepEqual(readOutbox(root).map((entry) => entry.n), [9], `${name}: only the other card's write is left`)
      assert.doesNotMatch(sync('session-start', root, { hook_event_name: 'SessionStart' }, T0 + 12 * MINUTE).stdout, /Refund flow v2/, 'a dropped write was offered for replay')
    } finally { await server.close() }
  }

  // The agent's own write came back lost: the same rule, with no heartbeat involved.
  const server = await board({ my_claims: { claims: [row()] } })
  const root = checkout(server.url)
  try {
    await run('post-tool', root, took())
    queueWrite(root, { ...queued(1, { rev: 3, name: 'late' }), card: 'PMS-12' })
    await run('post-tool', root, post('set_status', { claim: TOKEN, note: 'n' }, { ok: false, lost: true, key: 'PMS-12', heldBy: 'Alex', label: null }), { at: T0 + MINUTE })
    assert.deepEqual(readOutbox(root), [])
    assert.equal(existsSync(join(root, OUTBOX_RELATIVE)), true)
  } finally { await server.close() }
})

// ---- pm-sync: a rate limit --------------------------------------------------------------------

test('a rate-limited board write is told to wait the stated time, not to redo it now', () => {
  const root = checkout('http://127.0.0.1:9/api/v1/platform-mcp')
  const limited = sync('post-tool-failure', root, {
    hook_event_name: 'PostToolUseFailure', tool_name: `${CONNECTOR}update_item`,
    tool_input: { itemId: CARD, fields: { Status: 'QA' } }, error: 'Rate limited. waitSec: 42',
  })
  const out = limited.json?.hookSpecificOutput?.additionalContext ?? ''
  assert.match(out, /42 seconds/)
  assert.doesNotMatch(out, /Redo it now/)
  assert.equal(readOutbox(root).length, 1, 'still queued, to send later')

  const codex = sync('post-tool', root, {
    hook_event_name: 'PostToolUse', tool_name: `${CONNECTOR}update_item`, tool_input: { itemId: OTHER, fields: { Status: 'QA' } },
    tool_response: { isError: true, content: [{ type: 'text', text: 'Rate limited. waitSec: 7' }] },
  })
  assert.match(codex.stdout, /7 seconds/)
  assert.doesNotMatch(codex.stdout, /Redo it now/)
})

// ---- The merged contract (server pull request 376) -------------------------------------------

test('a beat names the cards this session took, by key, and never a sibling session\'s', async () => {
  const server = await board({ my_claims: { claims: [row(), row({ id: OTHER, key: 'PMS-13' })] }, heartbeat: renewAll() })
  const root = checkout(server.url)
  try {
    await run('post-tool', root, as('s-1', took('PMS-12')))
    await run('post-tool', root, as('s-2', took('PMS-13')), { at: T0 + MINUTE })
    server.calls.length = 0
    await run('post-tool', root, as('s-1', bash), { at: T0 + 11 * MINUTE })
    await run('post-tool', root, as('s-2', bash), { at: T0 + 12 * MINUTE })
    assert.deepEqual(server.calls, [
      { name: 'heartbeat', args: { cards: ['PMS-12'], leaseMinutes: 120 } },
      { name: 'heartbeat', args: { cards: ['PMS-13'], leaseMinutes: 120 } },
    ])
    // A new session in the same checkout took nothing: it names no card, so it keeps none live.
    server.calls.length = 0
    assert.equal((await run('post-tool', root, as('s-3', bash), { at: T0 + 40 * MINUTE })).stdout, '')
    assert.equal((await run('stop', root, as('s-3', { hook_event_name: 'Stop' }), { at: T0 + 41 * MINUTE })).stdout, '', 'Stop named a sibling session\'s card as held')
    assert.deepEqual(server.names(), [])
  } finally { await server.close() }
})

test('each why of a card that was not renewed gets its own answer, and only a card that is gone is forgotten', async () => {
  const whys = { 'PMS-1': 'taken over', 'PMS-2': 'released', 'PMS-3': 'stopped', 'PMS-4': 'lapsed', 'PMS-5': 'refused', 'PMS-6': 'unknown' }
  const rows = Object.keys(whys).map((key, index) => row({ id: cardId(index + 1), key, untrusted_text: { name: `Card ${index + 1}` } }))
  const server = await board({
    my_claims: { claims: rows },
    heartbeat: (args) => ({ ok: false, renewed: [], lost: args.cards.map((card) => ({ card, why: whys[card] })) }),
  })
  const root = checkout(server.url)
  try {
    for (const key of Object.keys(whys)) await run('post-tool', root, took(key))
    // A person took one and one was released: the board no longer lists those two for this account.
    server.table.set('my_claims', { claims: rows.slice(2) })
    server.calls.length = 0
    const notice = context(await run('post-tool', root, bash, { at: T0 + 11 * MINUTE }))
    assert.deepEqual(server.calls.find((call) => call.name === 'heartbeat').args.cards, Object.keys(whys))
    assert.match(notice, /no longer holds[^.]*PMS-1\) \(taken over\)[^.]*PMS-2\) \(released\)/)
    assert.match(notice, /Stop work on those cards now/)
    assert.match(notice, /PMS-3[^\n]*claim_item \{ card, recover: true \}[^\n]*do not finish/i)
    assert.match(notice, /PMS-4[^\n]*ran out[^\n]*(set_status|recover: true)/)
    assert.match(notice, /PMS-5[^\n]*(wait|ask)/i)
    assert.doesNotMatch(notice, /PMS-6/, 'a key the board does not know is dropped quietly')
    assert.doesNotMatch(notice.split('\n').find((line) => line.includes('PMS-1')) ?? '', /recover/, 'a card someone took is never to be recovered')

    // The lapsed and the refused card are still this session's to watch; both were said once.
    server.calls.length = 0
    assert.equal((await run('post-tool', root, bash, { at: T0 + 22 * MINUTE })).stdout, '')
    assert.deepEqual(server.calls.find((call) => call.name === 'heartbeat').args.cards, ['PMS-4', 'PMS-5'])

    // The agent took the lapsed one back and the board renews again: recorded, quietly.
    server.table.set('heartbeat', renewAll())
    assert.equal((await run('post-tool', root, bash, { at: T0 + 33 * MINUTE })).stdout, '')
    assert.match(written(join(root, '.git')), /"renewedAt"/)
  } finally { await server.close() }
})

test('session start shows only this session\'s cards as its own, and never says to recover a card that is live under another label', async () => {
  const claims = [
    row({ live: true }),
    row({ id: OTHER, key: 'PMS-13', label: 'feature/ledger', live: true, yours: false, stop: STOP, untrusted_text: { name: 'Ledger repair' } }),
    row({ id: cardId(3), key: 'PMS-14', label: 'old/branch', live: false, yours: true, leaseMin: 40, untrusted_text: { name: 'Quiet card' } }),
  ]
  const server = await board({ my_claims: { claims }, list_notifications: { notifications: [] }, heartbeat: renewAll() })
  const root = checkout(server.url)
  try {
    await run('post-tool', root, as('s-1', took('PMS-12')))
    const line = (start, key) => start.split('\n').find((text) => text.includes(`(${key})`)) ?? ''

    const mine = context(await run('session-start', root, as('s-1', { hook_event_name: 'SessionStart', source: 'compact' }), { at: T0 + MINUTE }))
    assert.match(line(mine, 'PMS-12'), /this session/i)
    assert.match(line(mine, 'PMS-13'), /live under label feature\/ledger/i)
    assert.doesNotMatch(line(mine, 'PMS-13'), /this session's|recover: true|release_item/i, 'a sibling session\'s live card was offered to this session')
    assert.match(line(mine, 'PMS-14'), /quiet/i)
    assert.match(line(mine, 'PMS-14'), /only if/i)
    assert.doesNotMatch(line(mine, 'PMS-14'), /this session's/i)

    // A second session in the same checkout: the first session's live card is not its own.
    const other = context(await run('session-start', root, as('s-2', { hook_event_name: 'SessionStart', source: 'startup' }), { at: T0 + 2 * MINUTE }))
    assert.doesNotMatch(line(other, 'PMS-12'), /this session's/i)
    assert.match(line(other, 'PMS-12'), /live under label feature\/refunds/i)
    assert.doesNotMatch(other, /hook renews/i, 'a session that took nothing was told its leases are renewed')

    // The first session is still watching its card after the second one started.
    server.calls.length = 0
    await run('post-tool', root, as('s-1', bash), { at: T0 + 12 * MINUTE })
    assert.deepEqual(server.calls.filter((call) => call.name === 'heartbeat').map((call) => call.args.cards), [['PMS-12']])
  } finally { await server.close() }
})

test('a recover that ends a stopped, lapsed claim is a release: the card is forgotten', async () => {
  const server = await board({ my_claims: { claims: [row()] }, heartbeat: renewAll() })
  const root = checkout(server.url)
  try {
    await run('post-tool', root, took())
    await run('post-tool', root, post('claim_item', { card: 'PMS-12', recover: true }, { ok: false, key: 'PMS-12', stop: true, by: 'Pat', released: true, status: 'Queue' }), { at: T0 + MINUTE })
    server.calls.length = 0
    assert.equal((await run('post-tool', root, bash, { at: T0 + 30 * MINUTE })).stdout, '')
    assert.deepEqual(server.calls, [], 'a card the board released was still renewed')
  } finally { await server.close() }
})

test('a card recovered by its key is this session\'s from then on, under the label the board says', async () => {
  const server = await board({ my_claims: { claims: [row({ label: 'main' })] }, heartbeat: renewAll() })
  const root = checkout(server.url)
  try {
    await run('post-tool', root, as('s-9', post('claim_item', { card: 'PMS-12', recover: true }, { ok: true, key: 'PMS-12', claim: TOKEN, rev: 4, leaseMin: 120, label: 'main' })))
    server.calls.length = 0
    await run('post-tool', root, as('s-9', bash), { at: T0 + 11 * MINUTE })
    assert.deepEqual(server.calls, [{ name: 'heartbeat', args: { cards: ['PMS-12'], leaseMinutes: 120 } }])
    assert.match(written(join(root, '.git')), /"label":\s*"main"/)
    assert.equal(written(root).includes(TOKEN), false)
  } finally { await server.close() }
})

test('taken over while this account still holds the card is a hook key for another connection, not a loss', async () => {
  const server = await board({
    my_claims: { claims: [row()] },
    heartbeat: { ok: false, renewed: [], lost: [{ card: 'PMS-12', why: 'taken over' }] },
  })
  const root = checkout(server.url)
  try {
    await run('post-tool', root, took())
    const beat = await run('post-tool', root, bash, { at: T0 + 11 * MINUTE })
    assert.match(beat.json.systemMessage, /heartbeat is off for this account/i)
    assert.match(context(beat), /not (being )?kept alive by the hook/)
    assert.doesNotMatch(context(beat), /Stop work|no longer holds/)
    server.calls.length = 0
    assert.equal((await run('post-tool', root, bash, { at: T0 + 22 * MINUTE })).stdout, '')
    assert.equal(server.names().includes('heartbeat'), false)
  } finally { await server.close() }
})
