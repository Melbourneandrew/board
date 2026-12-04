import { expect, it, onTestFinished, vi } from 'vitest'
import { vercel } from '../src/backend-vercel/index.default.ts'
import { block } from '../src/contract/blocks.ts'
import { board as createBoard } from '../src/server/index.ts'
import { envelope, type ProviderEvent } from '../src/sync/events.ts'
import { into } from '../src/sync/fn.ts'
import { SyncProvider, type Receive, type ResolvedTarget, type SyncContext } from '../src/sync/provider.ts'
import { BOARD_URL, caller, personToken, PROJECT_ID, testBoard } from './harness.ts'
import { as, fakeMessageboard } from './messageboard.ts'

const author = { id: 'feed:user:1', handle: 'feed', name: 'Feed', avatar: null, isBot: true }

/** A platform whose webhook is a message's text: as its own words, or as what someone wrote there. */
class Feed extends SyncProvider {
  constructor(channel: string, options: { boardText?: boolean } = {}) {
    super({ platform: 'feed', ...options }, into(channel))
  }
  override async receive(key: string, request: Request, emit: Receive) {
    const input = (await request.json()) as { id: string; text: string }
    await emit({
      dedupe: input.id,
      raw: input,
      event: { kind: 'message', channel: `${key}:all`, thread: `${key}:${input.id}`, subthread: null, message: input.id, text: input.text, isRoot: true, context: null, author },
    })
    return new Response('ok')
  }
  override event(context: SyncContext): ProviderEvent {
    return { ...envelope(this.platform, context.key, context.event, context.raw, context.id), type: context.event.kind }
  }
  override async resolveChannel() { return 'all' }
  override async resolveTarget(): Promise<ResolvedTarget> { throw new Error('nothing goes back') }
  override async post(): Promise<never> { throw new Error('nothing goes back') }
}

const data = { id: 'sbx-123', action: 'started' }
// A schema no one registered: an import is never checked, so its block is what its text holds.
const text = `sandbox started\n\n${block('sandbox-event@1', data)}`
const sync = { events: new Feed('events', { boardText: true }), chat: new Feed('chat') }

it("carries the blocks of a message whose provider wrote its text itself, and none of a platform's text", async () => {
  const board = testBoard({ sync })
  const call = caller(board.fetch, await personToken())
  for (const key of ['events', 'chat']) {
    const sent = await board.fetch(new Request(`${BOARD_URL}/webhooks/${key}`, { method: 'POST', body: JSON.stringify({ id: 'e1', text }) }))
    expect(sent.status).toBe(200)
  }
  const read = async (channel: string) => (await call('GET', `/messages?channel=${channel}`)).body.messages as { text: string; from: string | null; blocks: unknown[] }[]
  await vi.waitFor(async () => expect([(await read('events')).length, (await read('chat')).length]).toEqual([1, 1]))
  // Both came through a sync, with the same text.
  expect((await read('events')).map((message) => [message.text, message.from, message.blocks])).toEqual([[text, 'events', [{ schema: 'sandbox-event', version: 1, data }]]])
  expect((await read('chat')).map((message) => [message.text, message.from, message.blocks])).toEqual([[text, 'chat', []]])
})

it("carries them on Vercel's board too, for every reader", async () => {
  vi.stubEnv('VERCEL_PROJECT_ID', 'prj_pong')
  onTestFinished(() => void vi.stubEnv('VERCEL_PROJECT_ID', PROJECT_ID))
  const api = fakeMessageboard()
  const url = 'https://pong.example/api/board'
  const backend = (principal: string) => vercel({ team: 'team_test', api: 'http://localhost', fetch: as(api, principal), files: api.files })
  const pong = createBoard({ backend: backend('project:prj_pong:production'), url, basePath: '/api/board', sync })
  for (const key of ['events', 'chat']) {
    const sent = await pong.fetch(new Request(`${url}/webhooks/${key}`, { method: 'POST', body: JSON.stringify({ id: 'e1', text }) }))
    expect(sent.status).toBe(200)
  }
  // A person's handle, which knows nothing of the deployment's providers.
  const julian = createBoard({ backend: backend('user:u_jb') })
  const read = async (channel: string) => (await julian.channel(channel).messages()).messages
  await vi.waitFor(async () => expect([(await read('events')).length, (await read('chat')).length]).toEqual([1, 1]))
  expect((await read('events')).map((message) => [message.text, message.blocks])).toEqual([[text, [{ schema: 'sandbox-event', version: 1, data }]]])
  expect((await read('chat')).map((message) => [message.text, message.blocks])).toEqual([[text, []]])
})
