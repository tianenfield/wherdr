// A task's durable events (shared/pm/taskEvents.ts, server/utils/pmStore.ts, GET /api/pm/events):
// what a consumer that was away replays, from the records the task write saves.
// Synthetic tasks only.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPmStore } from '../server/utils/pmStore'
import { checkClient, gateDecision, netContext } from '../server/utils/network'
import { coreRouteAllowed } from '../shared/coreRoutes'
import { publicTask, type Task } from '../shared/pm/run'
import { initialState, onEvent, planSteps, type StepEvent, type StepState } from '../shared/pm/steps'
import type { Template } from '../shared/pm/workflow'
import { EVENTS_MAX_LIMIT, MAX_TASK_EVENTS, cursorOf, folderIdentity, keepDecision, limitOf, readCursor, taskEventDrafts, type EventsPage } from '../shared/pm/taskEvents'

const step = (s: Partial<StepState> = {}): StepState => ({ at: 0, started: true, proofs: {}, rounds: {}, ...s })
const task = (t: Partial<Task> = {}): Task => ({ id: 'WEB-1', project: 'WEB', title: 'Fix the login', description: '', type: 'simple', state: 'working', createdAt: 1, ...t })
const waiting = (t: Task, kind: Task['waitKind'] = 'question'): Task => ({ ...t, state: 'waiting', waiting: 'Which colour?', waitKind: kind })
const working = (t: Task): Task => ({ ...t, state: 'working', waiting: undefined, waitKind: undefined })
const kinds = (a: Task | null, b: Task) => taskEventDrafts(a, b).map(d => [d.kind, d.on, d.cause, d.decision].filter(Boolean).join(':'))

describe('taskEventDrafts: the transitions a write makes', () => {
  it('tells started, a wait and its end, a decision, a failure and the end', () => {
    const todo = task({ state: 'todo' })
    expect(kinds(todo, task({ step: step() }))).toEqual(['started'])
    expect(kinds(task({ step: step() }), waiting(task({ step: step() })))).toEqual(['blocked:owner:question'])
    expect(kinds(waiting(task({ step: step() }), 'permission'), working(task({ step: step() })))).toEqual(['unblocked:owner:permission'])
    expect(kinds(task({ step: step() }), waiting(task({ step: step() }), 'auth'))).toEqual(['blocked:owner:auth'])
    expect(kinds(task({ step: step() }), task({ step: step({ yourTurn: { reason: 'user', badge: 'Review' } }) }))).toEqual(['blocked:owner:review'])
    expect(kinds(task({ step: step() }), task({ step: step(), state: 'waiting', stopped: { by: 'user', why: 'x', at: 1 } }))).toEqual(['blocked:owner:stopped'])
    // The owner's decision is the step engine's own record (steps.ts onEvent), carried in the write of the move it caused.
    const review = task({ step: step({ yourTurn: { reason: 'user', badge: 'Review' } }) })
    expect(kinds(review, task({ step: step({ at: 1, decided: { n: 1, decision: 'approved', by: 'user', at: 5 }, yourTurn: { reason: 'user', badge: 'Sign' } }) })))
      .toEqual(['decided:approved', 'unblocked:owner:review', 'blocked:owner:review'])
    // A failed action fails and waits for the user; the end is done, failed or marked.
    expect(kinds(task({ step: step() }), task({ step: step({ yourTurn: { reason: 'action', badge: 'b', error: 'e' } }) }))).toEqual(['blocked:owner:action', 'failed:action'])
    expect(kinds(task({ step: step() }), task({ step: step({ done: true }) }))).toEqual(['done:completed'])
    expect(kinds(task({ step: step() }), task({ step: step({ done: true, merged: true }) }))).toEqual(['done:merged'])
    expect(kinds(task({ step: step() }), task({ step: step({ done: true, markedDone: true }) }))).toEqual(['done:marked'])
    expect(kinds(task({ step: step() }), task({ step: step({ done: true, abandoned: true }) }))).toEqual(['failed:abandoned'])
    // Finishing while it waited ends the wait first.
    expect(kinds(waiting(task({ step: step() })), task({ step: step({ done: true }) }))).toEqual(['unblocked:owner:question', 'done:completed'])
  })

  it('tells a task parked on another task or for room, and its return', () => {
    const parked = task({ step: step(), parked: { on: 'WEB-2', need: 'secret words', at: 1, before: [] } })
    expect(kinds(task({ step: step() }), parked)).toEqual(['blocked:dependency:task'])
    expect(kinds(parked, task({ step: step() }))).toEqual(['unblocked:dependency:task'])
    expect(kinds(task({ step: step() }), { ...parked, parked: { ...parked.parked!, room: 'host-a' } })).toEqual(['blocked:dependency:room'])
  })

  it('tells nothing for a write that changes none of them, and carries no free text', () => {
    const a = task({ step: step() })
    expect(kinds(a, { ...a, title: 'Renamed', log: [{ at: 1, by: 'engine', text: 'a line' }] })).toEqual([])
    // A wait whose cause changes ends and begins again: an unblocked always names the cause of its blocked.
    expect(kinds(waiting(a), waiting(a, 'permission'))).toEqual(['unblocked:owner:question', 'blocked:owner:permission'])
    expect(kinds(waiting(a), waiting(a))).toEqual([]) // the same wait: nothing
    // A workflow edit that replaced the step the task waits at by another gate of the owner: the same cause at the same index is still another wait.
    expect(taskEventDrafts(waiting(a), waiting(a), true).map(d => [d.kind, d.on, d.cause].join(':'))).toEqual(['unblocked:owner:question', 'blocked:owner:question'])
    expect(kinds(task({ step: step(), parked: { on: 'WEB-2', need: 'x', at: 1, before: [] } }), task({ step: step(), parked: { on: 'WEB-2', need: 'x', at: 1, before: [] } }))).toEqual([])
    // A failed action: the wait first, then the failure (the docs' order). A feature its coordinator closes has no step: nothing.
    const failedAction = { ...a, state: 'waiting' as const, waiting: 'x', step: step({ yourTurn: { reason: 'action' as const, badge: 'b' } }) }
    expect(kinds(a, failedAction)).toEqual(['blocked:owner:action', 'failed:action'])
    expect(kinds(task({ kind: 'feature', state: 'working' }), task({ kind: 'feature', state: 'done', closed: { at: 2, by: 'coordinator' } }))).toEqual([])
    // A task that never started (held for memory or a machine) waits for the engine, not for you, and may be removed: nothing.
    const held = task({ state: 'waiting', waiting: 'held', parked: undefined })
    expect(kinds(task({ state: 'todo' }), held)).toEqual([])
    expect(kinds(held, task({ state: 'todo' }))).toEqual([])
    const secret = task({
      title: 'rotate /home/alice/.ssh keys', description: 'token sk-abc', question: 'Which password?', step: step({ yourTurn: { reason: 'action', badge: 'Badge words', error: 'EACCES /home/alice/x' } }),
      state: 'waiting', waiting: 'Waiting for the prompt text', parked: { on: 'https://example.com/private', need: 'the vault code', at: 1, before: [] },
    })
    const json = JSON.stringify(taskEventDrafts(task({ step: step() }), secret))
    for (const word of ['alice', 'sk-abc', 'password', 'Badge', 'EACCES', 'prompt text', 'example.com', 'vault']) expect(json).not.toContain(word)
  })
})

