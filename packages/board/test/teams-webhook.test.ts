import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createTeamsAdapter } from '@chat-adapter/teams'
import type { Adapter } from 'chat'
import { afterEach, expect, it, vi } from 'vitest'
import { channels, teams } from '../src/sync/teams.ts'
import type { ReceivedEvent } from '../src/sync/provider.ts'
import { BOARD_URL, caller, personToken, testBoard } from './harness.ts'

const APP = '00000000-0000-0000-0000-00000000a99a'
const CHANNEL = 'abc123@thread.tacv2'
const ROOT = '1727000000001'
/** The Teams SDK reads its token's claims, so it has to look like one. */
const BOT_TOKEN = ['{"alg":"none"}', JSON.stringify({ aud: 'https://api.botframework.com', exp: 4102444800 }), ''].map((part) => Buffer.from(part).toString('base64url')).join('.')
const ada = { id: '29:ada', name: 'Ada Lovelace', aadObjectId: 'aad-ada' }
/** Who reacted, as Teams says it in a reaction: no name. */
const reacting = { id: ada.id, aadObjectId: ada.aadObjectId }

type Call = { method: string; path: string; body: Record<string, unknown> }

/** Bot Framework's connector API, served locally: answers what the adapter asks, and records each call. */
async function botFramework() {
  const calls: Call[] = []
  const members = { down: false }
  let next = 1727000000100
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const text = Buffer.concat(chunks).toString('utf8')
    const path = decodeURIComponent(request.url!.replace(/^\/+/, '/'))
    calls.push({ method: request.method!, path, body: text ? JSON.parse(text) as Record<string, unknown> : {} })
    response.setHeader('content-type', 'application/json')
    if (request.method === 'GET' && path.includes('/members/')) {
      if (members.down) {
        response.statusCode = 503
        return response.end('{}')
      }
      return response.end(JSON.stringify({ id: ada.id, name: ada.name, aadObjectId: ada.aadObjectId, userPrincipalName: 'ada@acme.com' }))
    }
    response.end(JSON.stringify(request.method === 'POST' && path.endsWith('/activities') ? { id: String(++next) } : {}))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  /** What the bot sent: each call's verb, conversation, and text. */
  const sent = () => calls.filter((call) => call.path.includes('/activities') && !call.path.includes('/reactions/')).map((call) => ({ method: call.method, path: call.path, text: call.body.text }))
  return { url, calls, sent, members }
}
const servers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

