// The board's summary view (GET /api/pm/board?view=summary&projects=A,B): the same cards as the full
// board, filtered by project before any card is built, without a sheet's heavy fields, each with the
// one native answer to "does this wait for the user" and the user's snooze or dismissal.
// Synthetic tasks only (pmBoardFixture.ts).
import fs from 'node:fs/promises'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const dir = vi.hoisted(() => {
  const d = `${process.env.TMPDIR || '/tmp'}/pm-summary-${process.pid}`
  process.env.DATA_DIR = d
  return d
})
const open = vi.hoisted(() => ({ store: undefined as unknown }))
vi.mock('../server/utils/pmStore', async importOriginal => ({ ...await importOriginal<typeof import('../server/utils/pmStore')>(), pmStore: () => open.store }))
vi.mock('../server/utils/coreAdminDeps', () => ({ coreAdminDeps: () => ({ machines: () => [] }) }))

const { createPmStore } = await import('../server/utils/pmStore')
const { board, boardSummary, cardById, reviewHide } = await import('../server/utils/pmBoard')
const { HerdrError } = await import('../server/utils/herdr')
const { checkClient, gateDecision, netContext } = await import('../server/utils/network')
const { coreRouteAllowed } = await import('../shared/coreRoutes')
const { seedBoard } = await import('./pmBoardFixture')
import { SUMMARY_MAX_PROJECTS, parseBoardQuery, summaryCard, type BoardSummary, type SummaryCard } from '../shared/pm/boardSummary'
import { toHandle, type Board } from '../shared/pm/board'
import { company } from '../shared/pm/examples'

type Store = ReturnType<typeof createPmStore>
const small = { store: undefined as unknown as Store, fixture: undefined as unknown as Awaited<ReturnType<typeof seedBoard>> }
const large = { store: undefined as unknown as Store, fixture: undefined as unknown as Awaited<ReturnType<typeof seedBoard>> }

// Each fixture is its own data folder: the board's settings (what is snoozed) are read from DATA_DIR.
const hider = (store: Store) => async (id: string, how: 'snoozed' | 'dismissed') => { await reviewHide(store, how === 'snoozed' ? { id, until: Date.now() + 30 * 86_400_000 } : { id, dismiss: true }) }
beforeAll(async () => {
  small.store = createPmStore(path.join(dir, 'small'))
  small.fixture = await seedBoard(small.store, { tasks: 32, hide: hider(small.store) })
  large.store = createPmStore(path.join(dir, 'large'))
  large.fixture = await seedBoard(large.store, { tasks: 96, hide: hider(large.store) })
  open.store = large.store
})
afterAll(() => fs.rm(dir, { recursive: true, force: true }))
// The full card's times are read against the clock: fixed, two reads of one board are equal.
const fixedClock = () => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now()) }
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); open.store = large.store })

const route = async () => {
  vi.stubGlobal('defineApi', (h: unknown) => h)
  vi.stubGlobal('getQuery', (e: { query: Record<string, unknown> }) => e.query)
  const handler = (await import('../server/api/pm/board.get')).default as unknown as (e: { query: Record<string, unknown> }) => Promise<unknown>
  return async (query: Record<string, unknown> = {}) => handler({ query })
}
const summaryOf = async (query: Record<string, unknown>) => (await (await route())(query)) as BoardSummary
const ids = (cards: { id: string }[]) => cards.map(c => c.id)

