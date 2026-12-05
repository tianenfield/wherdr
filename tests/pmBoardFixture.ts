// A synthetic board for the board summary's tests and measurements (pmBoardSummary.test.ts):
// three invented projects and as many varied tasks as asked, deterministic, with the records a
// real board carries (long descriptions, 30-line logs, a question, reports, runs, a hidden
// entry). No real task, path or conversation: neutral words only.
import fs from 'node:fs/promises'
import type { createPmStore } from '../server/utils/pmStore'
import { company, vibe } from '../shared/pm/examples'
import type { Run, Task } from '../shared/pm/run'
import type { StepState } from '../shared/pm/steps'

type Store = ReturnType<typeof createPmStore>

// One of these per task, in turn: what the task is doing. `hide` marks the entries the user snoozed or dismissed.
export const KINDS = [
  'todo', 'todo-after', 'worker', 'reviewer', 'question', 'permission', 'auth', 'merge-gate',
  'timeout', 'action-failed', 'stopped', 'needs-human', 'done', 'archived', 'snoozed', 'dismissed',
] as const
export type Kind = typeof KINDS[number]

export const PROJECTS = [
  { key: 'WEB', name: 'Web shop', template: 'company', color: 'blue' },
  { key: 'API', name: 'Api', template: 'company', color: 'teal' },
  { key: 'OPS', name: 'Operations', template: 'vibe', color: 'amber' },
] as const

