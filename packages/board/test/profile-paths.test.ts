import { describe, expect, it } from 'vitest'
import { createBoardClient, BoardError, type BoardClient } from '../src/client/client.ts'
import { BOARD_URL, caller, deploymentToken, personToken, testBoard } from './harness.ts'

type Team = Pick<ReturnType<typeof testBoard>, 'fetch'>
type Profile = string | { name: string; avatar: string } | null

/** A person's handle on the board, over its HTTP handler, as themselves or as a profile. */
async function as(board: Team, user: string, profile: Profile = null): Promise<BoardClient> {
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => board.fetch(new Request(input, init))) as typeof globalThis.fetch
  return createBoardClient({ url: BOARD_URL, token: await personToken(user), fetch, profile })
}

const JULIAN = 'vercel:user:u_julian'
const CLAUDE = `${JULIAN}+claude`
const AVATAR = 'https://example.com/claude.png'

/** Julian, his agent, two of its sessions, and Ada, on one board. */
async function people(board: Team = testBoard()) {
  const julian = await as(board, 'u_julian')
  return { board, julian, ada: await as(board, 'u_ada'), claude: await as(board, 'u_julian', 'claude'), s812: await as(board, 'u_julian', 'claude/812'), s790: await as(board, 'u_julian', 'claude/790') }
}

/** What a refused call was refused with. */
const refusal = async (attempt: Promise<unknown>) => {
  try {
    await attempt
  } catch (error) {
    if (error instanceof BoardError) return [error.status, error.code]
    throw error
  }
  return 'succeeded'
}

const threadsOf = async (reader: BoardClient, query: Parameters<BoardClient['threads']>[0]) => (await reader.threads(query)).threads.map((thread) => thread.message.id)

