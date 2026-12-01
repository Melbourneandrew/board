import { describe, expect, it } from 'vitest'
import { createBoardClient, type BoardClient } from '../src/client/client.ts'
import { everyActor } from '../src/client/actors.ts'
import { a2 } from '../src/server/a2.ts'
import { memory } from '../src/store/memory.ts'
import { board, BOARD_URL, caller, personToken, testAuth, testBoard, workflowToken } from './harness.ts'
import { oidcTokens } from '../src/access/index.ts'

type Team = { fetch: (request: Request) => Promise<Response> }

/** A person's handle on the board, over its HTTP handler, as themselves or as a profile. */
async function as(team: Team, user: string, profile: string | null = null): Promise<BoardClient> {
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => team.fetch(new Request(input, init))) as typeof globalThis.fetch
  return createBoardClient({ url: BOARD_URL, token: await personToken(user), fetch, profile })
}

const JULIAN = 'vercel:user:u_julian'

/** A board where Julian, two of his agents, three profiles under one of them, and Ada have each written. */
async function written(team: Team = testBoard()) {
  const julian = await as(team, 'u_julian')
  for (const profile of [null, 'claude', 'codex', 'claude/812', 'claude/790', 'claude/812/sub']) await (await as(team, 'u_julian', profile)).post('dev', `hello from ${profile ?? 'julian'}`)
  await (await as(team, 'u_ada')).post('dev', 'hello from ada')
  return { team, julian }
}

const handles = (page: { actors: { handle: string }[] }) => page.actors.map((actor) => actor.handle)

describe('listing actors', () => {
  it('stops at the profiles directly under a principal with no prefix, by handle', async () => {
    const { julian } = await written()
    const page = await julian.actors()
    expect(handles(page)).toEqual(['u_ada', 'u_julian', 'u_julian/claude', 'u_julian/codex'])
    expect(page.next).toBeNull()
    expect(page.cursor).toEqual(expect.any(String))
  })

  it('lists what is under a profile only by a prefix that runs past it, one level at a time', async () => {
    const { julian } = await written()
    const under = async (prefix: string) => handles(await julian.actors({ prefix }))
    expect(await under('u_jul')).toEqual(['u_julian', 'u_julian/claude', 'u_julian/codex'])
    expect(await under('u_julian/')).toEqual(['u_julian/claude', 'u_julian/codex'])
    // Up to the profile, and not past it: its own name, whole or in part, lists it and nothing under it.
    expect(await under('u_julian/cl')).toEqual(['u_julian/claude'])
    expect(await under('u_julian/claude')).toEqual(['u_julian/claude'])
    expect(await under('u_julian/claude/')).toEqual(['u_julian/claude/790', 'u_julian/claude/812'])
    expect(await under('u_julian/claude/8')).toEqual(['u_julian/claude/812'])
    expect(await under('u_julian/claude/812/')).toEqual(['u_julian/claude/812/sub'])
    // In any case, as handles match.
    expect(await under('U_Julian/Claude/')).toEqual(['u_julian/claude/790', 'u_julian/claude/812'])
    expect(await under('u_nobody/')).toEqual([])
  })

  it('reads a page at a time: next is where the page after it starts, and null on the last', async () => {
    const { julian } = await written()
    const first = await julian.actors({ limit: 3 })
    expect(handles(first)).toEqual(['u_ada', 'u_julian', 'u_julian/claude'])
    expect(first.next).toBe(`${JULIAN}+claude`)
    const second = await julian.actors({ limit: 3, after: first.next! })
    expect(handles(second)).toEqual(['u_julian/codex'])
    expect(second.next).toBeNull()
    // A prefix pages the same way.
    const one = await julian.actors({ prefix: 'u_julian/claude/', limit: 1 })
    expect(handles(one)).toEqual(['u_julian/claude/790'])
    expect(handles(await julian.actors({ prefix: 'u_julian/claude/', limit: 1, after: one.next! }))).toEqual(['u_julian/claude/812'])
    expect(await everyActor(julian, 'u_julian/claude/').then((actors) => actors.map((actor) => actor.id))).toEqual([`${JULIAN}+claude/790`, `${JULIAN}+claude/812`])
  })

  it('refuses a page after an actor the board has none of, and a limit past 500', async () => {
    const { team } = await written()
    const julian = caller(team.fetch, await personToken('u_julian'))
    expect((await julian('GET', '/actors?after=vercel:user:u_nobody')).body.error).toMatchObject({ code: 'invalid_cursor' })
    expect((await julian('GET', '/actors?limit=501')).status).toBe(400)
    expect((await julian('GET', '/actors?limit=500')).status).toBe(200)
  })

  it('names by handle whoever has it in full, at any depth and in any case', async () => {
    const { team, julian } = await written()
    const page = await julian.actors({ handle: ['u_julian/claude/812', 'U_Ada', 'u_julian/claude/81', 'u_nobody'] })
    expect(page.actors.map((actor) => actor.id).sort()).toEqual(['vercel:user:u_ada', `${JULIAN}+claude/812`])
    expect(page.next).toBeNull()
    // Over the route, each handle is a value of its own, in any case, and an ID beside them names its actor too.
    // A handle names who has it whole: claude, and none of the profiles its handle leads.
    const { body } = await caller(team.fetch, await personToken('u_julian'))('GET', `/actors?handle=U_Julian/Claude&handle=U_ADA&id=${encodeURIComponent(`${JULIAN}+claude/790`)}`)
    expect(body.actors.map((actor: { handle: string }) => actor.handle)).toEqual(['u_ada', 'u_julian/claude', 'u_julian/claude/790'])
    // More than a request holds goes in several, and answers as one.
    const many = await julian.actors({ handle: [...Array.from({ length: 120 }, (_, n) => `u_nobody/${n}`), 'u_julian/claude/812/sub'] })
    expect(many.actors.map((actor) => actor.id)).toEqual([`${JULIAN}+claude/812/sub`])
    expect((await caller(team.fetch, await personToken('u_julian'))('GET', `/actors?${Array.from({ length: 101 }, (_, n) => `handle=h${n}`).join('&')}`)).status).toBe(400)
  })

  it('names by ID at any depth, with no page after', async () => {
    const { julian } = await written()
    const page = await julian.actors({ id: [`${JULIAN}+claude/812/sub`, `${JULIAN}+claude`, 'vercel:user:u_nobody'] })
    expect(page.actors.map((actor) => actor.id).sort()).toEqual([`${JULIAN}+claude`, `${JULIAN}+claude/812/sub`])
    expect(page.next).toBeNull()
  })

  it('answers everyone it names, whatever a page would hold: a limit or an after says nothing of them', async () => {
    const { julian } = await written()
    const ids = ['vercel:user:u_ada', JULIAN, `${JULIAN}+claude`, `${JULIAN}+codex`, `${JULIAN}+claude/812`]
    const byId = await julian.actors({ id: ids, limit: 2, after: `${JULIAN}+codex` })
    expect(byId.actors.map((actor) => actor.id).sort()).toEqual([...ids].sort())
    expect(byId.next).toBeNull()
    const byHandle = await julian.actors({ handle: ['u_ada', 'u_julian', 'u_julian/claude/790'], limit: 1, after: JULIAN })
    expect(byHandle.actors.map((actor) => actor.handle).sort()).toEqual(['u_ada', 'u_julian', 'u_julian/claude/790'])
    // A prefix still narrows who is named.
    expect((await julian.actors({ id: ids, prefix: 'u_julian/c' })).actors.map((actor) => actor.handle).sort()).toEqual(['u_julian/claude', 'u_julian/claude/812', 'u_julian/codex'])
  })

  it('answers the route as before with no query, down to the profiles directly under a principal', async () => {
    const { team } = await written()
    const { status, body } = await caller(team.fetch, await personToken('u_julian'))('GET', '/actors')
    expect(status).toBe(200)
    expect(body.actors.map((actor: { handle: string }) => actor.handle)).toEqual(['u_ada', 'u_julian', 'u_julian/claude', 'u_julian/codex'])
    expect(body).toMatchObject({ cursor: expect.any(String), next: null })
  })
})

