// ?after=<cursor>&limit=: the durable task events after a cursor, oldest first, a bounded page
// (taskEvents.ts). No cursor: the newest events and the cursor to go on from.
import { pmStore } from '../../utils/pmStore'

export default defineApi((event) => {
  const q = getQuery(event)
  return pmStore().taskEvents({ cursor: q.after, limit: q.limit })
})