describe('the query', () => {
  const refused = (q: Record<string, unknown>) => (parseBoardQuery(q) as { refused?: string }).refused

  it('keeps the full board for no query, and for view=full', () => {
    expect(parseBoardQuery({})).toEqual({ view: 'full' })
    expect(parseBoardQuery({ view: 'full' })).toEqual({ view: 'full' })
    expect(parseBoardQuery({ other: 'x' })).toEqual({ view: 'full' }) // any other parameter is ignored there, as ever
  })

  it('reads the summary and the project keys, once each, any case', () => {
    expect(parseBoardQuery({ view: 'summary' })).toEqual({ view: 'summary' })
    expect(parseBoardQuery({ view: 'summary', projects: 'web' })).toEqual({ view: 'summary', projects: ['WEB'] })
    expect(parseBoardQuery({ view: 'summary', projects: 'WEB, api,WEB' })).toEqual({ view: 'summary', projects: ['WEB', 'API'] })
  })

  it('refuses what it cannot read, so a typo never reads as no filter', () => {
    expect(refused({ view: 'sumary' })).toBe('view: summary or full')
    expect(refused({ view: ['summary', 'full'] })).toBe('view: summary or full')
    expect(refused({ view: '' })).toBe('view: summary or full')
    expect(refused({ projects: 'WEB' })).toMatch(/only with view=summary/) // the full board has no filter
    expect(refused({ view: 'full', projects: 'WEB' })).toMatch(/only with view=summary/)
    expect(refused({ view: 'summary', project: 'WEB' })).toBe('Unknown parameter: project')
    expect(refused({ view: 'summary', projects: '' })).toMatch(/comma-separated project keys/)
    expect(refused({ view: 'summary', projects: 'WEB,' })).toMatch(/comma-separated project keys/)
    expect(refused({ view: 'summary', projects: 'WEB;API' })).toMatch(/comma-separated project keys/)
    expect(refused({ view: 'summary', projects: '../x' })).toMatch(/comma-separated project keys/)
    expect(refused({ view: 'summary', projects: ['WEB', 'API'] })).toBe('projects: one comma-separated list')
    const many = Array.from({ length: SUMMARY_MAX_PROJECTS + 1 }, (_, i) => `P${i}`).join(',')
    expect(refused({ view: 'summary', projects: many })).toBe(`projects: at most ${SUMMARY_MAX_PROJECTS}`)
  })
})

describe('what waits for the user, the question the full board answers wrongly for a consumer that reads it by hand', () => {
  it('shows the misreport: a snoozed or dismissed entry keeps its badge on the full board', async () => {
    const full = await board(large.store)
    const byHand = full.cards.filter(c => c.yourTurn && !c.state?.done).map(c => c.id)
    const handle = toHandle(full.cards).map(c => c.id)
    const hiddenIds = [...large.fixture.byKind.snoozed!, ...large.fixture.byKind.dismissed!]
    expect(hiddenIds).toHaveLength(12)
    // Reading the badge alone, as a projection of the full board does when it leaves `hidden` out, counts the 12 hidden ones.
    expect(byHand.length - handle.length).toBe(12)
    expect(hiddenIds.every(id => byHand.includes(id) && !handle.includes(id))).toBe(true)
  })

  it('tells it once, natively: waitsOnYou is the Tasks to handle rule, and a hidden entry says why it does not count', async () => {
    const { cards } = await summaryOf({ view: 'summary' })
    expect(cards.filter(c => c.waitsOnYou).map(c => c.id).sort()).toEqual(toHandle((await board(large.store)).cards).map(c => c.id).sort())
    for (const id of large.fixture.byKind.snoozed!) expect(cards.find(c => c.id === id)).toMatchObject({ waitsOnYou: false, yourTurn: expect.any(String), hidden: { kind: 'snoozed', until: expect.any(Number) } })
    for (const id of large.fixture.byKind.dismissed!) expect(cards.find(c => c.id === id)).toMatchObject({ waitsOnYou: false, hidden: { kind: 'dismissed' } })
    // What a person must do stays a wait: a question, a login, a gate of the user's, a failed action, a timeout.
    for (const kind of ['question', 'permission', 'auth', 'merge-gate', 'timeout', 'action-failed', 'needs-human', 'stopped'] as const) {
      for (const id of large.fixture.byKind[kind]!) expect(cards.find(c => c.id === id), `${kind} ${id}`).toMatchObject({ waitsOnYou: true })
    }
    // What does not: work in progress, a task not started, a finished one.
    for (const kind of ['todo', 'todo-after', 'worker', 'reviewer', 'done'] as const) {
      for (const id of large.fixture.byKind[kind]!) expect(cards.find(c => c.id === id), `${kind} ${id}`).toMatchObject({ waitsOnYou: false })
    }
  })

  it('carries a *Needs you now* item, a question and a stop without their whole text', async () => {
    const { cards } = await summaryOf({ view: 'summary' })
    const human = cards.find(c => c.id === large.fixture.byKind['needs-human']![0])!
    expect(human).toMatchObject({ needsHuman: { kind: 'login', url: 'https://example.com/sign-in' }, needsPerson: true, waitsOnYou: true })
    const asked = cards.find(c => c.id === large.fixture.byKind.question![0])!
    expect(asked.asks).toEqual({ kind: 'question', text: 'Which colour should the badge use?' }) // the whole question is on the sheet
    expect(cards.find(c => c.id === large.fixture.byKind.stopped![0])).toMatchObject({ stopped: { by: 'user', why: 'wrong direction' } })
    // The status line as the board words it, from the step state the summary leaves out.
    expect(cards.find(c => c.id === large.fixture.byKind['action-failed']![0])!.status).toMatchObject({ tone: expect.any(String), text: expect.stringContaining('base moved') })
  })
})

