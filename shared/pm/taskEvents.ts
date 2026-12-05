// A task's durable event record, for a consumer that was not connected when
// the task moved (GET /api/pm/events). The store derives the events from the
// task as it is on disk and the task as it is about to be written (taskEventDrafts),
// and keeps them on the task itself (Task.events), in the same atomic file write:
// a transition and its event are saved together or not at all. Nothing else
// stores them (no second file, queue or index). Pure: server/utils/pmStore.ts
// stamps and saves them, and answers the read (replayEvents).
//
// Metadata only: a kind, a step number, a fixed word for the cause. Never a
// title, a prompt, a log line, a question, an error text, a path or a URL.
import type { Task } from './run'
import { waitsForUser } from './times'
import type { Decided } from './steps'

export const TASK_EVENT_KINDS = ['started', 'blocked', 'unblocked', 'decided', 'done', 'failed'] as const
export type TaskEventKind = typeof TASK_EVENT_KINDS[number]
// blocked, unblocked: on whom the task waits (the user, or another task or
// room on its machine: Task.parked).
export type TaskEventOn = 'owner' | 'dependency'
// Why: the words below, nothing else.
// owner: stopped, question, permission, auth (the agent waits on it), review (a step ends with the user),
// timeout, rounds, action (a failed engine action), waiting (waiting with no kind).
// dependency: task, room. failed: abandoned, action. done: merged (a merge step succeeded, or the PR was merged),
// marked (marked done where it stood), completed (the workflow ended with no merge).
export type TaskEventCause = 'stopped' | 'question' | 'permission' | 'auth' | 'review' | 'timeout' | 'rounds' | 'action' | 'waiting'
  | 'task' | 'room' | 'abandoned' | 'merged' | 'marked' | 'completed'
// approved, sent_back, or the choice made on a review (pass, round, worker, reviewer, split, swap, abandon).
export type TaskDecision = Decided['decision']

// seq: the event's identity and place in the order, see stampOf. at: the clock when it was saved.
// prev: the seq of the event committed just before it, on any task (0: the first): a read finds a
// missing one in the chain. step: the task's step index then (a workflow change can renumber steps).
// by: who decided (decided only).
export interface TaskEvent { seq: number, prev: number, at: number, kind: TaskEventKind, step?: number, on?: TaskEventOn, cause?: TaskEventCause, decision?: TaskDecision, by?: Decided['by'] }
export type TaskEventDraft = Omit<TaskEvent, 'seq' | 'prev' | 'at'>

// What a task keeps: its newest events (the rest are dropped, oldest first),
// and the seq of the newest one dropped (Task.eventsFloor), so a read knows
// what it can no longer replay.
export const MAX_TASK_EVENTS = 40
export const EVENTS_DEFAULT_LIMIT = 50
export const EVENTS_MAX_LIMIT = 100

// A wait: its cause and the step it is in, so a move from one owner gate to the next is the end of one wait and the start of another.
export interface Wait { cause: TaskEventCause, step?: number }
// The task is waiting for the user, and why. A task that never started has no agent and no run: a held one waits
// for the engine, and the user may remove it (removeRefusal), so it tells nothing: a removed task's events would
// leave without a trace.
export function ownerWait(t: Task | undefined): Wait | undefined {
  if (!t?.step?.started || t.step.done || !waitsForUser(t)) return
  const step = t.step.at, r = t.step.yourTurn?.reason
  if (t.stopped) return { cause: 'stopped', step }
  if (r) return { cause: r === 'user' ? 'review' : r, step }
  return { cause: t.waitKind ?? 'waiting', step }
}
// Parked on another task or for room. A task that ended waits for nothing: closing a parked task ends its wait.
const dependency = (t: Task | undefined): Wait | undefined => (t?.parked && !t.step?.done ? { cause: t.parked.room ? 'room' : 'task' } : undefined)
export const sameWait = (a: Wait | undefined, b: Wait | undefined) => a?.cause === b?.cause && a?.step === b?.step

