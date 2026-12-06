// A project's "On state change" command (the user's only): run on its home
// machine, in its clone, when one of its tasks starts, waits for the user, is
// done, or fails or is stopped. The facts go as environment variables, never
// into the command line. Each event runs at most once per task (Task.stateRan); the project may opt in to `waits`
// running again each time the task begins a new wait for its owner (OnStateChange.repeatWaits, see stateChanges).
import type { Task } from './run'
import type { WorkflowError } from './workflow'
import { prLink } from './run'
import { waitsForUser } from './times'
import { tagOf } from './branchName'
import { ownerWait, type TaskEvent } from './taskEvents'

// The events the user picks; 'failed' covers a task that fails or is stopped.
export const STATE_EVENTS = ['started', 'waits', 'done', 'failed'] as const
export type StateEvent = typeof STATE_EVENTS[number]
// WHERDR_TASK_STATE: the event, 'stopped' for a stop.
export type TaskStateName = 'started' | 'waits' | 'done' | 'failed' | 'stopped'
// repeatWaits (opt-in, absent: off): `waits` runs each time the task begins a new wait for its owner, not once per task.
export interface OnStateChange { command: string, events: StateEvent[], repeatWaits?: true }

export const ON_STATE_TIMEOUT = 30 // seconds
export const COMMAND_MAX = 2000
const isEvent = (e: unknown): e is StateEvent => (STATE_EVENTS as readonly unknown[]).includes(e)

