// What both hooks need to know about the cards this checkout's sessions hold. pm-heartbeat.mjs
// keeps the list (one file per checkout, beside the board mirror); pm-sync.mjs only reads it,
// to tell which card a failed write was for. The list holds card ids, keys, labels and lease
// times. It never holds a claim token: a token is the right to write a card, and it stays in
// the agent's conversation.
import { loadState } from './mirror.mjs'

const isMap = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** A card key is printed as it came, so it must look like a key and nothing else. */
export const SAFE_KEY = /^[A-Za-z0-9][\w.:#/-]{0,79}$/

/** The claims file for a checkout, from its local state file. */
export const claimsFilePath = (localFile) => localFile.replace(/\.json$/, '-claims.json')

/** The cards an account's sessions hold in this checkout, each by its key, else its id. */
export function heldCards(file, profile = '') {
  const claims = loadState(file).claims
  if (!isMap(claims)) return []
  return Object.entries(claims)
    .filter(([, entry]) => isMap(entry) && (entry.account ?? '') === profile)
    .map(([ref, entry]) => (typeof entry.key === 'string' && SAFE_KEY.test(entry.key) ? entry.key : typeof entry.id === 'string' && UUID.test(entry.id) ? entry.id : ref))
}

// The board's `why` for a card a heartbeat did not renew (docs/agent-harness/heartbeat-contract.md on the server).
const REASONS = new Map([['taken over', 'taken over'], ['takenover', 'taken over'], ['released', 'released'], ['stopped', 'stopped'], ['lapsed', 'lapsed'], ['expired', 'lapsed'], ['refused', 'refused'], ['unknown', 'unknown']])

/** A board's reason for a lost card as one of six fixed words, or '': board text is never printed as it came. */
export const lostReason = (value) => (typeof value === 'string' ? REASONS.get(value.trim().toLowerCase().replace(/[_-]+/g, ' ')) ?? '' : '')

/** A person asked for the card back: `stop` is the instruction as a sentence on a reply or a row, and true on a refusal. */
export const stopAsked = (value) => value === true || (typeof value === 'string' && value.trim() !== '')

/** A lost, stop, renewed or needsClaim list as [{ card, reason }]: the board may send ids, keys or objects. */
export function cardList(list) {
  if (!Array.isArray(list)) return []
  return list.map((entry) => {
    if (typeof entry === 'string') return { card: entry, reason: '' }
    if (!isMap(entry)) return null
    const card = [entry.card, entry.key, entry.id, entry.itemId].find((value) => typeof value === 'string' && value)
    return card ? { card, reason: lostReason(entry.why ?? entry.reason) } : null
  }).filter(Boolean)
}
