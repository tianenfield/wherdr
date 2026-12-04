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
import type { StepState } from '../shared/pm/steps'
import { EVENTS_MAX_LIMIT, MAX_TASK_EVENTS, cursorOf, limitOf, readCursor, taskEventDrafts, type EventsPage } from '../shared/pm/taskEvents'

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
    // The user's decisions: their accept, their send-back.
    const review = task({ step: step({ yourTurn: { reason: 'user', badge: 'Review' } }) })
    expect(kinds(review, task({ step: step({ approved: { by: 'user', at: 5 } }) }))).toEqual(['decided:approved', 'unblocked:owner:review'])
    expect(kinds(review, task({ step: step({ lastBack: { note: 'n', at: 6 } }) }))).toEqual(['decided:sent_back', 'unblocked:owner:review'])
    // A failed action fails and waits for the user; the end is done, failed or marked.
    expect(kinds(task({ step: step() }), task({ step: step({ yourTurn: { reason: 'action', badge: 'b', error: 'e' } }) }))).toEqual(['blocked:owner:action', 'failed:action'])
    expect(kinds(task({ step: step() }), task({ step: step({ done: true }) }))).toEqual(['done:merged'])
    expect(kinds(task({ step: step() }), task({ step: step({ done: true, markedDone: true }) }))).toEqual(['done:marked'])
    expect(kinds(task({ step: step() }), task({ step: step({ done: true, abandoned: true }) }))).toEqual(['failed:abandoned'])
    // Finishing while it waited ends the wait first.
    expect(kinds(waiting(task({ step: step() })), task({ step: step({ done: true }) }))).toEqual(['unblocked:owner:question', 'done:merged'])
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
  afterEach(async () => { vi.restoreAllMocks(); await fs.rm(dir, { recursive: true, force: true }) })

  async function open(d = dir) {
    const store = createPmStore(d)
    await store.setEnabled(true)
    const install = await store.install()
    return { store, install }
  }
  async function projects(store: Awaited<ReturnType<typeof open>>['store']) {
    await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: [
      { key: 'WEB', name: 'Web', machine: '', path: '/src/web', addedAt: 1 },
      { key: 'API', name: 'Api', machine: '', path: '/src/api', addedAt: 1 },
    ] }))
  }
  const read = (s: Awaited<ReturnType<typeof open>>['store'], after?: string, limit?: string) => s.taskEvents({ cursor: after, limit }) as Promise<EventsPage>
  const brief = (p: EventsPage) => p.events.map(e => `${e.shown}:${e.kind}${e.cause ? `:${e.cause}` : ''}`)

  it('shows why the records a task already has are not enough: marks lose the cause, stateChanges tell each once', async () => {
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
    // The On state change command is told each once per task: the second and third waits are never told.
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
      'WEB-1:done:merged',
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
      const { store } = await open()
      await projects(store)
      const told: unknown[] = []
      store.onStateChanges((t, s) => { told.push([t.id, s]) })
      const t0 = await store.addTask({ project: 'WEB', title: 'A', type: 'simple' })
      const started = await store.saveTask({ ...t0, state: 'working', step: step() })
      await new Promise(r => setImmediate(r))
      told.length = 0
      const fsp = (await import('node:fs')).default.promises, real = fsp.rename.bind(fsp)
      vi.spyOn(fsp, 'rename').mockImplementationOnce(async (from, to) => { await real(from, to); throw new Error('killed after the rename') })
      await expect(store.saveTask(waiting(started))).rejects.toThrow('killed')
      await new Promise(r => setImmediate(r))
      expect(told).toEqual([]) // the command and notification path never ran: the event is how the consumer learns it
      vi.restoreAllMocks()
      const restarted = createPmStore(dir)
      expect((await restarted.task('WEB-1'))!.state).toBe('waiting')
      expect(brief(await read(restarted))).toEqual(['WEB-1:started', 'WEB-1:blocked:question'])
      await restarted.saveTask(waiting(started)) // the caller never learned it was saved, and tells it again
      expect(brief(await read(restarted))).toEqual(['WEB-1:started', 'WEB-1:blocked:question'])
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