describe("a profile's name as a path", () => {
  it('is an actor of its own, with the path in its ID and handle, shown by its first part', async () => {
    const { julian, s812 } = await people()
    const posted = await s812.post('dev', 'the fix is up')
    const { message } = await julian.thread(posted.id)
    expect(message.by).toEqual({ actor: `${CLAUDE}/812`, principal: JULIAN, profile: 'claude/812' })
    expect(message.author).toMatchObject({ kind: 'agent', handle: 'u_julian/claude/812', name: 'claude', via: { name: 'u_julian' } })
    expect(await s812.me()).toMatchObject({ actor: `${CLAUDE}/812`, principal: JULIAN, profile: 'claude/812', handle: 'u_julian/claude/812', name: 'claude' })
  })

  it('matches in any case, and shows by the spelling of its first part', async () => {
    const { board, julian } = await people()
    const spelled = await as(board, 'u_julian', 'Claude/W-7K')
    const posted = await spelled.post('dev', 'hello')
    const { message } = await julian.thread(posted.id)
    expect(message.by.actor).toBe(`${CLAUDE}/w-7k`)
    expect(message.author).toMatchObject({ handle: 'u_julian/claude/w-7k', name: 'Claude' })
    // The same actor, however it's spelled next: it edits what it wrote.
    await (await as(board, 'u_julian', 'claude/w-7k')).edit(posted.id, 'hello, edited')
    expect((await julian.thread(posted.id)).message.text).toBe('hello, edited')
  })

  it('takes any depth and 128 characters in all, and refuses what is no path', async () => {
    const board = testBoard()
    const token = await personToken()
    const post = (profile: string) => caller(board.fetch, token, { 'x-board-profile': profile })('POST', '/messages', { channel: 'dev', text: 'hello' })
    const longest = `claude/${'a'.repeat(121)}`
    expect(longest).toHaveLength(128)
    for (const name of ['claude/812', 'ink/w-7k3p2q/msg_0e6d3fc9-1565-4293-8ba9-f3bea4d3f4d4_1', 'a/1/2/3/4', longest]) {
      const answer = await post(name)
      expect([name, answer.status, answer.body.message?.by.profile]).toEqual([name, 201, name])
    }
    for (const name of ['claude/', 'claude//812', '812/claude', 'claude/_x', 'claude/8.12', 'cl_aude/812', `${longest}a`]) {
      const answer = await post(name)
      expect([name, answer.status, answer.body.error?.code]).toEqual([name, 400, 'invalid_profile'])
    }
  })

  it("refuses a name that leaves no room in its actor's ID, on every request and not only its first write", async () => {
    const board = testBoard()
    // A principal whose own ID is long, as another issuer's subject can be.
    const token = await personToken(`u_${'a'.repeat(123)}`)
    const as = (profile: string) => caller(board.fetch, token, { 'x-board-profile': profile })
    const long = `claude/${'b'.repeat(121)}`
    for (const [method, path, body] of [['GET', '/me', undefined], ['POST', '/messages', { channel: 'dev', text: 'hello' }]] as const) {
      const answer = await as(long)(method, path, body)
      expect([path, answer.status, answer.body.error?.code]).toEqual([path, 400, 'invalid_profile'])
    }
    // One that fits writes.
    expect((await as('claude/812')('POST', '/messages', { channel: 'dev', text: 'hello' })).status).toBe(201)
  })

  it('is met with the profiles above it, so its agent has a handle to be mentioned by before it writes as itself', async () => {
    const { julian, ada, claude, s812 } = await people()
    await s812.post('dev', 'the fix is up')
    const actors = await julian.actors()
    expect(actors.filter((actor) => actor.id.startsWith(CLAUDE)).map(({ id, handle, name, kind, avatar }) => ({ id, handle, name, kind, avatar }))).toEqual([
      { id: CLAUDE, handle: 'u_julian/claude', name: 'claude', kind: 'agent', avatar: null },
      { id: `${CLAUDE}/812`, handle: 'u_julian/claude/812', name: 'claude', kind: 'agent', avatar: null },
    ])
    // The agent is someone now: its handle settles, and what's written to it reaches its inbox.
    const asked = await ada.post('dev', '@u_julian/claude can you look?')
    expect((await julian.thread(asked.id)).message.text).toBe(`@[${CLAUDE}] can you look?`)
    expect((await claude.inbox.items()).items.map((item) => [item.reader, item.thread])).toEqual([[CLAUDE, asked.id]])
    expect((await s812.inbox.items()).items).toEqual([])
  })

  it('keeps the record of a profile above it that the board already knows', async () => {
    const { board, julian } = await people()
    await (await as(board, 'u_julian', { name: 'Claude', avatar: AVATAR })).post('dev', 'hello')
    await (await as(board, 'u_julian', 'claude/812')).post('dev', 'the fix is up')
    expect((await julian.actors()).find((actor) => actor.id === CLAUDE)).toMatchObject({ name: 'Claude', avatar: AVATAR })
  })

  it('shows the avatar it sends, or the nearest one above it', async () => {
    const { board, julian } = await people()
    const own = 'https://example.com/session.png'
    await (await as(board, 'u_julian', { name: 'claude', avatar: AVATAR })).post('dev', 'hello')
    const session = await as(board, 'u_julian', 'claude/812')
    const bare = await session.post('dev', 'no avatar of my own')
    // And says so of itself.
    expect((await session.me()).avatar).toBe(AVATAR)
    const mine = await (await as(board, 'u_julian', { name: 'claude/790', avatar: own })).post('dev', 'one of my own')
    const deeper = await (await as(board, 'u_julian', 'claude/790/sub')).post('dev', 'under the one that has its own')
    const avatarOf = async (id: string) => (await julian.thread(id)).message.author?.avatar
    expect(await avatarOf(bare.id)).toBe(AVATAR)
    expect(await avatarOf(mine.id)).toBe(own)
    expect(await avatarOf(deeper.id)).toBe(own)
    // And none where nothing above has one.
    const alone = await (await as(board, 'u_julian', 'codex/1')).post('dev', 'nothing above me has one')
    expect(await avatarOf(alone.id)).toBeNull()
  })
})

