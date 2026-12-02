// Teams sync against vercel-labs/emulate's Microsoft emulator: its Bot Framework connector takes
// what board sends, and its simulators send what Teams would, signed with its own keys. Skipped
// unless TEAMS_EMULATE_URL names a running emulator seeded with the bot, team, and channel below.
//
//   emulate start --service microsoft --port 4005 --seed seed.yaml
//   TEAMS_EMULATE_URL=http://localhost:4005 pnpm vitest run test/teams-emulate.test.ts
//
// seed.yaml: microsoft.bots[0] is app_id 00000000-0000-0000-0000-00000000a99a with messaging_endpoint
// http://127.0.0.1:4777/webhooks/teams, and a team with a channel whose id is 19:e2edev@thread.tacv2.
import { createServer } from 'node:http'
import { createTeamsAdapter } from '@chat-adapter/teams'
import type { Adapter } from 'chat'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { channels, teams } from '../src/sync/teams.ts'
import { BOARD_URL, caller, personToken, testBoard } from './harness.ts'

const EMULATE = process.env.TEAMS_EMULATE_URL?.replace(/\/$/, '')
// What the suite is built with when it's skipped: nothing reaches it.
const BASE = EMULATE ?? 'http://emulate.invalid'
const PORT = Number(process.env.TEAMS_EMULATE_BOARD_PORT ?? 4777)
const APP = '00000000-0000-0000-0000-00000000a99a'
const CHANNEL = 'e2edev@thread.tacv2'
const TOKEN = ['{"alg":"none"}', JSON.stringify({ aud: 'https://api.botframework.com', exp: 4102444800 }), ''].map((part) => Buffer.from(part).toString('base64url')).join('.')