/** Teams' real adapter, verifying webhooks as Connect forwards them, against the local connector API. */
async function setup() {
  const api = await botFramework()
  const adapter = createTeamsAdapter({ appId: APP, token: async () => BOT_TOKEN, webhookVerifier: () => true, userName: 'board' }) as unknown as Adapter
  const provider = teams({ adapter, serviceUrl: api.url }, channels({ [`19:${CHANNEL}`]: 'dev' }))
  /** An activity as Teams sends a bot, in the channel; `post` is the post's root, absent for a chat. */
  const activity = (extra: Record<string, unknown>, post: string | null = ROOT) => ({
    channelId: 'msteams', serviceUrl: api.url, timestamp: '2026-11-30T10:00:00Z', from: ada,
    recipient: { id: `28:${APP}`, name: 'board' },
    conversation: { id: post ? `19:${CHANNEL};messageid=${post}` : `19:${CHANNEL}`, conversationType: 'channel', isGroup: true, tenantId: 'tenant-1' },
    channelData: { team: { id: '19:team@thread.tacv2', aadGroupId: 'group-1' }, channel: { id: `19:${CHANNEL}` }, tenant: { id: 'tenant-1' } },
    ...extra,
  })
  const request = (body: Record<string, unknown>) => new Request(`${BOARD_URL}/webhooks/teams`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const send = async (body: Record<string, unknown>) => {
    const received: ReceivedEvent[] = []
    const response = await provider.receive('teams', request(body), async (event) => void received.push(event))
    return { status: response.status, received }
  }
  /** A message as Teams sends it: HTML, with the bot's @mention in it. */
  const say = (id: string, html: string, post = ROOT) => activity({
    type: 'message', id, text: `<p><at>board</at> ${html}</p>`, textFormat: 'plain',
    entities: [{ type: 'mention', text: '<at>board</at>', mentioned: { id: `28:${APP}`, name: 'board' } }],
    ...(id === post ? {} : { replyToId: post }),
  }, post)
  return { api, provider, activity, request, send, say }
}

it('imports a post in a channel as a thread, its root and its replies, by the board IDs Teams has', async () => {
  const { send, say } = await setup()
  const root = await send(say(ROOT, 'Checkout is <strong>down</strong>'))
  expect(root.status).toBe(200)
  expect(root.received.map((r) => r.event)).toMatchObject([{
    kind: 'message', channel: `teams:${CHANNEL}`, thread: `teams:${CHANNEL}:${ROOT}`, subthread: null,
    message: ROOT, isRoot: true, text: expect.stringMatching(/^@?board Checkout is \*\*down\*\*$/),
    author: { id: 'teams:user:aad-ada', handle: 'Ada Lovelace', name: 'Ada Lovelace', avatar: null, isBot: false },
  }])
  const reply = await send(say('1727000000002', 'on it'))
  expect(reply.received.map((r) => r.event)).toMatchObject([{ kind: 'message', thread: `teams:${CHANNEL}:${ROOT}`, message: '1727000000002', isRoot: false }])
})

it('syncs edited and deleted messages, which the adapter does not emit', async () => {
  const { send, activity } = await setup()
  const edited = await send(activity({ type: 'messageUpdate', id: '1727000000002', text: 'on it, 10 min', channelData: { eventType: 'editMessage' } }))
  expect(edited.status).toBe(200)
  expect(edited.received.map((r) => r.event)).toMatchObject([{ kind: 'edited', thread: `teams:${CHANNEL}:${ROOT}`, message: '1727000000002', text: 'on it, 10 min' }])
  const deleted = await send(activity({ type: 'messageDelete', id: '1727000000002', channelData: { eventType: 'softDeleteMessage' } }))
  expect(deleted.received.map((r) => r.event)).toMatchObject([{ kind: 'deleted', channel: `teams:${CHANNEL}`, thread: `teams:${CHANNEL}:${ROOT}`, message: '1727000000002' }])
  // Restoring a deleted message isn't an edit the board can show.
  const restored = await send(activity({ type: 'messageUpdate', id: '1727000000002', text: 'on it', channelData: { eventType: 'undeleteMessage' } }))
  expect(restored.received).toEqual([])
})

it("ignores edits to the board's own messages, which it already has", async () => {
  const { send, activity } = await setup()
  const { received } = await send(activity({ type: 'messageUpdate', id: '1727000000003', text: 'hi', from: { id: `28:${APP}`, name: 'board' }, channelData: { eventType: 'editMessage' } }))
  expect(received).toEqual([])
})

it('knows a reaction by the activity that brought it, so a redelivery is the same one', async () => {
  const { send, activity } = await setup()
  const like = activity({ type: 'messageReaction', id: 'activity-1', from: reacting, replyToId: '1727000000002', reactionsAdded: [{ type: 'like' }] })
  const first = await send(like)
  const again = await send(like)
  const removed = await send({ ...like, id: 'activity-2', reactionsAdded: undefined, reactionsRemoved: [{ type: 'like' }] })
  expect(first.received.map((r) => r.event)).toMatchObject([{ kind: 'reaction', thread: `teams:${CHANNEL}:${ROOT}`, message: '1727000000002', added: true, author: { id: 'teams:user:aad-ada' } }])
  expect(again.received[0]!.dedupe).toBe(first.received[0]!.dedupe)
  expect(removed.received[0]!.event).toMatchObject({ kind: 'reaction', added: false })
  expect(removed.received[0]!.dedupe).not.toBe(first.received[0]!.dedupe)
})

it("names who reacted from the conversation's members, since a reaction doesn't, so the board never renames them", async () => {
  const { api, send, activity } = await setup()
  const like = activity({ type: 'messageReaction', id: 'activity-1', from: reacting, replyToId: '1727000000002', reactionsAdded: [{ type: 'like' }] })
  const { received } = await send(like)
  expect(received[0]!.event).toMatchObject({ author: { id: 'teams:user:aad-ada', handle: 'Ada Lovelace', name: 'Ada Lovelace' } })
})

it("keeps the name the board has for someone who reacts while Teams won't say who they are", async () => {
  const { api, send, say, activity } = await setup()
  api.members.down = true
  const like = activity({ type: 'messageReaction', id: 'activity-1', from: reacting, replyToId: ROOT, reactionsAdded: [{ type: 'like' }] })
  // Someone never seen here is their Bot Framework ID, never "unknown": there's no name to keep.
  expect((await send(like)).received[0]!.event).toMatchObject({ author: { id: 'teams:user:aad-ada', name: ada.id } })
  // Once they've written, their name is what they wrote as.
  await send(say(ROOT, 'Checkout is down'))
  expect((await send({ ...like, id: 'activity-2' })).received[0]!.event).toMatchObject({ author: { id: 'teams:user:aad-ada', handle: 'Ada Lovelace', name: 'Ada Lovelace' } })
})

it('keeps a reaction ID within what an inbox event ID may be, however long its parts', async () => {
  const { send, activity } = await setup()
  const user = { id: `29:${'1'.repeat(160)}`, aadObjectId: 'aad-ada' }
  const long = activity({ type: 'messageReaction', id: `f:${'a'.repeat(250)}`, from: user, replyToId: '1727000000002', reactionsAdded: [{ type: `2705_${'whiteheavycheckmark'.repeat(4)}` }] })
  const first = await send(long)
  const again = await send(long)
  expect(first.received[0]!.dedupe.length).toBeLessThanOrEqual(300)
  expect(again.received[0]!.dedupe).toBe(first.received[0]!.dedupe)
})

it('types events for sync functions as Teams events', async () => {
  const { provider, send, say } = await setup()
  const { received } = await send(say(ROOT, 'hi'))
  expect(provider.event({ id: '812', key: 'teams', event: received[0]!.event, raw: received[0]!.raw }))
    .toMatchObject({ type: 'message', platform: 'teams', channel: `teams:${CHANNEL}`, thread: `teams:${CHANNEL}:${ROOT}`, text: expect.stringMatching(/hi$/) })
})

it('names channels by ID, with or without 19:, or by link, and posts by ID or link', async () => {
  const { provider } = await setup()
  const link = `https://teams.microsoft.com/l/channel/19%3a${CHANNEL.replace('@', '%40')}/General?groupId=group-1&tenantId=tenant-1`
  for (const key of [`19:${CHANNEL}`, CHANNEL, link]) await expect(provider.resolveChannel(key)).resolves.toBe(CHANNEL)
  await expect(provider.resolveChannel('General')).rejects.toMatchObject({ code: 'channel_not_found' })

  const post = { target: `${CHANNEL}:${ROOT}`, channel: CHANNEL, kind: 'thread' }
  await expect(provider.resolveTarget(`19:${CHANNEL};messageid=${ROOT}`)).resolves.toEqual(post)
  await expect(provider.resolveTarget(`${CHANNEL}:${ROOT}`)).resolves.toEqual(post)
  const reply = `https://teams.microsoft.com/l/message/19:${CHANNEL}/1727000000002?tenantId=tenant-1&groupId=group-1&parentMessageId=${ROOT}&teamName=Eng&channelName=General`
  await expect(provider.resolveTarget(reply)).resolves.toEqual(post)
  await expect(provider.resolveTarget(link)).resolves.toEqual({ target: CHANNEL, channel: CHANNEL, kind: 'channel' })
  await expect(provider.resolveTarget('General')).rejects.toThrow('invalid Teams target')
  // A link cut short, or a `%` that isn't an escape, isn't one board can read.
  await expect(provider.resolveTarget('https://teams.microsoft.com/l/channel/19%3aabc%4/General')).rejects.toThrow('invalid Teams target')
  expect(provider.locate('https://teams.microsoft.com/l/message/19:abc@thread.tacv2/100%')).toBeNull()

  expect(provider.locate(reply)).toEqual({ thread: `${CHANNEL}:${ROOT}`, message: '1727000000002' })
  expect(provider.locate(`https://teams.microsoft.com/l/message/19:${CHANNEL}/${ROOT}?parentMessageId=${ROOT}`)).toEqual({ thread: `${CHANNEL}:${ROOT}`, message: ROOT })
  expect(provider.locate('https://teams.microsoft.com/l/message/19:chat-1@thread.v2/1727000000009?context=%7B%7D')).toEqual({ thread: 'chat-1@thread.v2', message: '1727000000009' })
  expect(provider.locate('https://example.com/l/message/19:abc@thread.tacv2/1')).toBeNull()
  expect(provider.inboxChannel('teams', `teams:${CHANNEL}:${ROOT}`)).toBe(`teams:${CHANNEL}`)
})

it("starts a post for a root in a channel, replies in it, and edits, deletes, and reacts on Teams' own IDs", async () => {
  const { provider, api } = await setup()
  const started = await provider.post(CHANNEL, 'channel', { markdown: '**ada**: Checkout is down' })
  expect(started).toEqual({ thread: `${CHANNEL}:1727000000101`, message: '1727000000101' })
  const replied = await provider.post(started.thread, 'thread', { markdown: '**ada**: since 10:00' })
  expect(replied).toEqual({ thread: started.thread, message: '1727000000102' })
  await provider.edit(started.thread, replied.message, { markdown: '**ada**: since 09:55' })
  await provider.react(started.thread, replied.message, 'thumbs_up', true)
  await provider.delete(started.thread, replied.message)
  // Teams shows a bot typing only in chats.
  await provider.startTyping(started.thread, null)

  const conversation = `/v3/conversations/19:${CHANNEL}`
  const post = `${conversation};messageid=1727000000101`
  expect(api.sent()).toEqual([
    { method: 'POST', path: `${conversation}/activities`, text: '**ada**: Checkout is down' },
    { method: 'POST', path: `${post}/activities`, text: '**ada**: since 10:00' },
    { method: 'PUT', path: `${post}/activities/1727000000102`, text: '**ada**: since 09:55' },
    { method: 'DELETE', path: `${post}/activities/1727000000102`, text: undefined },
  ])
  expect(api.calls.filter((call) => call.path.includes('/reactions/'))).toMatchObject([{ method: 'PUT', path: `${post}/activities/1727000000102/reactions/like` }])
})

it('mirrors a channel both ways on a board', async () => {
  const { api, provider, request, say } = await setup()
  const board = testBoard({ sync: { teams: provider } })
  const julian = caller(board.fetch, await personToken())
  const read = async () => (await julian('GET', '/messages?channel=dev')).body.messages as { id: string; text: string; re: string | null }[]

  expect((await board.fetch(request(say(ROOT, 'Checkout is down')))).status).toBe(200)
  await vi.waitFor(async () => expect((await read()).map((m) => m.text)).toEqual(['@board Checkout is down']))
  const [root] = await read()
  expect((await julian('POST', '/messages', { re: root!.id, text: 'looking' })).status).toBe(201)
  await vi.waitFor(() => expect(api.sent()).toMatchObject([{ method: 'POST', path: `/v3/conversations/19:${CHANNEL};messageid=${ROOT}/activities` }]))
  expect(api.sent()[0]!.text).toContain('looking')
})

it('starts a Teams post for a new root in a mirrored channel, and keeps its replies in that post', async () => {
  const { api, provider } = await setup()
  const board = testBoard({ sync: { teams: provider } })
  const julian = caller(board.fetch, await personToken())
  const { body } = await julian('POST', '/messages', { channel: 'dev', text: 'Deploy freeze at 17:00' })
  await vi.waitFor(() => expect(api.sent()).toHaveLength(1))
  expect(api.sent()[0]).toMatchObject({ method: 'POST', path: `/v3/conversations/19:${CHANNEL}/activities`, text: expect.stringContaining('Deploy freeze at 17:00') })

  await julian('POST', '/messages', { re: body.message.id, text: 'moved to 18:00' })
  await vi.waitFor(() => expect(api.sent()).toHaveLength(2))
  expect(api.sent()[1]).toMatchObject({ method: 'POST', path: `/v3/conversations/19:${CHANNEL};messageid=1727000000101/activities`, text: expect.stringContaining('moved to 18:00') })
})

it('syncs an edit and a delete on Teams to the board', async () => {
  const { provider, request, say, activity } = await setup()
  const board = testBoard({ sync: { teams: provider } })
  const julian = caller(board.fetch, await personToken())
  const replies = async () => {
    const [root] = (await julian('GET', '/messages?channel=dev')).body.messages as { id: string }[]
    const thread = (await julian('GET', `/messages/${root!.id}`)).body as { message: { text: string }; replies: { text: string }[] }
    return [thread.message, ...thread.replies]
  }
  await board.fetch(request(say(ROOT, 'Checkout is down')))
  await board.fetch(request(say('1727000000002', 'on it')))
  await vi.waitFor(async () => expect((await replies()).map((m) => m.text)).toEqual([expect.stringMatching(/Checkout is down$/), expect.stringMatching(/on it$/)]))

  await board.fetch(request(activity({ type: 'messageUpdate', id: '1727000000002', text: '<p>on it, 10 min</p>', textFormat: 'plain', channelData: { eventType: 'editMessage' } })))
  await vi.waitFor(async () => expect((await replies())[1]!.text).toBe('on it, 10 min'))
  await board.fetch(request(activity({ type: 'messageDelete', id: '1727000000002', channelData: { eventType: 'softDeleteMessage' } })))
  // A deleted reply stays in its place, without its text.
  await vi.waitFor(async () => expect((await replies()).map((m) => m.text)).toEqual([expect.stringMatching(/Checkout is down$/), '']))
})

it("takes a chat as one conversation: a thread to join, never a channel to mirror", async () => {
  const { api, provider } = await setup()
  const chat = 'chat-1@thread.v2'
  await expect(provider.resolveChannel(`19:${chat}`)).rejects.toMatchObject({ code: 'channel_not_found', message: expect.stringContaining('vb sync') })
  await expect(provider.resolveTarget(`19:${chat}`)).resolves.toEqual({ target: chat, channel: chat, kind: 'thread' })
  await expect(provider.resolveTarget(`https://teams.microsoft.com/l/message/19:${chat}/1727000000009`)).resolves.toEqual({ target: chat, channel: chat, kind: 'thread' })

  // Joined by hand, a thread's history stays on the board, and what's said next goes to the chat.
  const board = testBoard({ sync: { teams: provider } })
  const julian = caller(board.fetch, await personToken())
  const { body } = await julian('POST', '/messages', { channel: 'notes', text: 'draft, not for the chat' })
  expect((await julian('POST', `/messages/${body.message.id}/sync`, { target: `teams:19:${chat}` })).status).toBeLessThan(300)
  await julian('POST', '/messages', { re: body.message.id, text: 'for the chat' })
  await vi.waitFor(() => expect(api.sent()).toHaveLength(1))
  expect(api.sent()[0]).toMatchObject({ method: 'POST', path: `/v3/conversations/19:${chat}/activities`, text: expect.stringContaining('for the chat') })
})

it("puts a reaction on its post when the activity's conversation doesn't name the post", async () => {
  const { send, activity } = await setup()
  // As an emulator may send it: the channel's bare ID, and the root it's on as `replyToId`.
  const like = activity({ type: 'messageReaction', id: 'activity-9', from: reacting, replyToId: ROOT, reactionsAdded: [{ type: 'like' }] }, null)
  const { received } = await send(like)
  expect(received[0]!.event).toMatchObject({ kind: 'reaction', channel: `teams:${CHANNEL}`, thread: `teams:${CHANNEL}:${ROOT}`, message: ROOT })
})

it('knows each edit by when it was made: one back to earlier text is new, and a redelivery is the same', async () => {
  const { send, activity } = await setup()
  const edit = (text: string, timestamp: string) => activity({ type: 'messageUpdate', id: '1727000000002', text, timestamp, channelData: { eventType: 'editMessage' } })
  const ids = []
  for (const [text, at] of [['v1', '10:01'], ['v2', '10:02'], ['v1', '10:03'], ['v2', '10:04'], ['v2', '10:04']] as const) {
    ids.push((await send(edit(text, `2026-11-30T${at}:00Z`))).received[0]!.dedupe)
  }
  expect(new Set(ids.slice(0, 4)).size).toBe(4)
  expect(ids[4]).toBe(ids[3])
  // A long message's edit still fits an inbox event ID.
  const long = (await send(edit('x'.repeat(4000), '2026-11-30T10:05:00Z'))).received[0]!
  expect(long.dedupe.length).toBeLessThanOrEqual(300)
  expect(long.event).toMatchObject({ kind: 'edited', text: 'x'.repeat(4000) })
})

it("starts a post for a channel message whose conversation doesn't name one, and keeps its replies in it", async () => {
  const { send, activity } = await setup()
  // As an emulator may send them: the channel's bare ID, a reply naming its root only as `replyToId`.
  const root = await send(activity({ type: 'message', id: '1727000000050', text: 'Flaky test' }, null))
  const reply = await send(activity({ type: 'message', id: '1727000000051', text: 'one run in ten', replyToId: '1727000000050' }, null))
  expect(root.received[0]!.event).toMatchObject({ kind: 'message', thread: `teams:${CHANNEL}:1727000000050`, isRoot: true })
  expect(reply.received[0]!.event).toMatchObject({ kind: 'message', thread: `teams:${CHANNEL}:1727000000050`, isRoot: false })
})
