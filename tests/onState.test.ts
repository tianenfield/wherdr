// A project's On state change command (shared/pm/onState.ts, server/utils/pmOnState.ts):
// each event once per task, a wait each time one begins for a project that opted in (repeatWaits), with its environment,
// its result in the task's log, the user's only.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createPmStore } from '../server/utils/pmStore'
import { issueToken } from '../server/utils/pmCoordinator'
import { updateProject } from '../server/utils/pmProject'
import { runOnState } from '../server/utils/pmOnState'
import { initialState, onEvent, planSteps, type StepEvent } from '../shared/pm/steps'
import type { Template } from '../shared/pm/workflow'
import { cleanOnState, stateChanges, type StateEventIds, type TaskStateName } from '../shared/pm/onState'
import { effectiveProject } from '../shared/pm/workspace'
import type { Project } from '../shared/pm/project'
import type { WorkflowError } from '../shared/pm/workflow'
import type { Task } from '../shared/pm/run'
import type { StepState } from '../shared/pm/steps'

const step = (s: Partial<StepState> = {}): StepState => ({ at: 0, started: true, proofs: {}, rounds: {}, ...s })
const task = (t: Partial<Task> = {}): Task => ({ id: 'CO-1', project: 'CO', title: 'Fix the login', description: '', type: 'feature', state: 'working', tags: ['ABC-123'], createdAt: 1, ...t })

describe('stateChanges', () => {
  it('names each change once: started, waits, done, failed, stopped', () => {
    const todo = task({ state: 'todo' })
    expect(stateChanges(todo, task({ step: step() }))).toEqual(['started'])
    expect(stateChanges(task({ step: step() }), task({ step: step({ yourTurn: { reason: 'user', badge: 'Review' } }) }))).toEqual(['waits'])
    expect(stateChanges(task({ step: step() }), task({ step: step({ done: true }) }))).toEqual(['done'])
    expect(stateChanges(task({ step: step() }), task({ step: step({ done: true, abandoned: true }) }))).toEqual(['failed'])
    expect(stateChanges(task({ step: step() }), task({ step: step(), stopped: { by: 'user', why: 'x', at: 1 } }))).toEqual(['stopped'])
    // Seen before (stateRan): never again.
    expect(stateChanges(task({ step: step() }), task({ step: step({ done: true }), stateRan: { done: 1 } }))).toEqual([])
    expect(stateChanges(task({ step: step() }), task({ step: step({ x: 1 } as Partial<StepState>) }))).toEqual([])
  })

  const review = (at = 0, reason: 'user' | 'action' = 'user') => task({ step: step({ at, yourTurn: { reason, badge: 'Review' } }) })
  const asks = (kind: Task['waitKind'] = 'question', at = 0) => task({ state: 'waiting', waiting: 'Which colour?', waitKind: kind, step: step({ at }) })

  // The opt-in (repeatWaits): the third argument of stateChanges, from the project's setting (pmStore.ts writeTask).
  const on = (before: Task | null, after: Task, replan?: 'renumbered' | 'replaced') => stateChanges(before, after, true, replan)

  it('by default (and for a setting without repeatWaits) tells a wait once per task, as before the opt-in', () => {
    // The first wait; a wait the task already told is not told again, at another gate or with another cause either.
    expect(stateChanges(task({ step: step() }), review())).toEqual(['waits'])
    expect(stateChanges(task({ step: step() }), { ...review(), stateRan: { waits: 1 } })).toEqual([])
    expect(stateChanges(review(), { ...review(1), stateRan: { waits: 1 } })).toEqual([])
    expect(stateChanges(task({ step: step({ at: 1 }) }), { ...review(1), stateRan: { waits: 1 } })).toEqual([])
    expect(stateChanges(task({ step: step() }), { ...asks(), stateRan: { waits: 1, started: 1 } })).toEqual([])
  })

  it('with the opt-in tells each wait for the owner, not only the first of the task', () => {
    // A wait the task already told (stateRan, also a record saved before this rule) does not hide the next one.
    expect(on(task({ step: step() }), { ...review(), stateRan: { waits: 1 } })).toEqual(['waits'])
    expect(on(task({ step: step() }), { ...asks(), stateRan: { waits: 1, started: 1 } })).toEqual(['waits'])
    // Nothing for a write that changes no wait: the same wait again, a log line or a title meanwhile.
    expect(on(review(), { ...review(), stateRan: { waits: 1 } })).toEqual([])
    expect(on(review(), { ...review(), title: 'Renamed', log: [{ at: 1, by: 'engine', text: 'a line' }] })).toEqual([])
    // Back at work, then a wait again.
    expect(on(review(), task({ step: step({ at: 1 }) }))).toEqual([])
    expect(on(task({ step: step({ at: 1 }) }), { ...review(1), stateRan: { waits: 1 } })).toEqual(['waits'])
  })

  it('tells the move from one gate of the owner to the next as a new wait, not a new reason within one wait', () => {
    const decided = (n: number) => ({ n, decision: 'approved' as const, by: 'user' as const, at: 5 })
    const gate = (at: number, n: number) => task({ step: step({ at, decided: decided(n), yourTurn: { reason: 'user', badge: 'Review' } }) })
    expect(on(gate(1, 1), gate(2, 2))).toEqual(['waits'])
    // The workflow's edit (replan) says whether it renumbered the steps, which is no new decision, or replaced the gate.
    expect(on(gate(1, 1), gate(2, 1), 'renumbered')).toEqual([])
    expect(on(gate(1, 1), gate(1, 1), 'replaced')).toEqual(['waits'])
    expect(on(gate(1, 1), gate(1, 1))).toEqual([])
    // A copy older than the disk (its decision counter is behind) never begins a wait.
    expect(on(gate(2, 1), gate(1, 0))).toEqual([])
    expect(on(gate(2, 1), task({ step: step({ at: 1, yourTurn: { reason: 'user', badge: 'Review' } }) }))).toEqual([])
    // One notice per continuous wait: another reason at the same step is the same wait, in either order.
    expect(on(asks('question'), asks('permission'))).toEqual([])
    expect(on(asks('permission'), asks('question'))).toEqual([])
    expect(on(asks('question'), asks('question'))).toEqual([])
  })

  it('leaves a stop and a failed action to their own event, never a wait', () => {
    const stopped = { by: 'user' as const, why: 'x', at: 1 }
    const stop = task({ step: step(), state: 'waiting', stopped })
    expect(on(task({ step: step() }), stop)).toEqual(['stopped'])
    // The second stop (failed is told once) is no wait either; a wait that becomes a stop is not one again.
    expect(on(task({ step: step() }), { ...stop, stateRan: { failed: 1 } })).toEqual([])
    expect(on(asks(), stop)).toEqual(['stopped'])
    expect(on(review(), review(0, 'action'))).toEqual(['failed'])
    expect(on(task({ step: step() }), { ...review(0, 'action'), stateRan: { failed: 1 } })).toEqual([])
  })

  it('tells a task that never started its first wait only, as before', () => {
    const held = task({ state: 'waiting', waiting: 'held' })
    expect(on(task({ state: 'todo' }), held)).toEqual(['waits'])
    expect(on(task({ state: 'todo' }), { ...held, stateRan: { waits: 1 } })).toEqual([])
  })
})