describe('keepDecision: the decision counter orders a caller\'s copy against the disk', () => {
  const decided = (n: number, at: number, decision: 'approved' | 'sent_back' = 'approved') => ({ n, at, decision, by: 'user' as const })
  const withDecision = (d?: ReturnType<typeof decided>) => task({ step: step({ decided: d }) })

  it('keeps the disk\'s decision for a stale copy with a lower counter, even when its time is not older', () => {
    const disk = withDecision(decided(2, 1000)), stale = withDecision(decided(1, 1000, 'sent_back'))
    const kept = keepDecision(disk, stale)
    expect(kept.step?.decided).toEqual(decided(2, 1000))
    expect(taskEventDrafts(disk, kept).filter(d => d.kind === 'decided')).toEqual([]) // the old one is not told again
    expect(keepDecision(disk, withDecision()).step?.decided).toEqual(decided(2, 1000)) // nor one with no decision at all
  })

  it('keeps the disk\'s step for a stale copy: its step is the one before the decision, not a gate to go back to', () => {
    const at = (n: number, gate: number) => task({ step: step({ at: gate, decided: n ? decided(n, 1000 + n) : undefined, yourTurn: { reason: 'user', badge: `Gate ${gate}` } }), log: [{ at: n, by: 'engine', text: `copy ${n}` }] })
    const disk = at(2, 2), stale = at(1, 1)
    const kept = keepDecision(disk, stale)
    expect(kept.step).toBe(disk.step)
    expect(kept.log).toEqual(stale.log) // what the caller wrote besides the step is its own
    expect(taskEventDrafts(disk, kept)).toEqual([]) // no rollback, so no unblocked and blocked pair
    expect(keepDecision(disk, at(0, 0)).step).toBe(disk.step) // a copy from before any decision too
    // A copy at the same counter is not older: its step is its own (the engine's moves between decisions).
    const same = at(2, 3)
    expect(keepDecision(disk, same).step?.at).toBe(3)
  })

  it('keeps a genuine next decision whose time is earlier than the disk\'s (the clock stepped back)', () => {
    const disk = withDecision(decided(2, 1000)), next = withDecision(decided(3, 900))
    const kept = keepDecision(disk, next)
    expect(kept.step?.decided).toEqual(decided(3, 900))
    expect(taskEventDrafts(disk, kept).filter(d => d.kind === 'decided')).toEqual([{ kind: 'decided', step: 0, decision: 'approved', by: 'user' }])
  })

  it('leaves equal counters to the disk: the same decision tells nothing, a competing one is not told', () => {
    const disk = withDecision(decided(2, 1000))
    expect(keepDecision(disk, withDecision(decided(2, 1000))).step?.decided).toEqual(decided(2, 1000))
    const kept = keepDecision(disk, withDecision(decided(2, 1100, 'sent_back'))) // two writes each made "the second" decision
    expect(kept.step?.decided).toEqual(decided(2, 1000))
    expect(taskEventDrafts(disk, kept).filter(d => d.kind === 'decided')).toEqual([])
  })

  it('has nothing to keep without a decision on disk, and never touches a task with no step', () => {
    const next = withDecision(decided(1, 5))
    expect(keepDecision(null, next)).toBe(next)
    expect(keepDecision(withDecision(), next)).toBe(next)
    const bare = task()
    expect(keepDecision(withDecision(decided(2, 1)), bare)).toBe(bare)
  })
})

describe('the cursor and the limit', () => {
  it('reads what it wrote, refuses anything else, and bounds the page', () => {
    expect(readCursor(cursorOf('ab12cd34', 7))).toEqual({ install: 'ab12cd34', seq: 7 })
    expect(readCursor(cursorOf('', 0))).toEqual({ install: '0', seq: 0 })
    expect(readCursor(undefined)).toBeUndefined()
    expect(readCursor('')).toBeUndefined()
    for (const bad of ['7', 'e1.x.7', 'e1.ab.', 'e2.ab.7', 'e1.ab.-1', 'e1.ab.7 ', 42, {}, ['e1.ab.7']]) expect(readCursor(bad)).toBeNull()
    expect([undefined, '', 'x', '0', '-3', '1.5'].map(limitOf)).toEqual([50, 50, 50, 50, 50, 50])
    expect([limitOf('1'), limitOf('100'), limitOf('101'), limitOf('999999999')]).toEqual([1, EVENTS_MAX_LIMIT, EVENTS_MAX_LIMIT, EVENTS_MAX_LIMIT])
  })

  it('answers GET only, under the same API guard as the board', () => {
    expect(coreRouteAllowed('/api/pm/events?after=e1.0.1', 'GET')).toBe(true)
    expect(coreRouteAllowed('/api/pm/events', 'POST')).toBe(false)
    expect(coreRouteAllowed('/api/pm/board', 'GET')).toBe(true)
  })

  it('keeps the guard of every API route: the passkey lock, the network, cross-site reads, and no agent key', () => {
    const local = checkClient('127.0.0.1', {}, netContext()), lan = checkClient('192.168.1.20', {}, netContext())
    const gate = (o: { unlocked?: boolean, crossSite?: boolean, agentKey?: boolean, lan?: boolean }) =>
      gateDecision({ check: o.lan ? lan : local, unlocked: !!o.unlocked, hostOk: true, crossSite: !!o.crossSite, path: '/api/pm/events', agentKey: o.agentKey })
    expect(gate({ unlocked: true })).toBe('ok')
    expect(gate({ unlocked: false })).toBe('locked') // a passkey is set and this session has not unlocked it
    expect(gate({ unlocked: false, agentKey: true })).toBe('locked') // an agent's screenshot key opens /api/pm/shot only
    expect(gate({ unlocked: true, crossSite: true })).toBe('origin')
    expect(gate({ unlocked: true, lan: true })).toBe('network')
  })
})