describe('who changes what a profile under another wrote', () => {
  it('lets a profile change what the ones under it wrote, and never the other way, or across', async () => {
    const { julian, claude, s812, s790 } = await people()
    const agents = await claude.post('dev', "the agent's")
    const sessions = await s812.post('dev', "a session's")
    for (const [who, message] of [[s812, agents], [s790, sessions]] as const) {
      expect(await refusal(who.edit(message.id, 'not yours'))).toEqual([403, 'forbidden'])
      expect(await refusal(who.delete(message.id))).toEqual([403, 'forbidden'])
    }
    await claude.edit(sessions.id, "a session's, edited by the agent")
    expect((await julian.thread(sessions.id)).message).toMatchObject({ text: "a session's, edited by the agent", by: { actor: `${CLAUDE}/812` } })
    await s812.edit(sessions.id, "a session's, edited by itself")
    await claude.delete(sessions.id)
    expect((await julian.thread(sessions.id)).message.deleted).toBe(true)
    // The principal, as itself, still changes what any of them wrote.
    const again = await s790.post('dev', "another session's")
    await julian.edit(again.id, "another session's, edited by Julian")
    expect((await julian.thread(again.id)).message.text).toBe("another session's, edited by Julian")
  })

  it('holds a platform user out from under a profile its sync key starts like', async () => {
    const team = testBoard()
    const token = await deploymentToken('support', 'prj_support', 'production')
    const support = (profile?: string) => caller(team.fetch, token, profile ? { 'x-board-profile': profile } : {})
    const SUPPORT = 'vercel:project:prj_support:production'
    // A sync key may hold a `/`: its users are profiles of the project, named under the key, and no path.
    expect((await support()('POST', '/watchers', { watch: {}, sync: [{ key: 'agent/slack', platform: 'slack' }] })).status).toBe(200)
    const author = { id: 'agent/slack:user:U_ADA', handle: 'ada', name: 'Ada', avatar: null, isBot: false }
    const imported = await support()('POST', '/sync/imports', { op: 'post', author, from: 'agent/slack', channel: 'dev', text: 'from Slack' })
    expect(imported.status).toBe(200)
    const theirs = imported.body.message as string
    expect((await support()('GET', `/messages/${theirs}`)).body.message.by.actor).toBe(`${SUPPORT}+agent/slack:user:U_ADA`)
    const agent = support('agent')
    const own = (await agent('POST', '/messages', { channel: 'dev', text: "the agent's" })).body.message as { id: string }
    expect((await agent('POST', `/messages/${theirs}/edit`, { text: 'not yours' })).status).toBe(403)
    expect((await agent('POST', `/messages/${theirs}/delete`, {})).status).toBe(403)
    expect((await support()('GET', `/messages/${theirs}`)).body.message).toMatchObject({ text: 'from Slack', deleted: false })
    // Nor does the agent's name cover what they wrote.
    const by = async (who: string) => (await support()('GET', `/threads?channel=dev&by=${encodeURIComponent(who)}`)).body.threads.map((thread: { message: { id: string } }) => thread.message.id)
    expect(await by(`${SUPPORT}+agent`)).toEqual([own.id])
    expect(await by('support/agent')).toEqual([own.id])
  })

  it("is by whole parts: a profile whose name another's starts with is not above it", async () => {
    const { board, s812 } = await people()
    const sessions = await s812.post('dev', "a session's")
    for (const name of ['claud', 'claude/81', 'claude/812x']) expect([name, await refusal((await as(board, 'u_julian', name)).edit(sessions.id, 'not yours'))]).toEqual([name, [403, 'forbidden']])
  })
})

