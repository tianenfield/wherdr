// Two reads of what happened to the tasks, oldest first:
// ?since=<ms>&limit=: from the marks the tasks keep (shared/pm/markEvents.ts), outside the store's write queue.
// ?after=<cursor>&limit=, or neither: the durable task events with their cursor (taskEvents.ts), as deployed
// consumers read them. `since` chooses the first; the two are never mixed.
import { pmStore } from '../../utils/pmStore'
import { HerdrError } from '../../utils/herdr'
import { markEvents, parseEventsQuery, type PmEventsPage } from '../../../shared/pm/markEvents'
import { shownKey, shownTaskId } from '../../../shared/pm/projectKey'

export default defineApi(async (event): Promise<unknown> => {
  const raw = getQuery(event)
  if (raw.since === undefined) return pmStore().taskEvents({ cursor: raw.after, limit: raw.limit })
  if (raw.after !== undefined) throw new HerdrError('bad_input', 'after: not with since')
  return await sinceRead(raw)
})

async function sinceRead(raw: Record<string, unknown>): Promise<PmEventsPage> {
  const q = parseEventsQuery(raw)
  if ('refused' in q) throw new HerdrError('bad_input', q.refused)
  const store = pmStore()
  // The projects as stored: the usual read first runs the store's migrations, which save files, and this read saves nothing.
  const [list, tasks] = await Promise.all([store.storedProjects(), store.tasks()])
  const shown = (id: string) => {
    const p = list.find(x => x.key === id.slice(0, id.lastIndexOf('-')))
    return { id: shownTaskId(list, id), project: p ? shownKey(p) : id.slice(0, id.lastIndexOf('-')) }
  }
  return markEvents(tasks, q, { now: Date.now(), shown })
}