describe('the On state change command', () => {
  let dir = '', store: ReturnType<typeof createPmStore>
  const told: [string, TaskStateName[]][] = []
  const toldIds: StateEventIds[] = []
  const runs: { argv: string[], timeout: number }[] = []
  let answer: { code: number | null, stdout: string, stderr?: string, timed_out?: boolean } = { code: 0, stdout: '' }
  const b64 = (s: string) => Buffer.from(s).toString('base64')
  const deps = () => ({
    store,
    machines: () => [{ key: '', label: 'host', local: true, status: 'online' }] as never,
    call: async <T>(_m: string, p: object): Promise<T> => {
      const { argv, timeout } = p as { argv: string[], timeout: number }
      if (argv[2] === 'printf %s "$HOME"') return { code: 0, stdout: b64('/home/u') } as T
      runs.push({ argv, timeout })
      return answer as T
    },
  })
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-onstate-'))
    store = createPmStore(dir)
    await store.setEnabled(true)
    await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: [{ key: 'CO', name: 'Company', machine: '', path: '/src/co', addedAt: 1 }] }))
    told.length = 0, toldIds.length = 0, runs.length = 0, answer = { code: 0, stdout: '' }
    store.onStateChanges((t, s, ids) => { told.push([t.id, s]); toldIds.push(ids) })
  })
  afterEach(() => fs.rm(dir, { recursive: true, force: true }))
  const settle = () => new Promise(r => setImmediate(r))
  // The project's opt-in: Waits for you at each new wait, not once per task.
  const optIn = () => updateProject(store, 'CO', { onStateChange: { command: 'sync', events: ['waits'], repeatWaits: true } })

  it('runs once when a task is done, with its id and tag in the environment, its result in the log', async () => {
    await updateProject(store, 'CO', { onStateChange: { command: 'jira-sync', events: ['done'] } })
    await store.saveTask(task({ step: step() }))
    await store.saveTask(task({ step: step({ done: true }) }))
    await store.saveTask(task({ step: step({ done: true }) }))
    await settle()
    expect(told).toEqual([['CO-1', ['started']], ['CO-1', ['done']]])
    answer = { code: 0, stdout: b64('moved ABC-123 to Done\nmore') }
    for (const [i, [, s]] of told.entries()) await runOnState(deps(), (await store.task('CO-1'))!, s, toldIds[i])
    // Only the picked event runs, in the clone, 30 s at most, the command never in the line.
    expect(runs).toHaveLength(1)
    const { argv, timeout } = runs[0]!
    expect(timeout).toBe(30)
    expect(argv.slice(4)).toEqual(['/src/co', 'WHERDR_TASK_ID=CO-1', 'WHERDR_TASK_TAG=ABC-123', 'WHERDR_TASK_TITLE=Fix the login', 'WHERDR_TASK_STATE=done', 'WHERDR_TASK_PR=', 'WHERDR_PROJECT=CO', `WHERDR_TASK_EVENT=${(await store.task('CO-1'))!.events!.find(e => e.kind === 'done')!.seq}`, 'sh', '-c', 'jira-sync'])
    expect((await store.task('CO-1'))!.log!.at(-1)!.text).toBe('on state change (done): exit 0: moved ABC-123 to Done / more')
  })

  it('tells each return to a wait for the owner once when the project opted in: second and third rounds, never a repeat within one wait', async () => {
    await optIn()
    const gate = (at: number) => step({ at, yourTurn: { reason: 'user', badge: 'Review' } })
    const at = async (s: StepState, extra: Partial<Task> = {}) => store.updateTask('CO-1', t => ({ ...t, ...extra, step: s }))
    await store.saveTask(task({ step: step() }))
    await at(gate(1))
    await at(gate(1)) // the same write again
    await store.updateTask('CO-1', t => t, { by: 'engine', text: 'a line' }) // an unrelated update
    await store.updateTask('CO-1', t => ({ ...t, title: 'Renamed' }))
    await at(step({ at: 2 })) // sent back: a round of work
    await at(gate(3)) // the second wait
    await at(gate(3))
    await at(step({ at: 4 }))
    await at(gate(5)) // the third
    await settle()
    expect(told).toEqual([['CO-1', ['started']], ['CO-1', ['waits']], ['CO-1', ['waits']], ['CO-1', ['waits']]])
    // Each is a durable event of its own: the ids a consumer tells repeats from duplicates with.
    const blocked = (await store.task('CO-1'))!.events!.filter(e => e.kind === 'blocked')
    expect(blocked).toHaveLength(3)
    expect(new Set(blocked.map(e => e.seq)).size).toBe(3)
  })

  it('tells only the first wait of a task by default: no setting, and a setting without the opt-in', async () => {
    const gate = (at: number) => step({ at, yourTurn: { reason: 'user', badge: 'Review' } })
    const rounds = async (id: string) => {
      await store.saveTask(task({ id, step: step() }))
      for (const at of [1, 3, 5]) {
        await store.updateTask(id, t => ({ ...t, step: gate(at) }))
        await store.updateTask(id, t => ({ ...t, step: step({ at: at + 1 }) }))
      }
    }
    await rounds('CO-1') // no setting at all
    await updateProject(store, 'CO', { onStateChange: { command: 'sync', events: ['waits'] } })
    await rounds('CO-2')
    await settle()
    expect(told.map(([id, s]) => [id, ...s])).toEqual([['CO-1', 'started'], ['CO-1', 'waits'], ['CO-2', 'started'], ['CO-2', 'waits']])
    // The durable events are the same either way: each wait is a blocked.
    expect((await store.task('CO-2'))!.events!.filter(e => e.kind === 'blocked')).toHaveLength(3)
  })

  it('keeps the opt-in in the setting: saved, dropped when off, refused when not a boolean, shared by a workspace', async () => {
    const errors: WorkflowError[] = []
    expect(cleanOnState({ command: 'sync', events: ['waits'], repeatWaits: true }, errors)).toEqual({ command: 'sync', events: ['waits'], repeatWaits: true })
    expect(cleanOnState({ command: 'sync', events: ['waits'], repeatWaits: false }, errors)).toEqual({ command: 'sync', events: ['waits'] })
    expect(cleanOnState({ command: 'sync', events: ['waits'] }, errors)).toEqual({ command: 'sync', events: ['waits'] })
    expect(errors).toEqual([])
    expect(cleanOnState({ command: 'sync', events: ['waits'], repeatWaits: 'yes' }, errors)).toBeUndefined()
    expect(errors.map(e => e.path)).toEqual(['onStateChange.repeatWaits'])
    await optIn()
    expect((await store.project('CO'))?.onStateChange).toEqual({ command: 'sync', events: ['waits'], repeatWaits: true })
    await updateProject(store, 'CO', { onStateChange: { command: 'sync', events: ['waits'] } })
    expect((await store.project('CO'))?.onStateChange).toEqual({ command: 'sync', events: ['waits'] })
    // A member follows its workspace's whole setting, the opt-in with the command.
    const onStateChange = { command: 'sync', events: ['waits' as const], repeatWaits: true as const }
    const ws = { key: 'WS', name: 'Workspace', kind: 'workspace', machine: '', path: '/src', addedAt: 1, shared: { onStateChange } } as unknown as Project
    const member = { key: 'CO', name: 'Company', machine: '', path: '/src/co', addedAt: 1, workspace: 'WS' } as unknown as Project
    expect(effectiveProject(member, ws).onStateChange).toEqual(onStateChange)
  })

  it('does not tell a wait again after a restart, nor for a task whose record predates this rule', async () => {
    await optIn()
    const gate = step({ at: 1, yourTurn: { reason: 'user', badge: 'Review' } })
    await store.saveTask(task({ step: step() }))
    await store.updateTask('CO-1', t => ({ ...t, step: gate }))
    await settle()
    expect(told.map(([, s]) => s)).toEqual([['started'], ['waits']])
    // Another store on the same folder (a restart): the unchanged task saved again tells nothing.
    const again = createPmStore(dir)
    again.onStateChanges((t, s) => { told.push([t.id, s]) })
    await again.saveTask((await again.task('CO-1'))!)
    await again.updateTask('CO-1', t => ({ ...t, log: [{ at: 1, by: 'engine', text: 'x' }] }))
    // A record from before: waiting, with stateRan.waits set and no events.
    const file = path.join(store.files.tasks, 'CO-2.json')
    const old = task({ id: 'CO-2', step: gate, stateRan: { started: 1, waits: 1 } })
    await fs.writeFile(file, JSON.stringify(old))
    await again.saveTask({ ...old, title: 'Renamed' })
    await again.saveTask({ ...old, title: 'Renamed', description: 'more' })
    await settle()
    expect(told.map(([, s]) => s)).toEqual([['started'], ['waits']])
    // Its next real wait is told, once.
    await again.updateTask('CO-2', t => ({ ...t, step: step({ at: 2 }) }))
    await again.updateTask('CO-2', t => ({ ...t, step: step({ at: 3, yourTurn: { reason: 'user', badge: 'Review' } }) }))
    await settle()
    expect(told.slice(2)).toEqual([['CO-2', ['waits']]])
  })

  // The step engine's own states, saved to the store with a workflow: gates of the owner after the first step.
  const flow = (...steps: unknown[]): Template => ({ id: 'co', version: 1, taskTypes: { feature: { steps } } } as unknown as Template)
  const work = { id: 'work', holder: 'worker', ends: 'report' }
  const gate = (id: string) => ({ id, holder: 'none', ends: 'user' })
  async function drive(t: Template, ...evs: StepEvent[]) {
    await store.saveWorkflow('CO', t)
    const plan = planSteps(t, { type: 'feature' })
    let st = initialState(), at = 1000
    for (const ev of evs) st = onEvent(plan, st, ev, at += 10).state
    return { plan, step: st }
  }

  it('does not tell a gate again when an older copy of the task is saved after the owner accepted it', async () => {
    await optIn()
    const { plan, step: atA } = await drive(flow(work, gate('look'), gate('sign')), { kind: 'start' }, { kind: 'report', from: 'worker' })
    const a = await store.saveTask(task({ step: atA })) // the first gate
    const atB = onEvent(plan, atA, { kind: 'user' }, 2000).state // Accept: the next gate, decision 1
    await store.saveTask({ ...a, step: atB })
    const b = (await store.task('CO-1'))!
    await store.logTask(a, 'engine', 'a log line written from the copy read before the Accept') // the stale write
    expect((await store.task('CO-1'))!.step).toEqual(b.step) // the step stays where the Accept put it
    expect((await store.task('CO-1'))!.log!.at(-1)!.text).toBe('a log line written from the copy read before the Accept') // the line itself is kept
    await store.logTask(b, 'engine', 'a log line written from the copy saved after the Accept') // the next log-only write
    await settle()
    expect(told.map(([, s]) => s)).toEqual([['started', 'waits'], ['waits']]) // not A, B, A, B
    expect(toldIds.map(i => i.waits).filter(Boolean)).toHaveLength(2)
    const done = (await store.task('CO-1'))!
    expect(done.events!.filter(e => e.kind === 'blocked')).toHaveLength(2) // one wait per gate: no rollback to record
    expect(done.events!.filter(e => e.kind === 'decided')).toHaveLength(1)
    expect(done.log!.at(-1)!.text).toBe('a log line written from the copy saved after the Accept')
  })

  it('tells a gate the workflow\'s edit replaced, not one it only renumbered', async () => {
    await optIn()
    const first = flow(work, gate('look'), gate('sign'))
    const { step: atLook } = await drive(first, { kind: 'start' }, { kind: 'report', from: 'worker' })
    const saved = await store.saveTask(task({ step: atLook }))
    await settle()
    expect(told.map(([, s]) => s)).toEqual([['started', 'waits']])
    // A step added in front: the task still waits at "look", at another index. No new decision to take.
    await store.saveWorkflow('CO', flow({ id: 'prep', holder: 'worker', ends: 'report' }, work, gate('look'), gate('sign')))
    await settle()
    expect((await store.task('CO-1'))!.step!.at).toBe(2)
    expect(told.map(([, s]) => s)).toEqual([['started', 'waits']])
    // "look" replaced by another gate of the owner: the task is moved to it, at the same index and with the same cause.
    await store.saveWorkflow('CO', flow({ id: 'prep', holder: 'worker', ends: 'report' }, work, gate('check'), gate('sign')))
    await settle()
    const t = (await store.task('CO-1'))!
    expect(t.step!.at).toBe(2)
    expect(told.map(([, s]) => s)).toEqual([['started', 'waits'], ['waits']])
    // Its event is a blocked of its own: the id the command gets is that event's.
    const blocked = t.events!.filter(e => e.kind === 'blocked')
    expect(blocked).toHaveLength(3)
    expect(toldIds.at(-1)).toEqual({ waits: blocked.at(-1)!.seq })
    expect(saved.id).toBe('CO-1')
  })

  it('tells one wait once when its reason changes, also from an older copy with the first reason', async () => {
    await optIn()
    await store.saveTask(task({ step: step() }))
    const asked = (kind: Task['waitKind']) => (t: Task) => ({ ...t, state: 'waiting' as const, waiting: 'Which colour?', waitKind: kind })
    const timedOut = await store.updateTask('CO-1', asked('timeout'))
    await store.updateTask('CO-1', asked('question')) // the reason changes, the wait goes on
    await store.updateTask('CO-1', asked('permission'))
    await store.logTask(timedOut, 'engine', 'a line from a copy that still shows the first reason') // an older copy
    await store.updateTask('CO-1', asked('question'))
    await settle()
    expect(told.map(([, s]) => s)).toEqual([['started'], ['waits']]) // not once per reason
    // The durable events still record each reason (replay and ids are unchanged).
    expect((await store.task('CO-1'))!.events!.filter(e => e.kind === 'blocked').length).toBeGreaterThan(1)
    // After work, the next wait is told again.
    await store.updateTask('CO-1', t => ({ ...t, state: 'working', waiting: undefined, waitKind: undefined, step: step({ at: 1 }) }))
    await store.updateTask('CO-1', t => ({ ...t, step: step({ at: 2, yourTurn: { reason: 'user', badge: 'Review' } }) }))
    await settle()
    expect(told.map(([, s]) => s)).toEqual([['started'], ['waits'], ['waits']])
  })

  it('keeps an event seen when an older copy of the task is saved', async () => {
    await optIn()
    const started = await store.saveTask(task({ step: step() }))
    await store.saveTask({ ...started, step: step({ yourTurn: { reason: 'user', badge: 'Review' } }) })
    // An older copy that still shows the wait the disk shows tells nothing.
    await store.logTask({ ...started, step: step({ yourTurn: { reason: 'user', badge: 'Review' } }) }, 'engine', 'an older copy')
    await store.updateTask('CO-1', t => ({ ...t, title: 'Renamed' }))
    await settle()
    expect(told.map(([, s]) => s)).toEqual([['started'], ['waits']])
    // The copy of before the wait (working) really takes the disk back to work: the store's lost update, not a second wait.
    await store.logTask(started, 'engine', 'an older copy')
    await settle()
    expect(told.map(([, s]) => s)).toEqual([['started'], ['waits']])
    // And the next wait is a wait again: told.
    await store.updateTask('CO-1', t => ({ ...t, step: step({ yourTurn: { reason: 'user', badge: 'Review' } }) }))
    await settle()
    expect(told.map(([, s]) => s)).toEqual([['started'], ['waits'], ['waits']])
  })

  it('gives the command the id of the durable event it tells, empty when there is none', async () => {
    await updateProject(store, 'CO', { onStateChange: { command: 'sync', events: ['started', 'waits', 'done', 'failed'], repeatWaits: true } })
    const ids = toldIds
    await store.saveTask(task({ step: step() }))
    await store.updateTask('CO-1', t => ({ ...t, step: step({ at: 1, yourTurn: { reason: 'user', badge: 'Review' } }) }))
    await store.updateTask('CO-1', t => ({ ...t, step: step({ at: 2 }) }))
    await store.updateTask('CO-1', t => ({ ...t, step: step({ at: 3, yourTurn: { reason: 'user', badge: 'Review' } }) }))
    await store.updateTask('CO-1', t => ({ ...t, step: step({ at: 3, done: true }) }))
    await settle()
    const events = (await store.task('CO-1'))!.events!
    const seqOf = (kind: string, n = 0) => events.filter(e => e.kind === kind)[n]!.seq
    expect(ids).toEqual([{ started: seqOf('started') }, { waits: seqOf('blocked', 0) }, { waits: seqOf('blocked', 1) }, { done: seqOf('done') }])
    expect(seqOf('blocked', 1)).toBeGreaterThan(seqOf('blocked', 0))
    // The environment carries it; a state with no id (told before this rule, or by a caller that gives none) says empty.
    for (const [i, id] of [[0, 'started'], [1, 'waits']] as const) {
      answer = { code: 0, stdout: '' }
      runs.length = 0
      await runOnState(deps(), (await store.task('CO-1'))!, told[i]![1], ids[i])
      expect(runs[0]!.argv).toContain(`WHERDR_TASK_EVENT=${ids[i]![id]}`)
    }
    runs.length = 0
    await runOnState(deps(), (await store.task('CO-1'))!, ['done'])
    expect(runs[0]!.argv).toContain('WHERDR_TASK_EVENT=')
  })

  it('logs a failure and a timeout, never tried again; no setting runs nothing', async () => {
    await runOnState(deps(), task(), ['done'])
    expect(runs).toHaveLength(0)
    await store.saveTask(task({ step: step() }))
    await updateProject(store, 'CO', { onStateChange: { command: 'false', events: ['started', 'failed'] } })
    answer = { code: 1, stdout: '', stderr: b64('no ticket') }
    await runOnState(deps(), task(), ['started'])
    answer = { code: null, stdout: '', timed_out: true }
    await runOnState(deps(), task(), ['stopped'])
    expect(runs).toHaveLength(2)
    expect((await store.task('CO-1'))!.log!.slice(-2).map(l => l.text)).toEqual(['on state change (started): exit 1: no ticket', 'on state change (stopped): timed out after 30 s'])
  })

  it('is set by the user only: a coordinator\'s token is refused', async () => {
    const token = await issueToken(store, 'CO')
    await expect(updateProject(store, 'CO', { onStateChange: { command: 'x', events: ['done'] } }, `Bearer ${token}`)).rejects.toThrow('Only the user sets the On state change command')
    expect((await store.project('CO'))?.onStateChange).toBeUndefined()
  })
})