describe('the projects', () => {
  const only = (full: Board, keys: string[]) => full.cards.filter(c => keys.includes(c.project))

  it('lists exactly the full board\'s cards of the named projects, in the board\'s order, and no others', async () => {
    const full = await board(large.store)
    for (const keys of [['WEB'], ['API'], ['OPS'], ['WEB', 'API'], ['API', 'OPS'], ['WEB', 'API', 'OPS']]) {
      const got = await summaryOf({ view: 'summary', projects: keys.join(',') })
      expect(ids(got.cards), keys.join()).toEqual(ids(only(full, keys)))
      expect(got.cards).toEqual(only(full, keys).map(c => summaryCard(c)))
      expect(got.projects.map(p => p.key)).toEqual(full.projects.filter(p => keys.includes(p.key)).map(p => p.key))
      expect(got.archived).toEqual(Object.fromEntries(Object.entries(full.archived!).filter(([k]) => keys.includes(k))))
    }
    // The order of the names changes nothing; no filter is every project.
    expect(ids((await summaryOf({ view: 'summary', projects: 'OPS,WEB' })).cards)).toEqual(ids((await summaryOf({ view: 'summary', projects: 'WEB,OPS' })).cards))
    expect(ids((await summaryOf({ view: 'summary' })).cards)).toEqual(ids(full.cards))
  })

  it('keeps the board\'s canonical order: not done first in board order, then the done newest first, archived left out and counted', async () => {
    const got = await summaryOf({ view: 'summary' })
    const phases = got.cards.map(c => c.phase)
    expect(phases.indexOf('done')).toBeGreaterThan(phases.lastIndexOf('todo'))
    expect(phases.slice(phases.indexOf('done')).every(p => p === 'done')).toBe(true)
    expect(got.cards.some(c => large.fixture.byKind.archived!.includes(c.id))).toBe(false)
    expect(got.archived).toEqual({ WEB: 2, API: 2, OPS: 2 })
    expect((await summaryOf({ view: 'summary', projects: 'API' })).archived).toEqual({ API: 2 })
  })

  it('names a project by the key it has now or had before: the cards stay the project\'s own', async () => {
    const file = large.store.files.projects
    const before = await fs.readFile(file, 'utf8')
    try {
      const list = JSON.parse(before) as { projects: Record<string, unknown>[] }
      list.projects[0] = { ...list.projects[0], label: 'SHOP', aliases: ['STORE'] }
      await fs.writeFile(file, JSON.stringify(list))
      for (const name of ['SHOP', 'store', 'WEB']) {
        const got = await summaryOf({ view: 'summary', projects: name })
        expect(got.cards.length, name).toBeGreaterThan(0)
        expect(new Set(got.cards.map(c => c.project))).toEqual(new Set(['WEB']))
        expect(got.cards[0]!.shown).toMatch(/^SHOP-/)
        expect(got.projects).toEqual([expect.objectContaining({ key: 'WEB', label: 'SHOP', aliases: ['STORE'] })])
      }
    } finally { await fs.writeFile(file, before) }
  })

  it('refuses a project that is not one of this wherdr\'s, rather than answering an empty one', async () => {
    const call = await route()
    await expect(call({ view: 'summary', projects: 'NOPE' })).rejects.toMatchObject({ code: 'bad_input', message: 'projects: unknown project NOPE' })
    await expect(call({ view: 'summary', projects: 'WEB,NOPE' })).rejects.toMatchObject({ code: 'bad_input' })
    expect((await summaryOf({ view: 'summary', projects: 'WEB' })).cards.length).toBeGreaterThan(0) // the others still answer
  })

  it('chooses the projects before it builds any card: only their workflows are read', async () => {
    const workflow = vi.spyOn(large.store, 'workflow')
    await boardSummary(large.store, [], ['WEB'])
    expect([...new Set(workflow.mock.calls.map(c => c[0]))]).toEqual(['WEB'])
    workflow.mockClear()
    await boardSummary(large.store, [])
    expect([...new Set(workflow.mock.calls.map(c => c[0]))].sort()).toEqual(['API', 'OPS', 'WEB'])
    workflow.mockRestore()
  })
})

