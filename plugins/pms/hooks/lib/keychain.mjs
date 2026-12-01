// Where the hook key lives. A hook key is a narrow credential for one board connection
// (it can renew leases and read the agent's own claims, next cards and inbox). It is kept
// in the operating system's keychain, never in a file in the repository, never in the
// config, and never in anything the agent reads. This module only ever hands it to
// lib/board-client.mjs, and nothing here prints it.
//
//   macOS    the login keychain, through /usr/bin/security
//   Linux    the Secret Service (GNOME Keyring, KWallet), through secret-tool
//   any      PMS_HOOK_KEY in the environment, for CI and for systems with neither; it is
//            used only for the host named in PMS_HOOK_KEY_HOST, so a config cannot send
//            it to another address
import { execFileSync, spawnSync } from 'node:child_process'

export const KEYCHAIN_SERVICE = 'pms-hook-key'
const KEY_FORMAT = /^pmhk_[A-Za-z0-9_-]{43}_[0-9A-Za-z]{6}$/
const READ_TIMEOUT_MS = 2000

export const looksLikeHookKey = (value) => typeof value === 'string' && KEY_FORMAT.test(value.trim())

/** The keychain account for a board address: its host, so one machine can hold keys for several servers. */
export function accountFor(url) {
  try { return new URL(url).host.toLowerCase() } catch { return '' }
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: READ_TIMEOUT_MS, ...options }).trim()
}

/**
 * The hook key for a board address, or null. Every source is bound to the address's
 * host: the keychain entry is filed under it, and the environment key counts only when
 * PMS_HOOK_KEY_HOST names it. A key for one host is never returned for another.
 * Never throws: a locked keychain, a missing tool or a timeout all read as "no key".
 */
export function readHookKey({ url, env = process.env, platform = process.platform, exec = run } = {}) {
  const account = accountFor(url)
  if (!account) return null
  if (looksLikeHookKey(env.PMS_HOOK_KEY)) {
    return String(env.PMS_HOOK_KEY_HOST ?? '').trim().toLowerCase() === account ? env.PMS_HOOK_KEY.trim() : null
  }
  try {
    const value = platform === 'darwin'
      ? exec('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'])
      : platform === 'linux'
        ? exec('secret-tool', ['lookup', 'service', KEYCHAIN_SERVICE, 'account', account])
        : ''
    return looksLikeHookKey(value) ? value.trim() : null
  } catch { return null }
}

/**
 * Store a key for a board address. The keychain tool asks for the key itself, on the
 * terminal, so the key never passes through this script, a shell, an argument list or
 * a file. Afterwards the stored value is read back and checked: anything that is not a
 * hook key is removed again. Returns { ok, message }.
 */
export function storeHookKey({ url, env = process.env, platform = process.platform, spawn = spawnSync, exec = run } = {}) {
  const account = accountFor(url)
  if (!account) return { ok: false, message: 'the board address is not a valid URL' }
  let result
  if (platform === 'darwin') {
    // A trailing -w with no value makes security prompt for it.
    result = spawn('/usr/bin/security', ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', account, '-l', `PMS hook key (${account})`, '-w'], { stdio: 'inherit' })
  } else if (platform === 'linux') {
    result = spawn('secret-tool', ['store', `--label=PMS hook key (${account})`, 'service', KEYCHAIN_SERVICE, 'account', account], { stdio: 'inherit' })
  } else {
    return { ok: false, message: 'no keychain is supported on this system; set PMS_HOOK_KEY and PMS_HOOK_KEY_HOST in the environment the hooks run in' }
  }
  if (result.error) return { ok: false, message: `the keychain tool could not be run (${result.error.code ?? 'error'})` }
  if (result.status !== 0) return { ok: false, message: `the keychain tool exited with ${result.status}` }
  // Read back from the keychain only (the environment would mask a bad entry).
  if (!readHookKey({ url, env: { ...env, PMS_HOOK_KEY: '' }, platform, exec })) {
    removeHookKey({ url, platform, spawn })
    return { ok: false, message: 'what was entered is not a hook key (it starts with pmhk_), so nothing was kept' }
  }
  return { ok: true, message: `stored in the keychain for ${account}` }
}

/** Remove the stored key for a board address. Missing is fine. */
export function removeHookKey({ url, platform = process.platform, spawn = spawnSync } = {}) {
  const account = accountFor(url)
  if (!account) return { ok: false, message: 'the board address is not a valid URL' }
  const result = platform === 'darwin'
    ? spawn('/usr/bin/security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account], { stdio: 'ignore' })
    : platform === 'linux'
      ? spawn('secret-tool', ['clear', 'service', KEYCHAIN_SERVICE, 'account', account], { stdio: 'ignore' })
      : null
  if (!result) return { ok: false, message: 'no keychain is supported on this system' }
  return { ok: !result.error, message: result.error ? 'the keychain tool could not be run' : `removed for ${account}` }
}
