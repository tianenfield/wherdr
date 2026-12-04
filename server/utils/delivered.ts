// What the server typed into each agent (coreInput.ts coreSend): the app's id
// for the message ("w-…", app/utils/outbox.ts) and a hash of its text, kept
// DELIVERED_TTL_MS in DATA_DIR/delivered.json (a restart keeps it), at most
// DELIVERED_MAX records. A receipt is recorded after the native send succeeds.
// - While retained, the same id, terminal and text sent again (Retry after
//   a lost answer, from any device) is answered as sent without typing.
// - The pane state lists the ids (Pane.delivered): the app drops their
//   "Not sent" records, also for a conversation never opened again.
// - A new message with the same text as a delivered one (Cancel then Send, a
//   second device) is refused with its time, unless sent anyway (`repeatChecked`).
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { uploadNames } from '../../shared/queuedMatch'
import { writeJsonAtomicSync } from './atomicWrite'
import { DATA_DIR } from './env'
import { HerdrError } from './herdr'
import type { QueuedMessage } from '../../shared/types'

export interface DeliveredRecord { id: string, terminal: string, hash: string, textHash?: string, at: number }
export interface DeliveredStore { load: () => unknown, save: (list: DeliveredRecord[]) => void }

export const DELIVERED_TTL_MS = 3 * 24 * 3600_000
export const DELIVERED_MAX = 500
export const CLIENT_ID = /^w-[a-z0-9]{1,32}$/
// Short repeats ("yes", "continue") are legitimate: only a message with
// uploads or a long text is checked.
const LONG = 200
export const repeatChecked = (text: string) => uploadNames(text).length > 0 || text.trim().length >= LONG

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex')
const exactHashOf = (text: string) => hashOf(JSON.stringify(text))
export const matchesDeliveryText = (r: DeliveredRecord, text: string) => r.textHash === undefined
  ? r.hash === hashOf(text.trim()) // Older receipts retained only the trimmed hash.
  : r.textHash === exactHashOf(text)
const valid = (r: unknown): r is DeliveredRecord => {
  const x = r as DeliveredRecord
  return Boolean(x) && typeof x.id === 'string' && typeof x.terminal === 'string' && typeof x.hash === 'string' && typeof x.at === 'number'
}

export function deliveredFile(file: string): DeliveredStore {
  return {
    load: () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } },
    save: (list) => { try { writeJsonAtomicSync(file, list) } catch { /* only lost after a restart */ } },
  }
}

export function createDelivered(store?: DeliveredStore, now = Date.now) {
  const raw = store?.load()
  let list: DeliveredRecord[] = Array.isArray(raw) ? raw.filter(valid) : []
  const fresh = () => {
    const t = now()
    list = list.filter(r => t - r.at < DELIVERED_TTL_MS).slice(-DELIVERED_MAX)
    return list
  }
  return {
    find: (id: string) => fresh().findLast(r => r.id === id),
    record(terminal: string, id: string, text: string) {
      const receipt = { id, terminal, hash: hashOf(text.trim()), textHash: exactHashOf(text), at: now() }
      list = [...fresh().filter(r => r.id !== id), receipt].slice(-DELIVERED_MAX)
      store?.save(list)
    },
    // All of them: a device back after many sends still drops its records.
    ids: (terminal: string) => fresh().filter(r => r.terminal === terminal).map(r => r.id),
    // When the same text last went to this terminal, if it did.
    sentAt: (terminal: string, text: string) => {
      const h = hashOf(text.trim())
      return fresh().findLast(r => r.terminal === terminal && r.hash === h)?.at
    },
  }
}
export type DeliveredMemory = ReturnType<typeof createDelivered>

// A new message (uploads or long text) whose text was typed there, or waits
// there to be typed (`held`, coreHeld.ts), is refused with that time, unless `force`.
export function checkRepeat(mem: DeliveredMemory, terminal: string, text: string, force: unknown, held: QueuedMessage[] = []) {
  if (force === true || !repeatChecked(text)) return
  const at = mem.sentAt(terminal, text) ?? held.find(q => q.text.trim() === text.trim())?.at
  if (at) throw Object.assign(new HerdrError('already_sent', 'This message was already sent'), { at })
}

let memory: DeliveredMemory | undefined
export const deliveredMemory = () => (memory ||= createDelivered(deliveredFile(path.join(DATA_DIR, 'delivered.json'))))