describe('what the full board lists without a filter, and what Tasks to handle says while the switch is off', () => {
  it('lists the retained cards of a removed project and counts its archived tasks, as the full board does', async () => {
    const store = createPmStore(path.join(dir, 'removed'))
    await store.setEnabled(true)
    await store.saveTemplate(company)
    await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: [
      { key: 'WEB', name: 'Web', machine: '', path: '/src/web', template: 'company', addedAt: 1 },
      { key: 'API', name: 'Api', machine: '', path: '/src/api', template: 'company', addedAt: 1 },
    ] }))
    const done = { at: 6, started: true, done: true, merged: true, proofs: {}, rounds: {} }
    for (const [project, archived] of [['WEB', undefined], ['WEB', 5000], ['API', undefined]] as const) {
      const t = await store.addTask({ project, title: `Finished in ${project}`, type: 'feature' })
      await store.saveTask({ ...t, state: 'working', step: done, ...(archived ? { archived } : {}) })
    }
    await store.removeProject('WEB')
    open.store = store
    const full = await board(store)
    expect(ids(full.cards).sort()).toEqual(['API-1', 'WEB-1']) // the board keeps a removed project's retained task
    expect(full.archived).toEqual({ WEB: 1 })
    const got = await summaryOf({ view: 'summary' })
    expect(ids(got.cards)).toEqual(ids(full.cards))
    expect(got.cards).toEqual(full.cards.map(c => summaryCard(c)))
    expect(got.archived).toEqual(full.archived)
    expect(got.projects.map(p => p.key)).toEqual(['API'])
    // Naming a project still keeps to it.
    expect(ids((await summaryOf({ view: 'summary', projects: 'API' })).cards)).toEqual(['API-1'])
  })

  it('says nothing waits while project management is off, as Tasks to handle does, and keeps the cards', async () => {
    vi.stubGlobal('defineApi', (h: unknown) => h)
    const handle = (await import('../server/api/pm/handle.get')).default as unknown as () => Promise<{ id: string }[]>
    const on = await summaryOf({ view: 'summary' })
    expect((await handle()).map(c => c.id).sort()).toEqual(on.cards.filter(c => c.waitsOnYou).map(c => c.id).sort())
    expect(on.cards.filter(c => c.waitsOnYou)).toHaveLength(48)
    await large.store.setEnabled(false)
    try {
      expect(await handle()).toEqual([])
      const off = await summaryOf({ view: 'summary' })
      expect(ids(off.cards)).toEqual(ids(on.cards)) // still there to inspect
      expect(off.cards.some(c => c.waitsOnYou)).toBe(false)
      expect(off.cards.filter(c => c.yourTurn).length).toBe(on.cards.filter(c => c.yourTurn).length) // what they wait on is still said
      expect((await summaryOf({ view: 'summary', projects: 'WEB' })).cards.some(c => c.waitsOnYou)).toBe(false)
    } finally { await large.store.setEnabled(true) }
    expect((await summaryOf({ view: 'summary' })).cards.filter(c => c.waitsOnYou)).toHaveLength(48)
  })
})

describe('the same cards, lighter', () => {
  const HEAVY = ['description', 'specNotes', 'wsFiles', 'log', 'starts', 'plan', 'state', 'workReports', 'tldr', 'tldrWaits', 'times', 'agents', 'released', 'removable']

  it('leaves out what only a sheet needs, with the detail one read away', async () => {
    const got = await summaryOf({ view: 'summary' })
    for (const c of got.cards) for (const key of HEAVY) expect(c, `${c.id} ${key}`).not.toHaveProperty(key)
    expect(got.cards.some(c => 'asks' in c && 'full' in (c.asks as object))).toBe(false)
    // The sheet's read, GET /api/pm/archived?id=, still gives the whole card, archived or not.
    fixedClock()
    const full = await board(large.store)
    // (That read builds the card without the user's snooze or dismissal: `hidden` is the one field it lacks, which is why a wait is read from the summary or Tasks to handle.)
    const bare = ({ hidden: _, ...card }: Board['cards'][number]) => card
    for (const c of got.cards.slice(0, 5).concat(got.cards.filter(x => x.hidden).slice(0, 2))) expect((await cardById(large.store, [], c.id)).card).toEqual(bare(full.cards.find(x => x.id === c.id)!))
    const archived = (await cardById(large.store, [], large.fixture.byKind.archived![0]))!.card!
    expect(archived).toMatchObject({ archived: expect.any(Number), description: expect.any(String), log: expect.any(Array) })
  })

  it('is a small share of the full board, measured on the 32 and 96 task fixtures', async () => {
    const size = (v: unknown) => JSON.stringify(v).length
    for (const [name, fx, per] of [['32', small, 0.22], ['96', large, 0.22]] as const) {
      open.store = fx.store
      const full = size(await (await route())({})), lean = size(await summaryOf({ view: 'summary' })), one = size(await summaryOf({ view: 'summary', projects: 'OPS' }))
      expect(lean / full, `${name} tasks: summary / full`).toBeLessThan(per)
      expect(one / full, `${name} tasks: one project`).toBeLessThan(per / 2)
    }
  })
})