// The setting from a project update: { command, events, repeatWaits? } (an empty command or
// no event clears it, ''), null clears it too. repeatWaits is kept only when true.
export function cleanOnState(raw: unknown, errors: WorkflowError[]): OnStateChange | '' | undefined {
  if (raw === undefined) return
  if (raw === null || raw === '') return ''
  const o = (typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const command = typeof o.command === 'string' ? o.command.trim() : ''
  if (typeof o.command !== 'string' || command.length > COMMAND_MAX || command.includes('\0')) {
    errors.push({ path: 'onStateChange.command', message: `a shell command of at most ${COMMAND_MAX} characters` })
    return
  }
  if (!Array.isArray(o.events) || !o.events.every(isEvent)) {
    errors.push({ path: 'onStateChange.events', message: `a list of ${STATE_EVENTS.join(', ')}` })
    return
  }
  if (o.repeatWaits !== undefined && typeof o.repeatWaits !== 'boolean') {
    errors.push({ path: 'onStateChange.repeatWaits', message: 'true or false' })
    return
  }
  const events = STATE_EVENTS.filter(e => (o.events as unknown[]).includes(e))
  return command && events.length ? { command, events, ...(o.repeatWaits ? { repeatWaits: true as const } : {}) } : ''
}

// What a workflow edit did to a started task (server/utils/pmStore.ts replanTasks): 'renumbered' the steps (the task
// is still at the same step, at another index), or 'replaced' its step by another (moved to the next one it had not passed).
export type Replan = 'renumbered' | 'replaced'

// The task, started, begins a wait for its owner (the user) other than the one on disk (the opt-in `repeatWaits` path;
// without it `waits` is told once per task, see stateChanges). What a "same wait" is, is the one thing this fork's
// detector holds beyond the contract of stateChanges (a started task, a wait of the owner it was not in, never a stop
// or a failed action, never an older copy of the task, never the same wait again, one notice per continuous wait): the
// gate (step) it waits at. So the owner is told each decision opportunity: a second and a third round, the next gate
// after an Accept. What it waits for is not part of it: a reason that changes while the wait goes on (a question, then a
// permission; an older copy still showing the first reason) is the same wait, though the durable `blocked` events
// (taskEvents.ts) tell it. Not a wait: a copy older than the disk (its decision counter is behind the disk's, see
// keepDecision), which can only show again a gate the owner has since decided; and a workflow edit that only renumbered
// the steps. A gate the edit replaced is one, even at the same index and with the same cause.
function waitBegins(was: Task | undefined, after: Task, replan?: Replan): boolean {
  if ((after.step?.decided?.n ?? 0) < (was?.step?.decided?.n ?? 0)) return false
  const w = ownerWait(after), w0 = ownerWait(was)
  if (!w || w.cause === 'stopped' || w.cause === 'action') return false
  if (replan === 'renumbered' && w0) return false
  return replan === 'replaced' || w.step !== w0?.step
}

// What a write changed, from the task on disk to the one written: one name per change (a stop is not also a wait).
// Each event once per task (Task.stateRan). repeatWaits (the project's opt-in, onStateChange.repeatWaits; default off, so
// a record or setting from before it is unchanged): `waits` of a started task runs each time a wait begins (waitBegins)
// instead, so a write that leaves the wait as it was (the same write again, an older copy, a restart, a record from
// before the opt-in) tells nothing. A task that never started keeps its first wait only. replan: see Replan.
export function stateChanges(before: Task | null | undefined, after: Task, repeatWaits = false, replan?: Replan): TaskStateName[] {
  const was = before ?? undefined, s = after.step, fired = (e: StateEvent) => !!after.stateRan?.[e]
  const out: TaskStateName[] = []
  if (s?.started && !was?.step?.started && !fired('started')) out.push('started')
  const ended = !!s?.done && !was?.step?.done
  const failedNow = (ended && !!s?.abandoned) || (s?.yourTurn?.reason === 'action' && was?.step?.yourTurn?.reason !== 'action')
  if (ended && !s?.abandoned && !fired('done')) out.push('done')
  else if (after.stopped && !was?.stopped && !fired('failed')) out.push('stopped')
  else if (failedNow && !fired('failed')) out.push('failed')
  else if (!s?.done && (repeatWaits && s?.started ? waitBegins(was, after, replan) : waitsForUser(after) && !(was && waitsForUser(was)) && !fired('waits'))) out.push('waits')
  return out
}
// The event a state name is picked under.
export const eventOf = (n: TaskStateName): StateEvent => (n === 'stopped' ? 'failed' : n)

// The durable event each state change is, by its seq (taskEvents.ts: the `seq` of GET /api/pm/events), from the events
// saved in the same write: started, done, failed; a stop is its `blocked` (stopped), a wait its `blocked` for the owner.
export type StateEventIds = Partial<Record<TaskStateName, number>>
export function stateEventIds(states: TaskStateName[], saved: TaskEvent[]): StateEventIds {
  const find = (n: TaskStateName) => saved.find(e => (n === 'waits' ? e.kind === 'blocked' && e.on === 'owner' && e.cause !== 'stopped' && e.cause !== 'action'
    : n === 'stopped' ? e.kind === 'blocked' && e.cause === 'stopped' : e.kind === n))?.seq
  return Object.fromEntries(states.flatMap(n => (find(n) !== undefined ? [[n, find(n)!]] : [])))
}

// The command's environment. event: the seq of the durable event this change is (stateEventIds), empty when there is none.
export function stateEnv(task: Task, shownId: string, state: TaskStateName, project: string, event?: number): Record<string, string> {
  return {
    WHERDR_TASK_ID: shownId,
    WHERDR_TASK_TAG: tagOf(task),
    WHERDR_TASK_TITLE: task.title,
    WHERDR_TASK_STATE: state,
    WHERDR_TASK_PR: prLink(task) ?? '',
    WHERDR_PROJECT: project,
    WHERDR_TASK_EVENT: event === undefined ? '' : String(event),
  }
}

// The task log's line: 'on state change (done): exit 0', then the first lines of output.
export function stateLogText(state: TaskStateName, r: { code: number | null, out: string, err?: string } | { error: string }): string {
  if ('error' in r) return `on state change (${state}): not run (${r.error})`
  const head = `on state change (${state}): ${r.code === null ? `timed out after ${ON_STATE_TIMEOUT} s` : `exit ${r.code}`}`
  const lines = [r.out, r.err ?? ''].join('\n').split('\n').map(l => l.trimEnd()).filter(Boolean).slice(0, 3).map(l => l.slice(0, 200))
  return lines.length ? `${head}: ${lines.join(' / ')}` : head
}