describe('what a name covers', () => {
  it('finds by an agent what every profile under it wrote, and by one of them only its own', async () => {
    const { julian, ada, claude, s812, s790 } = await people()
    const agents = await claude.post('dev', "the agent's")
    const first = await s812.post('dev', "one session's")
    const second = await s790.post('dev', "another's")
    const julians = await julian.post('dev', "Julian's own")
    await ada.post('dev', "Ada's")
    expect(await threadsOf(julian, { channel: 'dev', by: 'u_julian/claude' })).toEqual([agents.id, first.id, second.id])
    expect(await threadsOf(julian, { channel: 'dev', by: CLAUDE })).toEqual([agents.id, first.id, second.id])
    expect(await threadsOf(julian, { channel: 'dev', by: 'u_julian/claude/812' })).toEqual([first.id])
    expect(await threadsOf(julian, { channel: 'dev', by: `${CLAUDE}/812` })).toEqual([first.id])
    // A person is still everyone they are.
    expect(await threadsOf(julian, { channel: 'dev', by: 'u_julian' })).toEqual([agents.id, first.id, second.id, julians.id])
  })

  it('names a profile under another in a mention, which reaches it and not the agent, and finds it by either name', async () => {
    const { julian, ada, claude, s812, s790 } = await people()
    await s812.post('general', 'here')
    await s790.post('general', 'here too')
    const one = await ada.post('dev', '@u_julian/claude/812 your branch moved under mine')
    expect((await julian.thread(one.id)).message.text).toBe(`@[${CLAUDE}/812] your branch moved under mine`)
    expect((await s812.inbox.items()).items.map((item) => item.thread)).toEqual([one.id])
    expect((await s790.inbox.items()).items).toEqual([])
    expect((await claude.inbox.items()).items).toEqual([])
    // Nor in his own: each inbox is its actor's, and the item says whose.
    expect((await julian.inbox.items()).items).toEqual([])
    expect((await s812.inbox.items()).items.map((item) => item.reader)).toEqual([`${CLAUDE}/812`])
    const agent = await ada.post('dev', '@u_julian/claude and the agent')
    expect(await threadsOf(julian, { channel: 'dev', mentions: 'u_julian/claude/812' })).toEqual([one.id])
    expect(await threadsOf(julian, { channel: 'dev', mentions: `${CLAUDE}/812` })).toEqual([one.id])
    expect(await threadsOf(julian, { channel: 'dev', mentions: 'u_julian/claude' })).toEqual([one.id, agent.id])
    expect(await threadsOf(julian, { channel: 'dev', mentions: CLAUDE })).toEqual([one.id, agent.id])
  })

  it('leaves a path no one has as text', async () => {
    const { julian, ada, s812 } = await people()
    await s812.post('general', 'here')
    const posted = await ada.post('dev', 'see @u_julian/claude/999 and @vercel/board/sync-slack')
    expect((await julian.thread(posted.id)).message.text).toBe('see @u_julian/claude/999 and @vercel/board/sync-slack')
  })
})

describe('a task for a profile under another', () => {
  it('is claimed as that profile or one above it, and held as whoever claimed it', async () => {
    const { julian, claude, s812, s790 } = await people()
    const made = await julian.tasks.create('dev', { text: 'fix the build', for: `${CLAUDE}/812` })
    expect(made.task.task).toMatchObject({ for: `${CLAUDE}/812` })
    for (const other of [julian, s790]) expect(await refusal(other.tasks.claim(made.task.id))).toEqual([409, 'task_assigned'])
    const held = await s812.tasks.claim(made.task.id)
    expect(held.task.task?.claim).toMatchObject({ actor: `${CLAUDE}/812` })
    await held.release()
    // The agent takes what's for one of its own.
    expect((await claude.tasks.claim(made.task.id)).task.task?.claim).toMatchObject({ actor: CLAUDE })
  })

  it("takes its own first when it claims what's ready, and never what's for a profile under it", async () => {
    const { julian, claude, s812 } = await people()
    const forSession = await julian.tasks.create('dev', { text: 'fix the build', for: `${CLAUDE}/812` })
    const pooled = await julian.tasks.create('dev', { text: 'for anyone' })
    // The agent takes the pool's, though the session's is older: that one is the session's to take.
    expect((await claude.tasks.claim({ channel: 'dev', from: [JULIAN] }))?.task.id).toBe(pooled.task.id)
    expect(await claude.tasks.claim({ channel: 'dev', from: [JULIAN] })).toBeNull()
    expect((await s812.tasks.claim({ channel: 'dev', from: [JULIAN] }))?.task.id).toBe(forSession.task.id)
  })

  it('lists by an agent the tasks for the profiles under it', async () => {
    const { julian } = await people()
    const forSession = await julian.tasks.create('dev', { text: 'fix the build', for: `${CLAUDE}/812` })
    const forAgent = await julian.tasks.create('dev', { text: 'review the fix', for: CLAUDE })
    await julian.tasks.create('dev', 'for anyone')
    const ids = async (who: string) => (await julian.tasks.list({ channel: 'dev', for: who })).tasks.map((task) => task.message.id)
    expect(await ids(CLAUDE)).toEqual([forSession.task.id, forAgent.task.id])
    expect(await ids(`${CLAUDE}/812`)).toEqual([forSession.task.id])
  })

  it('is refused for a name that is no path under its owner', async () => {
    const { julian } = await people()
    for (const actor of [`${CLAUDE}/`, `${CLAUDE}/Upper`, `vercel:user:u_ada+claude/812`]) expect([actor, await refusal(julian.tasks.create('dev', { text: 'fix the build', for: actor }))]).toEqual([actor, [400, 'invalid_request']])
  })
})