describe('the full board and the guards, unchanged', () => {
  it('answers no query and view=full with the board it always gave, description, log and plan included', async () => {
    const call = await route()
    fixedClock()
    const legacy = (await call({})) as Board
    expect(legacy).toEqual(await board(large.store))
    expect(await call({ view: 'full' })).toEqual(legacy)
    expect(await call({ cacheBust: '1' })).toEqual(legacy)
    expect(legacy.cards[0]).toMatchObject({ description: expect.any(String), log: expect.any(Array), plan: expect.any(Array) })
    expect(legacy.projects[0]).toHaveProperty('types')
    expect(legacy).not.toHaveProperty('v')
  })

  it('refuses a bad view or filter with bad_input before reading the board', async () => {
    const call = await route()
    for (const q of [{ view: 'sumary' }, { projects: 'WEB' }, { view: 'summary', projects: '' }, { view: 'summary', extra: '1' }]) {
      await expect(call(q), JSON.stringify(q)).rejects.toBeInstanceOf(HerdrError)
      await expect(call(q)).rejects.toMatchObject({ code: 'bad_input' })
    }
  })

  it('stays a GET under the board\'s guard: the passkey lock, the network, cross-site reads, and no agent key', () => {
    expect(coreRouteAllowed('/api/pm/board?view=summary&projects=WEB', 'GET')).toBe(true)
    expect(coreRouteAllowed('/api/pm/board?view=summary', 'POST')).toBe(false)
    const local = checkClient('127.0.0.1', {}, netContext()), lan = checkClient('192.168.1.20', {}, netContext())
    const gate = (o: { unlocked?: boolean, crossSite?: boolean, agentKey?: boolean, lan?: boolean }) =>
      gateDecision({ check: o.lan ? lan : local, unlocked: !!o.unlocked, hostOk: true, crossSite: !!o.crossSite, path: '/api/pm/board', agentKey: o.agentKey })
    expect(gate({ unlocked: true })).toBe('ok')
    expect(gate({ unlocked: false })).toBe('locked')
    expect(gate({ unlocked: false, agentKey: true })).toBe('locked')
    expect(gate({ unlocked: true, crossSite: true })).toBe('origin')
    expect(gate({ unlocked: true, lan: true })).toBe('network')
  })
})

// A summary card read back: every field the type names, no other.
it('has the fields of SummaryCard and no others', async () => {
  const known = new Set<keyof SummaryCard>(['id', 'shown', 'project', 'color', 'title', 'tags', 'links', 'kind', 'feature', 'column', 'phase', 'step', 'holder', 'waitsOnYou', 'yourTurn', 'hidden', 'needsHuman', 'needsPerson', 'userLabel', 'asks', 'stopped', 'stall', 'held', 'parked', 'after', 'mergeAfter', 'sameFiles', 'queue', 'queueOut', 'status', 'prNow', 'pr', 'branch', 'terminal', 'report'])
  const seen = new Set<string>()
  for (const c of (await summaryOf({ view: 'summary' })).cards) for (const k of Object.keys(c)) seen.add(k)
  expect([...seen].filter(k => !known.has(k as keyof SummaryCard))).toEqual([])
  for (const k of ['id', 'shown', 'project', 'title', 'tags', 'links', 'column', 'phase', 'holder', 'waitsOnYou', 'yourTurn', 'hidden', 'needsHuman', 'asks', 'stopped', 'status', 'terminal']) expect(seen.has(k), k).toBe(true)
})