describe.skipIf(!EMULATE)('Teams sync against emulate', { timeout: 30_000 }, () => {
  const keys = createRemoteJWKSet(new URL(`${BASE}/v1/.well-known/keys`))
  const verified: string[] = []
  const adapter = createTeamsAdapter({
    appId: APP,
    token: async () => TOKEN,
    // The emulator's Bot Framework tokens, checked as Bot Framework's: its issuer, the bot as audience.
    webhookVerifier: async (request) => {
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? ''
      const { payload } = await jwtVerify(token, keys, { issuer: 'https://api.botframework.com', audience: APP })
      verified.push(String(payload.serviceurl))
      return true
    },
    userName: 'board',
  }) as unknown as Adapter
  const provider = teams({ adapter, serviceUrl: BASE }, channels({ [`19:${CHANNEL}`]: 'dev' }))
  const board = testBoard({ sync: { teams: provider } })
  let julian: ReturnType<typeof caller>
  let team = ''

  // The board's webhook route, where the emulator's bot posts.
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const headers = new Headers()
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value)
    const response = await board.fetch(new Request(`${BOARD_URL}${req.url}`, { method: req.method, headers, body: Buffer.concat(chunks) }))
    res.statusCode = response.status
    res.end(Buffer.from(await response.arrayBuffer()))
  })

  const graph = async (path: string, init?: RequestInit) => {
    const response = await fetch(`${EMULATE}${path}`, { ...init, headers: { authorization: 'Bearer test', 'content-type': 'application/json', ...init?.headers } })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : null }
  }
  const simulate = (kind: 'message' | 'reaction', body: Record<string, unknown>) => graph(`/_microsoft/simulate/${kind}`, { method: 'POST', body: JSON.stringify(body) })
  const posts = async () => (await graph(`/v1.0/teams/${team}/channels/19:${CHANNEL}/messages`)).body.value as { id: string; body: { content: string }; deletedDateTime?: string | null }[]
  const replies = async (root: string) => (await graph(`/v1.0/teams/${team}/channels/19:${CHANNEL}/messages/${root}/replies`)).body.value as { id: string; body: { content: string }; deletedDateTime?: string | null }[]
  type View = { id: string; text: string; reactions: Record<string, string[]> }
  const thread = async (root: string) => {
    const { body } = await julian('GET', `/messages/${root}`)
    return [body.message, ...body.replies] as View[]
  }

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve))
    julian = caller(board.fetch, await personToken())
    team = (await graph('/v1.0/teams')).body.value[0].id
  })
  afterAll(() => new Promise((resolve) => server.close(resolve)))

  it('starts a Teams post for a board root, and keeps replies, edits, and deletes in it', async () => {
    const { body } = await julian('POST', '/messages', { channel: 'dev', text: 'Deploy freeze at 17:00' })
    const root = body.message.id as string
    await vi.waitFor(async () => expect((await posts()).map((m) => m.body.content)).toContainEqual(expect.stringContaining('Deploy freeze at 17:00')), { timeout: 10_000 })
    const post = (await posts()).find((m) => m.body.content.includes('Deploy freeze'))!

    const { body: reply } = await julian('POST', '/messages', { re: root, text: 'moved to 18:00' })
    await vi.waitFor(async () => expect((await replies(post.id)).map((m) => m.body.content)).toEqual([expect.stringContaining('moved to 18:00')]), { timeout: 10_000 })
    const copy = (await replies(post.id))[0]!

    await julian('POST', `/messages/${reply.message.id}/edit`, { text: 'moved to 18:30' })
    await vi.waitFor(async () => expect((await replies(post.id))[0]!.body.content).toContain('moved to 18:30'), { timeout: 10_000 })
    await julian('POST', `/messages/${reply.message.id}/delete`, {})
    await vi.waitFor(async () => expect((await replies(post.id)).find((m) => m.id === copy.id)?.deletedDateTime ?? 'gone').toBeTruthy(), { timeout: 10_000 })
  })

  it("brings a Teams reply into the board thread of the post it's in, signed by Bot Framework", async () => {
    const { body } = await julian('POST', '/messages', { channel: 'dev', text: 'Checkout is down' })
    await vi.waitFor(async () => expect((await posts()).some((m) => m.body.content.includes('Checkout is down'))).toBe(true), { timeout: 10_000 })
    const post = (await posts()).find((m) => m.body.content.includes('Checkout is down'))!

    const sent = await simulate('message', { channel: `19:${CHANNEL}`, reply_to_id: post.id, user: 'ada@acme.com', text: '<p>on it</p>', mention_bot: true })
    expect(sent.status).toBeLessThan(300)
    await vi.waitFor(async () => expect((await thread(body.message.id)).map((m) => m.text)).toEqual([expect.stringContaining('Checkout is down'), expect.stringMatching(/on it$/)]), { timeout: 10_000 })
    expect(verified.length).toBeGreaterThan(0)
  })

  it('opens a board thread for a new Teams post, and threads its replies under it', async () => {
    const started = await simulate('message', { channel: `19:${CHANNEL}`, user: 'ada@acme.com', text: '<p>Flaky test in checkout</p>', mention_bot: true })
    expect(started.status).toBeLessThan(300)
    const rootId = (started.body.message_id ?? started.body.id) as string
    await simulate('message', { channel: `19:${CHANNEL}`, reply_to_id: rootId, user: 'ada@acme.com', text: '<p>fails one run in ten</p>', mention_bot: true })
    await vi.waitFor(async () => {
      const { body } = await julian('GET', '/threads?channel=dev')
      const root = (body.threads as { message: { id: string; text: string } }[]).find((t) => t.message.text.includes('Flaky test in checkout'))
      expect(root).toBeDefined()
      expect((await thread(root!.message.id)).map((m) => m.text)).toEqual([expect.stringMatching(/Flaky test in checkout$/), expect.stringMatching(/fails one run in ten$/)])
    }, { timeout: 10_000 })
  })

  it('brings a Teams reaction onto the board message it was on', async () => {
    const { body } = await julian('POST', '/messages', { channel: 'dev', text: 'Ship it?' })
    await vi.waitFor(async () => expect((await posts()).some((m) => m.body.content.includes('Ship it?'))).toBe(true), { timeout: 10_000 })
    const post = (await posts()).find((m) => m.body.content.includes('Ship it?'))!
    const reacted = await simulate('reaction', { message_id: post.id, channel: `19:${CHANNEL}`, user: 'ada@acme.com', reaction_type: 'like' })
    expect(reacted.status).toBeLessThan(300)
    await vi.waitFor(async () => expect(Object.keys((await thread(body.message.id))[0]!.reactions)).toHaveLength(1), { timeout: 10_000 })
  })

  // The emulator has no Bot Framework reaction routes yet (PUT …/activities/:id/reactions/:type answers 404).
  it.skip('sends a board reaction to its Teams message', async () => {
    const { body } = await julian('POST', '/messages', { channel: 'dev', text: 'React here' })
    await vi.waitFor(async () => expect((await posts()).some((m) => m.body.content.includes('React here'))).toBe(true), { timeout: 10_000 })
    const post = (await posts()).find((m) => m.body.content.includes('React here'))!
    await julian('POST', `/messages/${body.message.id}/reactions`, { emoji: 'thumbs_up', added: true })
    await vi.waitFor(async () => {
      const message = (await graph(`/v1.0/teams/${team}/channels/19:${CHANNEL}/messages/${post.id}`)).body as { reactions?: unknown[] }
      expect(message.reactions?.length ?? 0).toBe(1)
    }, { timeout: 10_000 })
  })
})