// The events a write makes: the task on disk (none: a new file) to the task
// written. Each is an edge, so a write that changes none of these makes none,
// and a task that blocks and unblocks again makes a pair each time (the On state change command's
// waits follow the same edge for the owner, onState.ts; its other events are told once per task). One write's events come in this
// order: started, decided, unblocked, blocked, failed, done.
// replaced: the workflow's edit replaced the task's step by another (replan): a wait of the owner at the same index with the
// same cause is still another wait, an unblocked and a blocked.
export function taskEventDrafts(before: Task | null | undefined, after: Task, replaced = false): TaskEventDraft[] {
  const was = before ?? undefined, s = after.step, step = s ? { step: s.at } : {}
  const out: TaskEventDraft[] = []
  if (s?.started && !was?.step?.started) out.push({ kind: 'started', ...step })
  // The owner's decision, as the step engine recorded it with the move (steps.ts onEvent).
  const d = s?.decided
  if (d && (d.n !== was?.step?.decided?.n || d.at !== was?.step?.decided?.at)) out.push({ kind: 'decided', step: was?.step?.at ?? s.at, decision: d.decision, by: d.by })
  const waits = [['owner', ownerWait], ['dependency', dependency]] as const
  // A wait whose cause or step changes (a question, then a stop; one owner gate, then the next) ends and begins again,
  // so each unblocked names the cause and step of the blocked before it.
  for (const [on, of] of waits) {
    const w = of(was)
    if (w && ((replaced && on === 'owner') || !sameWait(w, of(after)))) out.push({ kind: 'unblocked', ...(w.step !== undefined ? { step: w.step } : step), on, cause: w.cause })
  }
  for (const [on, of] of waits) {
    const w = of(after)
    if (w && ((replaced && on === 'owner') || !sameWait(w, of(was)))) out.push({ kind: 'blocked', ...(w.step !== undefined ? { step: w.step } : step), on, cause: w.cause })
  }
  const ended = !!s?.done && !was?.step?.done
  if (ended && s?.abandoned) out.push({ kind: 'failed', ...step, cause: 'abandoned' })
  else if (s?.yourTurn?.reason === 'action' && was?.step?.yourTurn?.reason !== 'action') out.push({ kind: 'failed', ...step, cause: 'action' })
  if (ended && !s?.abandoned) out.push({ kind: 'done', ...step, cause: s?.markedDone ? 'marked' : s?.merged ? 'merged' : 'completed' })
  return out
}

// A caller's older copy never takes the owner's decision back. The decision counter (`Decided.n`, which the step engine
// raises by one with each decision and every later state keeps) orders them: a copy whose `step.decided` is lower than the
// disk's, or has none, gets the disk's, so the old decision is not told again and the watermark does not go down; a higher
// one (a genuine next decision, whatever the clock says) stays. Equal counters are not ordered: they are either the same
// decision or two writes that each made "the next" one from the same state, and the one on disk, committed first, is kept
// (the other's decision is not told). A copy behind the disk's counter is the step from before that decision, so it keeps
// the disk's whole step too (the gate the owner decided is not shown again, no wait is recorded or told for it, and the next
// write from a newer copy does not tell the outstanding gate a second time). Only the step: the rest of a stale copy
// (a log line it adds, say) is the store's existing lost-update behaviour, unchanged.
export function keepDecision(disk: Task | null | undefined, t: Task): Task {
  const was = disk?.step?.decided, now = t.step?.decided
  if (!was || !t.step || (now && now.n > was.n)) return t
  if (!now || now.n < was.n) return { ...t, step: disk!.step! }
  return { ...t, step: { ...t.step, decided: was } }
}

// The task with its drafts saved as events: each gets the next stamp, the task
// keeps the newest MAX_TASK_EVENTS and notes the seq of what it dropped.
// `kept`: the events and floor on disk, which a caller's older copy never replaces.
export function withEvents(t: Task, kept: Pick<Task, 'events' | 'eventsFloor'>, drafts: TaskEventDraft[], now: number, stamp: () => { seq: number, prev: number }): Task {
  const all = [...(kept.events ?? []), ...drafts.map((d): TaskEvent => ({ ...stamp(), at: now, ...d }))]
  const dropped = all.slice(0, Math.max(0, all.length - MAX_TASK_EVENTS))
  const events = all.slice(dropped.length)
  const floor = dropped.reduce((n, e) => Math.max(n, e.seq), kept.eventsFloor ?? 0)
  const { events: _e, eventsFloor: _f, ...rest } = t
  return { ...rest, ...(events.length ? { events } : {}), ...(floor ? { eventsFloor: floor } : {}) }
}

// The next seq: strictly above every one given out, and never below the clock,
// so a seq is never given twice (not for events saved in the same millisecond,
// not after a restart or a deleted task) and equal times have a fixed order.
export const stampOf = (last: number, now: number) => Math.max(now, last + 1)
// The highest seq a set of tasks holds, or dropped.
export function highestSeq(tasks: Pick<Task, 'events' | 'eventsFloor'>[]) {
  let top = 0
  for (const t of tasks) {
    top = Math.max(top, t.eventsFloor ?? 0)
    for (const e of t.events ?? []) top = Math.max(top, e.seq)
  }
  return top
}

// What a data folder is, to tell it from another one put in its place (a restore): its inode and birth time, which a
// reboot or a remount does not change (the device number can). A filesystem that reports no birth time leaves the
// device and inode, which can only say "another folder" too often, never too rarely. Pure: pmStore.ts reads the stat.
export const folderIdentity = (st: { dev: number | bigint, ino: number | bigint, birthtimeMs: number }) =>
  st.birthtimeMs > 0 ? `b:${st.ino}:${Math.round(st.birthtimeMs)}` : `d:${st.dev}:${st.ino}`

