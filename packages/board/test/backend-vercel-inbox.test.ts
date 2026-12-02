import { describe, expect, it, vi } from 'vitest'
import { board } from '../src/server/index.ts'
import { vercel } from '../src/backend-vercel/index.default.ts'
import { as, fakeMessageboard } from './messageboard.ts'

const API = 'http://localhost'

/** A handle on the fake's board through vercel(), as `principal`. */
const handleOn = (api: ReturnType<typeof fakeMessageboard>, principal = 'user:u_jb') =>
  board({ backend: vercel({ team: 'team_test', api: API, fetch: as(api, principal), files: api.files }) })

/** The requests the API got since `from`, without the board they name. */
const asked = (api: ReturnType<typeof fakeMessageboard>, from: number) => api.requests.slice(from).map((request) => request.replace(/\/boards\/[^/]+/, ''))

describe("vercel()'s inbox", () => {
  it('asks the API by its routes: the message in the path, a follow by what it follows', async () => {
    const api = fakeMessageboard()
    const jb = handleOn(api)
    const ada = handleOn(api, 'user:u_ada')
    const root = await ada.post('dev', 'new empty states')
    const reply = await ada.reply(root.id, 'mock attached')
    const from = api.requests.length

    await jb.inbox.add(root.id)
    await jb.inbox.add(reply.id)
    await jb.inbox.mark(reply.id)
    await jb.inbox.mark(root.id, { unread: true })
    await jb.inbox.snooze(root.id, new Date(Date.now() + 60_000).toISOString())
    await jb.inbox.remove(root.id)
    await jb.inbox.follow({ channel: 'www/' })
    await jb.inbox.follow({ thread: reply.id })
    await jb.inbox.unfollow({ thread: root.id })
    await jb.inbox.unfollow({ channel: 'www/' })

    const writes = asked(api, from).filter((request) => request.startsWith('POST '))
    expect(writes).toEqual([
      `POST /me/inbox/items/${root.id}`,
      `POST /me/inbox/items/${reply.id}`,
      `POST /me/inbox/items/${reply.id}/read`,
      `POST /me/inbox/items/${root.id}/read`,
      `POST /me/inbox/items/${root.id}/snooze`,
      `POST /me/inbox/items/${root.id}/remove`,
      'POST /me/inbox/follows/channels',
      `POST /me/inbox/follows/threads/${reply.id}`,
      `POST /me/inbox/follows/threads/${root.id}/remove`,
      'POST /me/inbox/follows/channels/remove',
    ])
  })

  it('answers a thread by its root, a message by itself, and times as ISO strings', async () => {
    const api = fakeMessageboard()
    const jb = handleOn(api)
    const ada = handleOn(api, 'user:u_ada')
    const root = await ada.post('dev', 'new empty states')
    const reply = await ada.reply(root.id, 'mock attached')
    await ada.reply(root.id, 'and the dark one')

    const thread = await jb.inbox.add(root.id)
    expect(thread).toMatchObject({ thread: root.id, message: null, reader: 'vercel:user:u_jb', reasons: ['added'], unread: 1, snoozed: null })
    expect([thread.first.text, thread.last.text, thread.first.channel]).toEqual(['new empty states', 'and the dark one', 'dev'])
    expect(new Date(thread.at).toISOString()).toBe(thread.at)

    // A message by itself is its own item's last, whatever came after it.
    const alone = await jb.inbox.add(reply.id)
    expect(alone).toMatchObject({ thread: root.id, message: reply.id, unread: 1 })
    expect([alone.first.text, alone.last.text]).toEqual(['new empty states', 'mock attached'])

    const until = new Date(Date.now() + 3_600_000).toISOString()
    expect((await jb.inbox.snooze(root.id, until)).snoozed).toBe(until)
    expect((await jb.inbox.snooze(root.id, null)).snoozed).toBeNull()
  })

  it('refuses an ID that names no message without asking the API', async () => {
    const api = fakeMessageboard()
    const jb = handleOn(api)
    await jb.post('dev', 'so the board is there')
    const from = api.requests.length
    for (const act of [() => jb.inbox.add('812'), () => jb.inbox.mark('nonsense'), () => jb.inbox.remove('msg_1'), () => jb.inbox.follow({ thread: 'thr_x' })]) {
      await expect(act()).rejects.toMatchObject({ status: 404, code: 'message_not_found' })
    }
    expect(asked(api, from).filter((request) => request.includes('/me/inbox'))).toEqual([])
  })

  it("pages what its reader follows by the API's cursor, channels first", async () => {
    const api = fakeMessageboard()
    const jb = handleOn(api)
    const ada = handleOn(api, 'user:u_ada')
    const root = await ada.post('dev', 'one')
    await jb.inbox.follow({ channel: 'www/' })
    await jb.inbox.follow({ channel: 'incidents' })
    await jb.inbox.follow({ thread: root.id })

    const first = await jb.inbox.follows({ limit: 2 })
    expect(first.follows.map((follow) => follow.channel ?? follow.thread)).toEqual(['incidents', 'www/'])
    expect(first.older).not.toBeNull()
    const rest = await jb.inbox.follows({ limit: 2, before: first.older! })
    expect(rest).toMatchObject({ follows: [{ thread: root.id, by: 'asked' }], older: null })
  })

  it('holds a read of what changed for as long as it waits, asking the API again as each part of the wait runs out', async () => {
    const api = fakeMessageboard()
    const jb = handleOn(api)
    const ada = handleOn(api, 'user:u_ada')
    const root = await ada.post('dev', 'wait for it')
    const { cursor } = await jb.inbox.items()
    vi.useFakeTimers()
    let read: Awaited<ReturnType<typeof jb.inbox.poll>>
    try {
      // Longer than the API holds one read, which refuses a longer one: the change comes after its first read ran out.
      const waiting = jb.inbox.poll({ after: cursor, wait: 40 })
      await vi.advanceTimersByTimeAsync(26_000)
      const added = jb.inbox.add(root.id)
      await vi.advanceTimersByTimeAsync(100)
      await added
      read = await waiting
      expect(read.events).toMatchObject([{ type: 'inbox.item', item: { thread: root.id } }])
      // And one that nothing changes in answers nothing when its whole wait is over, not when a part of it is.
      let done = false
      const idle = jb.inbox.poll({ after: read.cursor, wait: 40 }).finally(() => (done = true))
      await vi.advanceTimersByTimeAsync(39_000)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(2_000)
      expect(await idle).toEqual({ events: [], cursor: read.cursor })
    } finally {
      vi.useRealTimers()
    }
    // And then what its reader removed, told by its thread.
    await jb.inbox.remove(root.id)
    expect((await jb.inbox.poll({ after: read.cursor })).events).toEqual([{ type: 'inbox.removed', cursor: expect.any(String), version: expect.any(Number), thread: root.id, message: null, reader: 'vercel:user:u_jb' }])
  })

  it('tells a wait when a snooze runs out: the item is back on top, unread again, as woke', async () => {
    const api = fakeMessageboard()
    const jb = handleOn(api)
    const ada = handleOn(api, 'user:u_ada')
    const later = await ada.post('dev', 'look at this later')
    const other = await ada.post('dev', 'and this now')
    await jb.inbox.add(later.id)
    await jb.inbox.add(other.id)
    vi.useFakeTimers()
    try {
      await jb.inbox.snooze(later.id, new Date(Date.now() + 60_000).toISOString())
      const before = await jb.inbox.items()
      expect([before.items.map((item) => item.thread), before.unread]).toEqual([[other.id], 1])
      // Nothing is told while it's snoozed, and at its time whoever waits is told.
      const waiting = jb.inbox.poll({ after: before.cursor, wait: 90 })
      await vi.advanceTimersByTimeAsync(59_000)
      let told = false
      void waiting.then(() => (told = true))
      await vi.advanceTimersByTimeAsync(500)
      expect(told).toBe(false)
      await vi.advanceTimersByTimeAsync(1_000)
      expect((await waiting).events).toMatchObject([{ type: 'inbox.item', change: 'woke', item: { thread: later.id, snoozed: null, unread: 1 } }])
      const after = await jb.inbox.items()
      expect([after.items.map((item) => item.thread), after.unread]).toEqual([[later.id, other.id], 2])
      // Its time is when it came back, so a page that orders its rows by `at` has it on top too.
      expect(Date.parse(after.items[0]!.at)).toBeGreaterThan(Date.parse(after.items[1]!.at))
    } finally {
      vi.useRealTimers()
    }
  })

  it("reads each actor's inbox on its own: an agent's as that agent, with a cursor of its own", async () => {
    const api = fakeMessageboard()
    const jb = handleOn(api)
    const claude = jb.as('claude')
    const ada = handleOn(api, 'user:u_ada')
    const root = await ada.post('dev', 'one for each')
    const [mine, its] = [await jb.inbox.items(), await claude.inbox.items()]
    await jb.inbox.add(root.id)
    await claude.inbox.add(root.id)

    const readers = async (handle: typeof jb, after: string) => (await handle.inbox.poll({ after })).events.map((event) => (event.type === 'inbox.item' ? event.item.reader : null))
    expect(await readers(jb, mine.cursor)).toEqual(['vercel:user:u_jb'])
    expect(await readers(claude, its.cursor)).toEqual(['vercel:user:u_jb+claude'])
  })
})