describe('a handle written in a text', () => {
  /** A board whose backend answers actors two a page, whatever it's asked for: every page says where the next starts. */
  function twoAPage() {
    const backend = a2({ store: memory() })
    const paged: typeof backend = { ...backend, actors: (asker, query, signal) => backend.actors(asker, { ...query, limit: Math.min(query.limit ?? 2, 2) }, signal) }
    return board({ backend: paged, url: BOARD_URL, authenticate: oidcTokens(testAuth) })
  }

  it('settles to an actor on any page of the list, and to a profile under another, which the list leaves out', async () => {
    const { julian } = await written(twoAPage())
    // The list is four actors long, two a page: codex is on its second page.
    expect((await julian.actors()).next).not.toBeNull()
    const posted = await julian.post('dev', '@u_julian/codex and @u_julian/claude/812/sub and @u_julian/claude/999')
    expect((await julian.thread(posted.id)).message.text).toBe(`@[${JULIAN}+codex] and @[${JULIAN}+claude/812/sub] and @u_julian/claude/999`)
    expect(posted.mentions?.map((mention) => [mention.written, mention.actor?.id ?? null])).toEqual([
      ['@u_julian/codex', `${JULIAN}+codex`],
      ['@u_julian/claude/812/sub', `${JULIAN}+claude/812/sub`],
      ['@u_julian/claude/999', null],
    ])
  })

  it('leaves a handle as typed when a profile under another shares it with one the list has', async () => {
    const team = testBoard()
    await team.createGrant({ principals: [{ kind: 'github', repository: 'acme/web' }], can: { '*': ['read', 'post'] } })
    // A workflow of acme/web as its profile claude, and a person acme as web/claude: both go by acme/web/claude.
    const workflow = caller(team.fetch, await workflowToken(), { 'x-board-profile': 'claude' })
    expect((await workflow('POST', '/messages', { channel: 'dev', text: 'from the workflow' })).status).toBe(201)
    const julian = await as(team, 'u_julian')
    const alone = await julian.post('dev', '@acme/web/claude can you look?')
    expect(alone.text).toBe('@[github:repo:123456+claude] can you look?')
    await (await as(team, 'acme', 'web/claude')).post('dev', 'from the person')
    const shared = await julian.post('dev', '@acme/web/claude can you look?')
    expect(shared.text).toBe('@acme/web/claude can you look?')
    expect(shared.mentions).toMatchObject([{ written: '@acme/web/claude', actor: null }])
    expect(shared.mentions![0]!.candidates.map((actor) => actor.id).sort()).toEqual(['github:repo:123456+claude', 'vercel:user:acme+web/claude'])
  })

  /** A board whose backend notes each list of actors it's asked for: the handles named, or none for the list itself. */
  function counting() {
    const backend = a2({ store: memory() })
    const asked: (string[] | undefined)[] = []
    const noting: typeof backend = { ...backend, actors: (asker, query, signal) => (asked.push(query.handle as string[] | undefined), backend.actors(asker, query, signal)) }
    return { team: board({ backend: noting, url: BOARD_URL, authenticate: oidcTokens(testAuth) }), asked }
  }

  it('asks once for all of the handles a text has that could be under a profile, a hundred a request', async () => {
    const { team, asked } = counting()
    const julian = await as(team, 'u_julian')
    const posted = await julian.post('dev', Array.from({ length: 30 }, (_, n) => `@a/b/c${n}`).join(' '))
    expect(posted.text).toContain('@a/b/c29')
    // The list, then the thirty in one read.
    expect(asked.map((handles) => handles?.length ?? null)).toEqual([null, 30])
    asked.length = 0
    await julian.post('dev', Array.from({ length: 150 }, (_, n) => `@d/e/f${n}`).join(' '))
    expect(asked.map((handles) => handles?.length ?? null)).toEqual([null, 100, 50])
  })

  it('asks for a profile under another only when a handle is long enough to be one', async () => {
    const { team, asked } = counting()
    const { julian } = await written(team)
    asked.length = 0
    // No handle: nothing is listed. A handle the list has, or too short to be under a profile: the list alone.
    await julian.post('dev', 'no one here')
    expect(asked).toEqual([])
    await julian.post('dev', '@u_ada and @u_julian/claude and @u_julian/nobody')
    expect(asked).toEqual([undefined])
    asked.length = 0
    // One that could be: the list, and that handle by name, once however often it's written.
    await julian.post('dev', '@u_julian/claude/812 and again @u_julian/claude/812')
    expect(asked).toEqual([undefined, ['u_julian/claude/812']])
    asked.length = 0
    // And once for one request, however many of its texts name it: only what's new is asked for.
    await julian.tasks.createMany('dev', [{ text: 'for @u_julian/claude/812' }, { text: 'for @u_julian/claude/812 and @u_julian/claude/790' }])
    expect(asked).toEqual([undefined, ['u_julian/claude/812'], ['u_julian/claude/790']])
  })

  it("reads a narrowed caller's history once for a write, however many handles it has to look up", async () => {
    // Who a caller held to some channels can name is who wrote where it reads: each read of that is a pass over its messages.
    const store = memory()
    let scans = 0
    const tables = store.tables
    const counted = { ...store, tables: Object.assign(Object.create(tables), { messages: (...args: Parameters<typeof tables.messages>) => (scans++, tables.messages(...args)) }) }
    const team = testBoard({ store: counted })
    await written(team)
    const held = caller(team.fetch, await personToken('u_julian'), { 'x-board-can': 'dev=read,post' })
    const post = async (text: string) => {
      scans = 0
      const answer = await held('POST', '/messages', { channel: 'dev', text })
      expect(answer.status).toBe(201)
      return { scans, text: answer.body.message.text as string }
    }
    const one = await post('@u_ada can you look?')
    expect(one.text).toBe('@[vercel:user:u_ada] can you look?')
    const deeper = await post('@u_ada and @u_julian/claude/812 and @u_julian/claude/790')
    expect(deeper.text).toBe(`@[vercel:user:u_ada] and @[${JULIAN}+claude/812] and @[${JULIAN}+claude/790]`)
    // Two lists of actors where the first write made one, and no more passes over the messages for it.
    expect(deeper.scans).toBe(one.scans)

    // What's kept is one caller's, at one moment of the board: neither another caller's nor an older answer.
    const names = async (call: typeof held) => ((await call('GET', '/actors?limit=500')).body.actors as { handle: string }[]).map((actor) => actor.handle)
    const elsewhere = caller(team.fetch, await personToken('u_julian'), { 'x-board-can': 'ops=read,post' })
    expect(await names(held)).toContain('u_ada')
    expect(await names(elsewhere)).toEqual(['u_julian'])
    expect(await names(held)).not.toContain('u_bo')
    await (await as(team, 'u_bo')).post('dev', 'hello from bo')
    expect(await names(held)).toContain('u_bo')
    expect(await names(elsewhere)).toEqual(['u_julian'])
  })
})