// The cursor: which history (a generation the store keeps, pmStore.ts eventsGeneration), and the seq of the last event read.
// Opaque to a consumer: kept and sent back as it came.
const CURSOR_RE = /^e1\.([0-9a-f]{1,16}|0)\.(\d{1,16})$/
export const cursorOf = (gen: string, seq: number) => `e1.${gen || '0'}.${seq}`
export function readCursor(raw: unknown): { install: string, seq: number } | null | undefined { // install: the generation
  if (raw === undefined || raw === '') return undefined
  const m = typeof raw === 'string' ? CURSOR_RE.exec(raw) : null
  return m ? { install: m[1]!, seq: Number(m[2]) } : null
}
// ?limit=: a whole number from 1 to EVENTS_MAX_LIMIT; absent or not a number: the default.
export function limitOf(raw: unknown): number {
  const n = typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : NaN
  return Number.isFinite(n) && n >= 1 ? Math.min(n, EVENTS_MAX_LIMIT) : EVENTS_DEFAULT_LIMIT
}

// What a consumer cannot replay: retention (events the tasks dropped after its
// cursor, up to seq `through`), lost (an event after its cursor is missing from the
// chain: a task file removed or an older copy restored), reset (its cursor is from
// another history: another install's, or this one's before its folder was replaced by a restore)
// or ahead (the event its cursor names is not in this history: past the newest, or gone).
export interface EventsGap { reason: 'retention' | 'lost' | 'reset' | 'ahead', through?: number }
export interface EventOut { seq: number, at: number, task: string, shown: string, project: string, kind: TaskEventKind, step?: number, on?: TaskEventOn, cause?: TaskEventCause, decision?: TaskDecision, by?: Decided['by'] }
export interface EventsPage {
  v: 1
  readAt: number // when the tasks were read (ms, the server's clock)
  mode: 'recent' | 'replay' // recent: no usable cursor, the newest events; replay: the events after the cursor
  events: EventOut[] // oldest first: ascending seq
  next: string // the cursor to send back: the last event returned, else the one given (or the newest seq)
  more: boolean // replay: events after `next` remain, ask again now
  earlier?: true // recent: older events were kept and are not returned
  gap?: EventsGap // explicit: the replay below is not complete
}

// The read: the events of `tasks` after `cursor`, a page of at most `limit`.
// `shown`: a stored task id as the user sees it, and its project's shown key.
export function replayEvents(tasks: Task[], q: { cursor: ReturnType<typeof readCursor>, limit: number }, ctx: { gen: string, now: number, shown: (id: string) => { id: string, project: string } }): EventsPage {
  const all = tasks.flatMap(t => (t.events ?? []).map(e => ({ e, t }))).sort((a, b) => a.e.seq - b.e.seq)
  const tip = highestSeq(tasks), floor = tasks.reduce((n, t) => Math.max(n, t.eventsFloor ?? 0), 0)
  const out = ({ e, t }: typeof all[number]): EventOut => {
    const s = ctx.shown(t.id)
    return { seq: e.seq, at: e.at, task: t.id, shown: s.id, project: s.project, kind: e.kind, ...(e.step !== undefined ? { step: e.step } : {}), ...(e.on ? { on: e.on } : {}), ...(e.cause ? { cause: e.cause } : {}), ...(e.decision ? { decision: e.decision } : {}), ...(e.by ? { by: e.by } : {}) }
  }
  const c = q.cursor
  const kept = new Set(all.map(x => x.e.seq))
  // A cursor names the last event its consumer read: kept, dropped by a task's retention (at or below `floor`), or
  // 0 (before any). One that is none of these names an event this history does not have.
  const reason = !c ? undefined : c.install !== ctx.gen ? 'reset' : c.seq > tip || (c.seq > floor && !kept.has(c.seq)) ? 'ahead' : undefined
  if (!c || reason) {
    const page = all.slice(-q.limit)
    return {
      v: 1, readAt: ctx.now, mode: 'recent', events: page.map(out), next: cursorOf(ctx.gen, page.at(-1)?.e.seq ?? tip), more: false,
      ...(all.length > page.length ? { earlier: true as const } : {}), ...(reason ? { gap: { reason } } : {}),
    }
  }
  const after = all.filter(x => x.e.seq > c.seq), page = after.slice(0, q.limit)
  // Each event names the one committed before it. One that is past the cursor, not kept and not dropped by a
  // task's retention (at or below `floor`) is gone: a file removed, or an older copy of it put back.
  const lost = after.some(x => x.e.prev > c.seq && x.e.prev > floor && !kept.has(x.e.prev))
  return {
    v: 1, readAt: ctx.now, mode: 'replay', events: page.map(out), next: cursorOf(ctx.gen, page.at(-1)?.e.seq ?? c.seq), more: after.length > page.length,
    ...(floor > c.seq ? { gap: { reason: 'retention' as const, through: floor } } : lost ? { gap: { reason: 'lost' as const } } : {}),
  }
}
