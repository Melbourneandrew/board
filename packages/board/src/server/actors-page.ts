// A page of a board's actors, as `GET /actors` lists them: for every backend that keeps its own list.
import { actorAbove } from '../contract/profiles.ts'
import { badRequest } from './errors.ts'

/** By handle, whatever its case, then by ID: handles aren't reserved, so several can share one. */
const byHandle = (a: { id: string; handle: string }, b: { id: string; handle: string }) => {
  const [x, y] = [a.handle.toLowerCase(), b.handle.toLowerCase()]
  return x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * A page of `actors`, as `GET /actors` lists them: by handle, those whose handle starts with
 * `prefix`, `limit` of them after the actor a page's `next` names. A profile under another is
 * listed only by a prefix that runs past the handle of the profile above it: `julian/claude/` lists
 * the profiles directly under claude, and `julian/` or none lists claude and not them. `named`
 * lists them at any depth: they were asked for by ID.
 */
export function actorsPage<T extends { id: string; handle: string }>(
  actors: readonly T[],
  query: { prefix?: string | undefined; after?: string | undefined; limit: number; named?: boolean },
): { actors: T[]; next: string | null } {
  const prefix = query.prefix?.toLowerCase()
  const listed = actors
    .filter((actor) => {
      const handle = actor.handle.toLowerCase()
      if (prefix !== undefined && !handle.startsWith(prefix)) return false
      if (query.named || actorAbove(actor.id) === null) return true
      // The handle above it is its own, a part shorter.
      return prefix !== undefined && prefix.length > handle.lastIndexOf('/')
    })
    .sort(byHandle)
  let from = 0
  if (query.after !== undefined) {
    const last = actors.find((actor) => actor.id === query.after)
    if (!last) throw badRequest(`after: ${query.after} isn't where a page of actors ended: pass a page's next`, 'invalid_cursor')
    from = listed.findIndex((actor) => byHandle(actor, last) > 0)
    if (from === -1) from = listed.length
  }
  const page = listed.slice(from, from + query.limit)
  return { actors: page, next: listed.length > from + query.limit ? page.at(-1)!.id : null }
}
