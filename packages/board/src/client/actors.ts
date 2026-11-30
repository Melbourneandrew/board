import { ACTORS_LIMIT_MAX, type ActorsPage, type ListedActor } from '../api/routes.ts'

/**
 * Every actor a list has, a page at a time: for what needs them all. With no `prefix` that's everyone down to the
 * profiles directly under a principal, and with one, whoever it lists.
 */
export async function everyActor(
  board: { actors: (query?: { prefix?: string; limit?: number; after?: string }) => Promise<Pick<ActorsPage, 'actors' | 'next'>> },
  prefix?: string,
): Promise<ListedActor[]> {
  const actors: ListedActor[] = []
  let after: string | undefined
  do {
    const page = await board.actors({ limit: ACTORS_LIMIT_MAX, ...(prefix !== undefined ? { prefix } : {}), ...(after !== undefined ? { after } : {}) })
    actors.push(...page.actors)
    after = page.next ?? undefined
  } while (after !== undefined)
  return actors
}