const WORDS = 'the checkout page keeps a cart across sessions when the customer signs in again, so the totals match the invoice and the stock count stays right after a refund; add a test for the empty cart, a coupon that expires today and a price with three decimals; keep the change small and name the files touched'.split(' ')
// A deterministic generator: the same fixture on every run.
function rng(seed: number) {
  return () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
const sentence = (r: () => number, n: number) => Array.from({ length: n }, () => WORDS[Math.floor(r() * WORDS.length)]!).join(' ')

const step = (s: Partial<StepState>): StepState => ({ at: 1, started: true, since: 1_700_000_000_000, proofs: {}, rounds: {}, ...s })
// company's feature plan: todo, work, review, pr, merge, deploy, done; vibe's simple: todo, work, land, done.
const MERGE = 4

export interface FixtureOptions {
  tasks: number
  // Marks an entry the user hid: the caller applies it (reviewHide needs the settings folder).
  hide?: (id: string, how: 'snoozed' | 'dismissed') => Promise<void>
}
export interface Fixture { ids: string[], byKind: Record<string, string[]>, kinds: Record<string, Kind> }

export async function seedBoard(store: Store, { tasks: count, hide }: FixtureOptions): Promise<Fixture> {
  await store.setEnabled(true)
  await store.saveTemplate(company)
  await store.saveTemplate(vibe)
  await fs.writeFile(store.files.projects, JSON.stringify({ v: 1, projects: PROJECTS.map(p => ({ key: p.key, name: p.name, color: p.color, machine: '', path: `/src/${p.key.toLowerCase()}`, template: p.template, addedAt: 1 })) }))
  const r = rng(7), base = 1_700_000_000_000
  const out: Fixture = { ids: [], byKind: {}, kinds: {} }
  for (let i = 0; i < count; i++) {
    const project = PROJECTS[i % PROJECTS.length]!
    const kind = KINDS[i % KINDS.length]! // 16 kinds and 3 projects: every project gets every kind
    const plain = project.template === 'vibe'
    const added = await store.addTask({ project: project.key, title: `${sentence(r, 4)} ${i + 1}`, type: plain ? 'simple' : 'feature', description: sentence(r, 50 + Math.floor(r() * 150)), tags: i % 3 ? ['checkout'] : ['checkout', 'billing'] })
    const at = base + i * 60_000
    const log = Array.from({ length: 34 }, (_, n) => ({ at: at + n * 1000, by: ['engine', 'worker', 'coordinator'][n % 3]!, text: `${['work', 'review', 'merge'][n % 3]}: ${sentence(r, 12 + Math.floor(r() * 10))}` }))
    let t: Task = { ...added, createdAt: at, log, ...(i % 5 === 0 ? { order: -i } : {}) }
    const stepAt = 1
    switch (kind) {
      case 'todo': t = { ...t, state: 'todo' }; break
      case 'todo-after': t = { ...t, state: 'todo', ...(i > 3 ? { after: out.ids[out.ids.length - 3]! } : {}) }; break
      case 'worker': t = { ...t, state: 'working', step: step({ at: stepAt }) }; break
      case 'reviewer': t = { ...t, state: 'working', step: step({ at: plain ? 1 : 2 }) }; break
      case 'question': t = { ...t, state: 'waiting', waitKind: 'question', waiting: 'Which colour should the badge use?', waitAt: at, question: `${sentence(r, 120)}\n\n${sentence(r, 120)}`, step: step({ at: stepAt }) }; break
      case 'permission': t = { ...t, state: 'waiting', waitKind: 'permission', waiting: 'Allow reading the build folder', waitAt: at, step: step({ at: stepAt }) }; break
      case 'auth': t = { ...t, state: 'waiting', waitKind: 'auth', waiting: 'Sign in to the registry', waitAt: at, step: step({ at: stepAt }) }; break
      case 'merge-gate': t = { ...t, state: 'working', step: step({ at: plain ? 2 : MERGE, yourTurn: { reason: 'user', badge: 'Merge the PR on your Git host' }, proofs: { pr: { link: `https://example.com/acme/shop/pull/${100 + i}` } } }) }; break
      case 'timeout': t = { ...t, state: 'working', step: step({ at: stepAt, deadline: at + 1000, yourTurn: { reason: 'timeout', badge: 'Check work: over 3h' } }) }; break
      case 'action-failed': t = { ...t, state: 'working', step: step({ at: plain ? 2 : MERGE, yourTurn: { reason: 'action', badge: 'Merge the PR: the base moved', error: 'the base moved' } }) }; break
      case 'stopped': t = { ...t, state: 'waiting', waiting: 'Stopped', step: step({ at: stepAt }), stopped: { by: 'user', why: 'wrong direction', at } }; break
      case 'needs-human': t = { ...t, state: 'working', step: step({ at: stepAt }), needsHuman: { kind: 'login', url: 'https://example.com/sign-in', at, pushed: at, step: stepAt } }; break
      case 'done': t = { ...t, state: 'working', step: step({ at: plain ? 3 : 6, done: true, merged: true }) }; break
      case 'archived': t = { ...t, state: 'working', step: step({ at: plain ? 3 : 6, done: true, merged: true }), archived: at + 5000 }; break
      case 'snoozed': case 'dismissed': t = { ...t, state: 'working', step: step({ at: plain ? 2 : MERGE, yourTurn: { reason: 'user', badge: 'Merge the PR on your Git host' } }) }; break
    }
    if (kind === 'worker' || kind === 'reviewer' || kind === 'question') t = { ...t, workReports: [{ step: 'work', text: sentence(r, 80) }] }
    if (kind === 'merge-gate') t = { ...t, tldr: { key: 'k', text: sentence(r, 40), at } }
    await store.saveTask(t)
    if (kind === 'worker' || kind === 'reviewer') {
      const run: Run = { id: `run-${t.id}`, task: t.id, role: kind === 'worker' ? 'worker' : 'reviewer', program: 'claude', model: 'sonnet', machine: '', worktree: `/work/${t.id}`, branch: `task/${t.id}`, instructions: 'x', terminal: `t-${t.id}`, attempt: 1, state: 'running', startedAt: at }
      await store.saveRun(run)
    }
    out.ids.push(t.id)
    out.kinds[t.id] = kind
    ;(out.byKind[kind] ??= []).push(t.id)
    if (kind === 'snoozed' || kind === 'dismissed') await hide?.(t.id, kind)
  }
  return out
}