describe('the store keeps them with the task, and replays them', () => {
  let dir = ''
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-events-')) })
  afterEach(async () => { vi.restoreAllMocks(); for (const d of [dir, `${dir}.snap`, `${dir}.aside`]) await fs.rm(d, { recursive: true, force: true }) })

  async function open(d = dir) {
    const store = createPmStore(d)
    await store.setEnabled(true)
    // The history a cursor belongs to: the generation the first read hands out.
    const install = readCursor(((await store.taskEvents({})) as EventsPage).next)!.install
    return { store, install }
  }
  async function projects(store: Awaited<ReturnType<typeof open>>['store']) {
    await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: [
      { key: 'WEB', name: 'Web', machine: '', path: '/src/web', addedAt: 1 },
      { key: 'API', name: 'Api', machine: '', path: '/src/api', addedAt: 1 },
    ] }))
  }
  const read = (s: Awaited<ReturnType<typeof open>>['store'], after?: string, limit?: string) => s.taskEvents({ cursor: after, limit }) as Promise<EventsPage>
  const brief = (p: EventsPage) => p.events.map(e => `${e.shown}:${e.kind}${e.cause ?? e.decision ? `:${e.cause ?? e.decision}` : ''}`)
  const stepped = (p: EventsPage) => p.events.map(e => `${e.kind}${e.cause ?? e.decision ? `:${e.cause ?? e.decision}` : ''}@${e.step}`)

  it('shows why the records a task already has are not enough: marks lose the cause, stateRan keeps only the latest wait', async () => {
    const { store } = await open()
    await projects(store)
    const t0 = await store.addTask({ project: 'WEB', title: 'Colours', type: 'simple' })
    let t = await store.saveTask({ ...t0, state: 'working', step: step() })
    t = await store.saveTask(waiting(t, 'question'))
    t = await store.saveTask(working(t))
    t = await store.saveTask(waiting(t, 'permission'))
    t = await store.saveTask(working(t))
    t = await store.saveTask({ ...t, state: 'waiting', stopped: { by: 'user', why: 'x', at: 1 } })
    t = await store.saveTask({ ...t, state: 'working', stopped: undefined })
    t = await store.saveTask({ ...t, step: step({ done: true, abandoned: true }) })
    // The marks repeat, but a question, a permission and a stop are the same "you" mark, and a failure the same "done" mark as a success.
    expect(t.marks!.map(m => (m.done ? 'done' : m.you ? 'you' : 'work'))).toEqual(['work', 'you', 'work', 'you', 'work', 'you', 'work', 'done'])
    // The On state change command tells started and failed once per task, and a wait each time one begins (stateRan.waits: the latest).
    expect(Object.keys(t.stateRan!).sort()).toEqual(['failed', 'started', 'waits'])
    // The events tell all of it.
    expect(brief(await read(store))).toEqual([
      'WEB-1:started', 'WEB-1:blocked:question', 'WEB-1:unblocked:question', 'WEB-1:blocked:permission', 'WEB-1:unblocked:permission',
      'WEB-1:blocked:stopped', 'WEB-1:unblocked:stopped', 'WEB-1:failed:abandoned',
    ])
  })

  it('replays a consumer\'s missed events across tasks, in order, a page at a time, each once', async () => {
    const { store, install } = await open()
    await projects(store)
    const a = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
    const b = await store.addTask({ project: 'API', title: 'B', type: 'simple' })
    // Everything in one millisecond: the order is still total and fixed.
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    let ta = await store.saveTask({ ...a, state: 'working', step: step() })
    let tb = await store.saveTask({ ...b, state: 'working', step: step() })
    const first = await read(store)
    expect(first).toMatchObject({ v: 1, mode: 'recent', more: false, readAt: 1_000_000 })
    expect(brief(first)).toEqual(['WEB-1:started', 'API-1:started'])
    const seqs = first.events.map(e => e.seq)
    expect(seqs[1]).toBeGreaterThan(seqs[0]!)
    // The consumer goes away. Meanwhile: blocks and unblocks, both tasks, a decision, a completion.
    for (let i = 0; i < 3; i++) {
      ta = await store.saveTask(waiting(ta, i % 2 ? 'permission' : 'question'))
      tb = await store.saveTask(waiting(tb, 'auth'))
      ta = await store.saveTask(working(ta))
      tb = await store.saveTask(working(tb))
    }
    ta = await store.saveTask({ ...ta, step: step({ done: true }) })
    // It comes back with its cursor: pages of 5, no event twice, none skipped.
    const all: EventsPage['events'] = []
    let cursor = first.next, pages = 0
    for (;;) {
      const page = await read(store, cursor, '5')
      pages++
      expect(page).toMatchObject({ mode: 'replay' })
      expect(page.events.length).toBeLessThanOrEqual(5)
      expect(page.gap).toBeUndefined()
      all.push(...page.events)
      cursor = page.next
      if (!page.more) break
    }
    expect(pages).toBe(Math.ceil(all.length / 5))
    expect(all.map(e => e.seq)).toEqual([...new Set(all.map(e => e.seq))].sort((x, y) => x - y)) // ascending, no duplicate
    expect(brief({ events: all } as EventsPage)).toEqual([
      ...['question', 'permission', 'question'].flatMap((c, i) => [`WEB-1:blocked:${c}`, 'API-1:blocked:auth', `WEB-1:unblocked:${['question', 'permission', 'question'][i]}`, 'API-1:unblocked:auth']),
      'WEB-1:done:completed',
    ])
    // Ask again from the same place: the same events with the same identities (a consumer drops what it has seen by seq).
    const again = await read(store, first.next, '100')
    expect(again.events.map(e => e.seq)).toEqual(all.map(e => e.seq))
    // Caught up: nothing, and the cursor does not move.
    const none = await read(store, cursor)
    expect(none).toMatchObject({ events: [], more: false, next: cursor })
    expect(readCursor(cursor)).toEqual({ install, seq: all.at(-1)!.seq })
  })

  it('saves the events in the task\'s own file, and sends none of them to the browser', async () => {
    const { store } = await open()
    await projects(store)
    const t0 = await store.addTask({ project: 'WEB', title: 'Colours', type: 'simple' })
    await store.saveTask({ ...t0, state: 'working', step: step() })
    const onDisk = JSON.parse(await fs.readFile(path.join(store.files.tasks, 'WEB-1.json'), 'utf8')) as Task
    expect(onDisk.events).toMatchObject([{ kind: 'started', step: 0 }])
    expect((await store.overview()).tasks[0]).not.toHaveProperty('events')
    expect(publicTask(onDisk)).not.toHaveProperty('eventsFloor')
    expect(await fs.readdir(dir)).not.toContain('task-events.json')
  })

  it('keeps a task file from before them readable, and records only what changes from then on', async () => {
    const { store } = await open()
    await projects(store)
    await fs.mkdir(store.files.tasks, { recursive: true })
    const old = task({ step: step(), createdAt: 5 })
    await fs.writeFile(path.join(store.files.tasks, 'WEB-1.json'), JSON.stringify(old))
    expect(await read(store)).toMatchObject({ events: [], mode: 'recent' })
    await store.saveTask({ ...old, title: 'Another title' }) // nothing it tells
    expect((await read(store)).events).toEqual([])
    await store.saveTask(waiting(old))
    expect(brief(await read(store))).toEqual(['WEB-1:blocked:question'])
  })

  it('keeps the events on disk when a caller\'s older copy is written, and tells only what changed on disk', async () => {
    const { store } = await open()
    await projects(store)
    const t0 = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
    const started = await store.saveTask({ ...t0, state: 'working', step: step() })
    await store.saveTask(waiting(started))
    // A caller still holding the task as it was when it started writes the same wait again: it changes nothing on disk, so tells nothing.
    await store.saveTask(waiting(started))
    // Another writes its old copy with a log line: that copy is working, so the disk really goes back to working. That is told, and the earlier events stay.
    await store.saveTask({ ...started, log: [{ at: 1, by: 'engine', text: 'late' }] })
    expect(brief(await read(store))).toEqual(['WEB-1:started', 'WEB-1:blocked:question', 'WEB-1:unblocked:question'])
  })

  it('keeps each task\'s newest events, and says so when a cursor is older than what was dropped', async () => {
    const { store, install } = await open()
    await projects(store)
    const t0 = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
    let t = await store.saveTask({ ...t0, state: 'working', step: step() })
    const start = await read(store)
    const early = start.next
    for (let i = 0; i < MAX_TASK_EVENTS + 5; i++) t = await store.saveTask(i % 2 ? working(t) : waiting(t)) // 45 after the one it saw: 5 it never saw are dropped
    const onDisk = JSON.parse(await fs.readFile(path.join(store.files.tasks, 'WEB-1.json'), 'utf8')) as Task
    expect(onDisk.events).toHaveLength(MAX_TASK_EVENTS)
    expect(onDisk.eventsFloor).toBeGreaterThan(0)
    expect(onDisk.eventsFloor).toBeLessThan(onDisk.events![0]!.seq)
    // The consumer that left at its first event lost the oldest of them: never claimed complete.
    const expired = await read(store, early, '100')
    expect(expired).toMatchObject({ mode: 'replay', gap: { reason: 'retention', through: onDisk.eventsFloor } })
    expect(expired.events.length).toBe(MAX_TASK_EVENTS)
    // A consumer that kept up past the dropped ones has no gap.
    const kept = await read(store, cursorOf(install, onDisk.eventsFloor!))
    expect(kept.gap).toBeUndefined()
    expect(kept.events.length).toBe(MAX_TASK_EVENTS)
  })

  it('answers a cursor from another install, or past the newest event, with the recent events and a gap', async () => {
    const { store, install } = await open()
    await projects(store)
    const t0 = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
    const t = await store.saveTask({ ...t0, state: 'working', step: step() })
    await store.saveTask(waiting(t))
    const tip = (await read(store)).events.at(-1)!.seq
    const reset = await read(store, cursorOf('feedbeef', 1))
    expect(reset).toMatchObject({ mode: 'recent', gap: { reason: 'reset' } })
    expect(reset.events).toHaveLength(2)
    const ahead = await read(store, cursorOf(install, tip + 1))
    expect(ahead).toMatchObject({ mode: 'recent', gap: { reason: 'ahead' } })
    expect(ahead.events).toHaveLength(2)
    expect((await read(store, cursorOf(install, tip))).gap).toBeUndefined()
    await expect(read(store, 'not-a-cursor')).rejects.toMatchObject({ code: 'bad_input' })
  })

  it('tells history removed outside the engine as a gap, when the cursor is past what is left', async () => {
    const { store } = await open()
    await projects(store)
    const a = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
    const b = await store.addTask({ project: 'API', title: 'B', type: 'simple' })
    await store.saveTask({ ...a, state: 'working', step: step() })
    await store.saveTask({ ...b, state: 'working', step: step() })
    const seen = (await read(store)).next // after B's event, the newest
    expect((await read(store, seen)).gap).toBeUndefined()
    await fs.rm(path.join(store.files.tasks, 'API-1.json')) // B's file is gone with its events
    const after = await read(store, seen)
    expect(after).toMatchObject({ mode: 'recent', gap: { reason: 'ahead' } })
    expect(brief(after)).toEqual(['WEB-1:started'])
  })

  it('leaves no events on a task that never started, so removing it takes none away', async () => {
    const { store, install } = await open()
    await projects(store)
    const a = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
    const b = await store.addTask({ project: 'API', title: 'B', type: 'simple' })
    const seen = (await read(store)).next
    await store.saveTask({ ...b, state: 'waiting', waiting: 'held: no memory', held: 'no memory', step: step({ started: false }) }) // held for the engine, its step not started
    await store.saveTask({ ...a, state: 'working', step: step() })
    expect(brief(await read(store, seen))).toEqual(['WEB-1:started']) // nothing stored for the held task, so removing it loses nothing
    await store.removeTask((await store.task('API-1'))!, 'user', 'removed')
    expect(await read(store, seen)).toMatchObject({ mode: 'replay', events: [{ kind: 'started', task: 'WEB-1' }], next: expect.stringContaining(`e1.${install}.`) })
    expect((await read(store, seen)).gap).toBeUndefined()
  })

  it('survives a restart: the same events, and new seqs above them even when the clock went back', async () => {
    const { store } = await open()
    await projects(store)
    vi.spyOn(Date, 'now').mockReturnValue(5_000_000)
    const t0 = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
    let t = await store.saveTask({ ...t0, state: 'working', step: step() })
    t = await store.saveTask(waiting(t))
    const before = await read(store)
    const restarted = createPmStore(dir)
    expect(await read(restarted)).toEqual(before)
    vi.spyOn(Date, 'now').mockReturnValue(1_000)
    await restarted.saveTask(working(t))
    const after = await read(restarted, before.next)
    expect(brief(after)).toEqual(['WEB-1:unblocked:question'])
    expect(after.events[0]!.seq).toBeGreaterThan(before.events.at(-1)!.seq)
  })

  // The native entry points: the events come from onEvent's own states, never from a flag the test sets.
  describe('the native step engine\'s moves', () => {
    const wf = (steps: unknown[]): Template => ({ id: 'web', version: 1, taskTypes: { simple: { steps } } } as unknown as Template)
    const work = { id: 'work', holder: 'worker', ends: 'report' }
    const gate = (id: string) => ({ id, holder: 'none', ends: 'user' })
    const review = { id: 'review', holder: 'reviewer', ends: 'verdict', sendBack: 'work', rounds: 1 }
    const merge = { id: 'merge', holder: 'none', ends: 'action', action: { kind: 'github.merge', method: 'squash' } }
    const major = { id: 'bug', severity: 'major' as const, title: 'Crashes', proof: 'npm test: 1 failed' }

    // A task driven through a workflow by the step engine, saved to the store after each move.
    async function drive(template: Template) {
      const { store, install } = await open()
      await projects(store)
      const plan = planSteps(template, { type: 'simple' })
      let t = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
      let state = initialState(), at = 1000
      return {
        store, install, plan,
        state: () => state,
        events: () => read(store),
        async move(ev: StepEvent, extra: Partial<Task> = {}) {
          const r = onEvent(plan, state, ev, at += 10)
          expect(r.refused).toBeUndefined()
          state = r.state
          t = await store.saveTask({ ...t, ...extra, state: 'working', step: state })
          return read(store)
        },
      }
    }

    it('tells an owner gate accepted with no merge, and the move to the next gate, as two waits and a plain completion', async () => {
      const d = await drive(wf([work, gate('look'), gate('sign')]))
      await d.move({ kind: 'start' })
      await d.move({ kind: 'report', from: 'worker' })
      await d.move({ kind: 'user' }) // Accept at the first gate: the second has the same cause
      const page = await d.move({ kind: 'user' }) // Accept at the last: the workflow ends, there is no merge
      expect(stepped(page)).toEqual([
        'started@0', 'blocked:review@1',
        'decided:approved@1', 'unblocked:review@1', 'blocked:review@2',
        'decided:approved@2', 'unblocked:review@2', 'done:completed@2',
      ])
      expect(page.events.filter(e => e.kind === 'decided').map(e => e.by)).toEqual(['user', 'user'])
    })

    it('says merged only after a merge step succeeded or the PR was merged, and marked for Mark done', async () => {
      const d = await drive(wf([work, merge]))
      await d.move({ kind: 'start' })
      await d.move({ kind: 'report', from: 'worker' }) // the merge action starts
      expect(brief(await d.move({ kind: 'action-result', ok: true })).at(-1)).toMatch(/:done:merged$/)
      const closed = await drive(wf([work, gate('look')]))
      await closed.move({ kind: 'start' })
      expect(brief(await closed.move({ kind: 'close', pr: 'merged' })).at(-1)).toMatch(/:done:merged$/)
      const marked = await drive(wf([work, gate('look')]))
      await marked.move({ kind: 'start' })
      expect(brief(await marked.move({ kind: 'close', pr: 'closed' })).at(-1)).toMatch(/:done:marked$/)
      // An action that is not a merge (a push) that succeeds, then the workflow ends: finished, not merged.
      const push = await drive(wf([work, { id: 'push', holder: 'none', ends: 'action', action: { kind: 'git.push' } }]))
      await push.move({ kind: 'start' })
      await push.move({ kind: 'report', from: 'worker' })
      expect(brief(await push.move({ kind: 'action-result', ok: true })).at(-1)).toMatch(/:done:completed$/)
      // A failed merge ends nothing and says nothing of a merge.
      const failed = await drive(wf([work, merge]))
      await failed.move({ kind: 'start' })
      await failed.move({ kind: 'report', from: 'worker' })
      expect(brief(await failed.move({ kind: 'action-result', ok: false, error: 'merge: refused' })).at(-1)).not.toMatch(/:done:/)
    })

    it('tells the choice made after the review rounds, by whom, and the wait it ends', async () => {
      const d = await drive(wf([work, review, gate('sign')]))
      await d.move({ kind: 'start' })
      await d.move({ kind: 'report', from: 'worker' })
      await d.move({ kind: 'verdict', from: 'reviewer', findings: [major] }) // round 1: sent back
      await d.move({ kind: 'report', from: 'worker' })
      await d.move({ kind: 'verdict', from: 'reviewer', findings: [major] }) // past the rounds: the choice is the owner's
      expect(d.state().yourTurn?.reason).toBe('rounds')
      const page = await d.move({ kind: 'decide', by: 'user', choice: 'pass' })
      expect(stepped(page).filter(x => /^(blocked:rounds|decided|unblocked:rounds)/.test(x))).toEqual(['blocked:rounds@1', 'decided:pass@1', 'unblocked:rounds@1'])
      expect(page.events.find(e => e.kind === 'decided')).toMatchObject({ decision: 'pass', by: 'user' })
    })

    it('tells the user\'s send-back of a gate as a decision, and the new gate as a new wait', async () => {
      const d = await drive(wf([work, gate('look')]))
      await d.move({ kind: 'start' })
      await d.move({ kind: 'report', from: 'worker' })
      const page = await d.move({ kind: 'back', note: 'The button is cut' })
      expect(stepped(page)).toEqual(['started@0', 'blocked:review@1', 'decided:sent_back@1', 'unblocked:review@1'])
      expect(JSON.stringify(page)).not.toContain('button')
    })

    it('ends a parked task\'s dependency wait when it is closed through the native transition', async () => {
      const d = await drive(wf([work, gate('look')]))
      const parked = { parked: { on: 'WEB-9', need: 'its endpoint', at: 1, before: [] } }
      await d.move({ kind: 'start' }, parked)
      expect(stepped(await d.events())).toEqual(['started@0', 'blocked:task@0'])
      const page = await d.move({ kind: 'close', pr: 'closed' }, parked) // the parked marker stays on the task, as pmBoard saves it
      expect(stepped(page)).toEqual(['started@0', 'blocked:task@0', 'unblocked:task@0', 'done:marked@0'])
    })

    const accept = { id: 'merge', holder: 'none', ends: 'user', action: { kind: 'github.merge', method: 'squash' } }
    const decisions = (p: EventsPage) => p.events.filter(e => e.kind === 'decided').map(e => e.decision)

    it('does not tell a retry of a failed action as a fresh approval', async () => {
      const d = await drive(wf([work, { id: 'push', holder: 'none', ends: 'action', action: { kind: 'git.push' } }]))
      await d.move({ kind: 'start' })
      await d.move({ kind: 'report', from: 'worker' }) // the action starts
      await d.move({ kind: 'action-result', ok: false, error: 'push: refused' })
      expect(d.state().yourTurn?.reason).toBe('action')
      const page = await d.move({ kind: 'user' }) // the owner tries it again
      expect(d.state().acting).toBeTruthy() // the workflow does what it did: the action runs again
      expect(d.state().decided).toBeUndefined()
      expect(decisions(page)).toEqual([])
      expect(stepped(page)).toContain('failed:action@1') // the failure is told, and nothing says it was approved
    })

    it('tells the first Accept of a merge as the approval, and not the button pressed again, before or during the catch-up', async () => {
      const d = await drive(wf([work, accept]))
      await d.move({ kind: 'start' })
      await d.move({ kind: 'report', from: 'worker' })
      await d.move({ kind: 'catch-up', base: 'main', head: 'abc1234' }) // the PR is being updated with its base
      let page = await d.move({ kind: 'user' }) // the first Accept, while it is
      expect(decisions(page)).toEqual(['approved'])
      expect(d.state().decided?.n).toBe(1)
      const at = d.state().decided!.at
      page = await d.move({ kind: 'user' }) // pressed again during the catch-up: the workflow keeps its state, and tells nothing new
      expect(decisions(page)).toEqual(['approved'])
      expect(d.state().decided).toMatchObject({ n: 1, at })
      page = await d.move({ kind: 'user' })
      expect(decisions(page)).toEqual(['approved'])
      expect(d.state().decided).toMatchObject({ n: 1, at })
    })

    it('does not tell an old decision again when a caller\'s older copy is saved, nor lower the watermark, and tells the next real one', async () => {
      const d = await drive(wf([work, gate('a'), gate('b'), gate('c')]))
      await d.move({ kind: 'start' })
      await d.move({ kind: 'report', from: 'worker' })
      await d.move({ kind: 'user' }) // decided 1, at gate a
      const old = d.state()
      await d.move({ kind: 'user' }) // decided 2, at gate b
      const latest = d.state()
      expect(latest.decided!.n).toBe(2)
      const onDisk = async () => (await d.store.task('WEB-1'))!
      // A caller that read the task before the second decision saves its copy.
      const saved = await d.store.saveTask({ ...(await onDisk()), step: old })
      expect(saved.step?.decided).toEqual(latest.decided) // the watermark stays where the disk had it
      expect(decisions(await d.events())).toEqual(['approved', 'approved']) // no third: the first one is not told again
      // A caller holding no decision at all does the same.
      await d.store.saveTask({ ...(await onDisk()), step: { ...old, decided: undefined } })
      expect((await onDisk()).step?.decided).toEqual(latest.decided)
      expect(decisions(await d.events())).toEqual(['approved', 'approved'])
      // The engine's state moves on from the real one: its next decision is told, once.
      const r = onEvent(d.plan, latest, { kind: 'user' }, latest.decided!.at + 10)
      await d.store.saveTask({ ...(await onDisk()), step: r.state })
      expect(decisions(await d.events())).toEqual(['approved', 'approved', 'approved'])
      expect((await onDisk()).step?.decided).toMatchObject({ n: 3 })
    })

    it('tells the Accept that follows a look-again (the approval was dropped) as a new approval', async () => {
      const d = await drive(wf([work, accept]))
      await d.move({ kind: 'start' })
      await d.move({ kind: 'report', from: 'worker' })
      await d.move({ kind: 'user' }) // approved
      expect(d.state().approved).toBeTruthy()
      // Look again: the approval is dropped (the engine's own move), the owner accepts once more.
      await d.move({ kind: 'user' }) // acting: the merge is tried
      await d.move({ kind: 'action-result', ok: false, error: 'interface changed', unapproved: { since: 'abc', head: 'def', files: ['a.ts'] } as never })
      expect(d.state().approved).toBeUndefined()
      expect(decisions(await d.move({ kind: 'user' }))).toEqual(['approved', 'approved'])
      expect(d.state().decided?.n).toBe(2)
    })
  })

  describe('a data folder restored from an older copy', () => {
    // 101, 102, 103 committed; the copy was made after 101; then the copy is put back and 104 is committed.
    async function restored(how: 'replace' | 'in place') {
      const { store, install } = await open()
      await projects(store)
      const [a, b, c] = await Promise.all(['WEB', 'API', 'WEB'].map(project => store.addTask({ project, title: 't', type: 'simple' })))
      await store.saveTask({ ...a!, state: 'working', step: step() })
      const snap = `${dir}.snap`
      await fs.cp(dir, snap, { recursive: true, preserveTimestamps: true })
      await store.saveTask({ ...b!, state: 'working', step: step() })
      await store.saveTask({ ...c!, state: 'working', step: step() })
      const seqs = (await read(store)).events.map(e => e.seq)
      expect(seqs).toHaveLength(3)
      if (how === 'replace') { // the update's rollback: the folder moved aside, the copy put back in its place
        await fs.rename(dir, `${dir}.aside`)
        await fs.cp(snap, dir, { recursive: true, preserveTimestamps: true })
      } else { // the copy laid over the same folder, file by file
        for (const f of await fs.readdir(path.join(dir, 'tasks'))) await fs.rm(path.join(dir, 'tasks', f))
        await fs.cp(snap, dir, { recursive: true, preserveTimestamps: true })
      }
      const reopened = createPmStore(dir)
      const d = await reopened.addTask({ project: 'API', title: 'later', type: 'simple' })
      await reopened.saveTask({ ...d, state: 'working', step: step() }) // 104
      return { reopened, install, seqs }
    }

    it('invalidates every cursor of the old history when the folder is replaced, the one at the copy\'s last event too', async () => {
      const { reopened, install, seqs } = await restored('replace')
      for (const seq of [seqs[0]!, seqs[1]!]) {
        const page = await read(reopened, cursorOf(install, seq))
        expect(page.gap).toEqual({ reason: 'reset' })
        expect(page.mode).toBe('recent')
        expect(page.events.map(e => e.kind)).toEqual(['started', 'started']) // the copy's first event and the new one
      }
      // The cursor a consumer gets now belongs to the new history and works.
      const fresh = await read(reopened)
      expect((await read(reopened, fresh.next)).gap).toBeUndefined()
      expect((await read(createPmStore(dir), fresh.next)).gap).toBeUndefined() // and across a restart
    })

    it('names a folder by its inode and birth time: a device number that changed (a reboot, a remount) is the same folder', () => {
      const st = { dev: 2049, ino: 777, birthtimeMs: 1_700_000_000_123.4 }
      expect(folderIdentity({ ...st, dev: 51713 })).toBe(folderIdentity(st))
      expect(folderIdentity({ ...st, dev: 2049n })).toBe(folderIdentity(st)) // a bigint device too
      expect(folderIdentity({ ...st, ino: 778 })).not.toBe(folderIdentity(st))
      expect(folderIdentity({ ...st, birthtimeMs: st.birthtimeMs + 5000 })).not.toBe(folderIdentity(st))
      // No birth time reported: the device and inode stay in it, so a change can only read as another folder (a reset), never the reverse.
      const bare = { ...st, birthtimeMs: 0 }
      expect(folderIdentity({ ...bare, dev: 51713 })).not.toBe(folderIdentity(bare))
      expect(folderIdentity({ ...bare, ino: 778 })).not.toBe(folderIdentity(bare))
      expect(folderIdentity(bare)).not.toBe(folderIdentity(st))
    })

    // The folder as the filesystem reports it after a reboot or remount: the same inode and birth time, another device number
    // (`by` more than before); `birth: false`: a filesystem that reports no birth time.
    function remounted(by = 7, birth = true) {
      vi.restoreAllMocks()
      const real = fs.stat.bind(fs) as (p: string, o?: unknown) => Promise<import('node:fs').Stats>
      vi.spyOn(fs, 'stat').mockImplementation((async (p: string, o?: unknown) => {
        const st = await real(p, o)
        return String(p) === dir ? { ...st, dev: Number(st.dev) + by, ...(birth ? {} : { birthtimeMs: 0 }) } : st
      }) as never)
    }

    it('keeps the history when the device number changed under the same folder: the cursor still works', async () => {
      const { store, install } = await open()
      await projects(store)
      const t0 = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
      await store.saveTask({ ...t0, state: 'working', step: step() })
      const seen = (await read(store)).next
      remounted()
      const after = createPmStore(dir)
      const page = await read(after, seen)
      expect(page.gap).toBeUndefined()
      expect(readCursor(page.next)!.install).toBe(install)
      await after.saveTask(waiting((await after.task('WEB-1'))!))
      expect(brief(await read(after, seen))).toEqual(['WEB-1:blocked:question'])
    })

    it('still starts a new history for a folder put in its place, with another device number or none reported', async () => {
      const { store, install } = await open()
      await projects(store)
      const t0 = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
      await store.saveTask({ ...t0, state: 'working', step: step() })
      const seen = (await read(store)).next
      const snap = `${dir}.snap`
      await fs.cp(dir, snap, { recursive: true })
      await fs.rename(dir, `${dir}.aside`)
      await fs.cp(snap, dir, { recursive: true })
      remounted()
      const page = await read(createPmStore(dir), seen)
      expect(page.gap).toEqual({ reason: 'reset' })
      expect(readCursor(page.next)!.install).not.toBe(install)
    })

    it('with no birth time reported, a changed device reads as another folder: a reset, the safe side', async () => {
      remounted(0, false)
      const { store } = await open() // the identity is saved from the device and inode
      const seen = (await read(store)).next
      remounted(0, false)
      expect((await read(createPmStore(dir), seen)).gap).toBeUndefined() // the same device: the same folder
      remounted(99, false)
      expect((await read(createPmStore(dir), seen)).gap).toEqual({ reason: 'reset' })
    })

    it('puts back in the same folder: a consumer past the copy is told, one at the copy\'s last event cannot be', async () => {
      const { reopened, install, seqs } = await restored('in place')
      expect((await read(reopened, cursorOf(install, seqs[1]!))).gap).toEqual({ reason: 'ahead' }) // its event is not in this history
      // The documented limit: the cursor at an event the copy has sees only what follows, though 102 and 103 happened.
      const page = await read(reopened, cursorOf(install, seqs[0]!))
      expect(page.gap).toBeUndefined()
      expect(page.events).toHaveLength(1)
    })
  })

  describe('a chain of events that has lost a link', () => {
    async function threeEvents() {
      const { store, install } = await open()
      await projects(store)
      const a = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
      const b = await store.addTask({ project: 'API', title: 'B', type: 'simple' })
      const c = await store.addTask({ project: 'WEB', title: 'C', type: 'simple' })
      await store.saveTask({ ...a, state: 'working', step: step() }) // 101
      await store.saveTask({ ...b, state: 'working', step: step() }) // 102
      await store.saveTask({ ...c, state: 'working', step: step() }) // 103
      return { store, install, first: (await read(store)).events }
    }

    it('says so when a file holding an event past the cursor is removed or put back older, never a clean page', async () => {
      const { store, install, first } = await threeEvents()
      const cursor = cursorOf(install, first[0]!.seq)
      expect((await read(store, cursor)).gap).toBeUndefined()
      const file = path.join(store.files.tasks, 'API-1.json')
      const copy = await fs.readFile(file, 'utf8')
      await fs.rm(file) // the file that holds the middle event is lost
      const lost = await read(createPmStore(dir), cursor)
      expect(brief(lost)).toEqual(['WEB-2:started'])
      expect(lost.gap).toEqual({ reason: 'lost' })
      // A consumer that had read the lost event itself holds a cursor this history no longer has: told too.
      expect((await read(createPmStore(dir), cursorOf(install, first[1]!.seq))).gap).toEqual({ reason: 'ahead' })
      // The same install restored from an older copy of that file, then written again.
      await fs.writeFile(file, JSON.stringify({ ...JSON.parse(copy), events: [], marks: undefined }))
      expect((await read(createPmStore(dir), cursor)).gap).toEqual({ reason: 'lost' })
    })

    it('still chains after a write that failed, and after a restart', async () => {
      const { store, install, first } = await threeEvents()
      const t = (await store.task('WEB-1'))!
      const fsp = (await import('node:fs')).default.promises
      vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('killed before the rename'))
      await expect(store.saveTask(waiting(t))).rejects.toThrow('killed')
      vi.restoreAllMocks()
      await store.saveTask(waiting(t)) // told again: its prev is the last event that was saved, not the one that was not
      await createPmStore(dir).saveTask(working(waiting(t)))
      const page = await read(createPmStore(dir), cursorOf(install, first[0]!.seq))
      expect(page.gap).toBeUndefined()
      expect(brief(page)).toEqual(['API-1:started', 'WEB-2:started', 'WEB-1:blocked:question', 'WEB-1:unblocked:question'])
    })
  })

  describe('a crash around the write that saves a transition', () => {
    // The task file is replaced by a rename (atomicWrite.ts): the event and the transition
    // are in that one file. A process that dies before it leaves both unsaved, after it both saved.
    it('before the rename: neither the transition nor its event, then exactly one event when the engine tells it again', async () => {
      const { store } = await open()
      await projects(store)
      const t0 = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
      const started = await store.saveTask({ ...t0, state: 'working', step: step() })
      const rename = vi.spyOn((await import('node:fs')).default.promises, 'rename').mockRejectedValueOnce(new Error('killed before the rename'))
      await expect(store.saveTask(waiting(started))).rejects.toThrow('killed')
      rename.mockRestore()
      const restarted = createPmStore(dir)
      expect((await restarted.task('WEB-1'))!.state).toBe('working')
      expect(brief(await read(restarted))).toEqual(['WEB-1:started'])
      await restarted.saveTask(waiting(started)) // the engine's next tick finds the same wait
      expect(brief(await read(restarted))).toEqual(['WEB-1:started', 'WEB-1:blocked:question'])
    })

    it('after the rename: both saved, told by no notification yet, replayed once, and not again by the retry', async () => {
      const { store, install } = await open()
      await projects(store)
      const told: unknown[] = []
      store.onStateChanges((t, s) => { told.push([t.id, s]) })
      const t0 = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
      const started = await store.saveTask({ ...t0, state: 'working', step: step() })
      await new Promise(r => setImmediate(r))
      told.length = 0
      const fsp = (await import('node:fs')).default.promises, real = fsp.rename.bind(fsp)
      vi.spyOn(fsp, 'rename').mockImplementationOnce(async (from, to) => { await real(from, to); throw new Error('killed after the rename') })
      const firstSeq = (await read(store)).events[0]!.seq
      await expect(store.saveTask(waiting(started))).rejects.toThrow('killed')
      await new Promise(r => setImmediate(r))
      expect(told).toEqual([]) // the command and notification path never ran: the event is how the consumer learns it
      vi.restoreAllMocks()
      const restarted = createPmStore(dir)
      expect((await restarted.task('WEB-1'))!.state).toBe('waiting')
      expect(brief(await read(restarted))).toEqual(['WEB-1:started', 'WEB-1:blocked:question'])
      await restarted.saveTask(waiting(started)) // the caller never learned it was saved, and tells it again
      expect(brief(await read(restarted))).toEqual(['WEB-1:started', 'WEB-1:blocked:question'])
      // The store that saw the write fail goes on from what is on disk: its next event chains to the one the failed write did commit.
      await store.saveTask(working(waiting(started)))
      const page = await read(createPmStore(dir), cursorOf(install, firstSeq))
      expect(page.gap).toBeUndefined()
      expect(brief(page)).toEqual(['WEB-1:blocked:question', 'WEB-1:unblocked:question'])
    })

    it('leaves a half-written file out of the replay', async () => {
      const { store } = await open()
      await projects(store)
      const t0 = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
      await store.saveTask({ ...t0, state: 'working', step: step() })
      await fs.writeFile(path.join(store.files.tasks, 'WEB-1.json.1234.tmp'), '{"id":"WEB-1","events":[{"seq":1')
      expect(brief(await read(createPmStore(dir)))).toEqual(['WEB-1:started'])
    })
  })

  it('answers within a fixed size, whatever the tasks hold', async () => {
    const { store } = await open()
    await projects(store)
    // Three tasks with a long title, description and wait text, each with more events than it keeps.
    for (const project of ['WEB', 'WEB', 'API']) {
      const t0 = await store.addTask({ project, title: 'x'.repeat(200), type: 'simple' })
      let t = await store.saveTask({ ...t0, description: 'y'.repeat(20000), state: 'working', step: step() })
      for (let i = 0; i < 60; i++) t = await store.saveTask(i % 2 ? working(t) : { ...waiting(t), waiting: 'z'.repeat(500) })
    }
    const big = await read(store, undefined, '100000')
    expect(big.events).toHaveLength(EVENTS_MAX_LIMIT)
    expect(big.earlier).toBe(true)
    const size = Buffer.byteLength(JSON.stringify(big))
    expect(size).toBeLessThan(32 * 1024)
    const json = JSON.stringify(big)
    expect(json).not.toContain('xxxx')
    expect(json).not.toContain('yyyy')
    expect(json).not.toContain('zzzz')
    expect(json).not.toContain(dir)
  })
})
