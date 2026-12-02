import { describe, expect, it, vi } from 'vitest'
import { oidcTokens } from '../src/access/index.ts'
import { a2 } from '../src/server/a2.ts'
import { registrantSession } from '../src/server/watch.ts'
import type { Backend } from '../src/server/backend.ts'
import { http } from '../src/backend-http/index.ts'
import { memory } from '../src/store/memory.ts'
import { bearer, board, BOARD_URL, caller, deploymentToken, PROJECT_ID, personToken, testAuth, testBoard } from './harness.ts'

/** Where a board on the team's board, over http(), is mounted. */
const V0_URL = 'https://v0.test/api/board'

// A 1×1 PNG.
const PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='),
  (c) => c.charCodeAt(0),
)

const headersOf = (response: Response) => Object.fromEntries(response.headers)

/** The same request, as a GET and as a HEAD: what each answers. */
async function both(fetch: (request: Request) => Promise<Response>, path: string, headers: Record<string, string> = {}) {
  const get = await fetch(new Request(`${BOARD_URL}${path}`, { headers }))
  const head = await fetch(new Request(`${BOARD_URL}${path}`, { method: 'HEAD', headers }))
  return { get, head }
}

describe('HEAD', () => {
  it("answers discovery with the GET's status and headers, and no body", async () => {
    const { fetch } = testBoard()
    const { get, head } = await both(fetch, '')
    expect(get.status).toBe(200)
    expect(await get.json()).toMatchObject({ url: BOARD_URL, project_id: PROJECT_ID })
    expect(head.status).toBe(200)
    expect(headersOf(head)).toEqual(headersOf(get))
    expect(head.headers.get('content-type')).toBe('application/json')
    expect(head.body).toBeNull()
  })

  it('answers a route a caller reads as its GET does, with no body', async () => {
    const { fetch } = testBoard()
    const authorization = `Bearer ${await personToken()}`
    const { get, head } = await both(fetch, '/me', { authorization })
    expect(get.status).toBe(200)
    expect(await get.json()).toMatchObject({ actor: 'vercel:user:u_julian' })
    expect(head.status).toBe(200)
    expect(headersOf(head)).toEqual(headersOf(get))
    expect(head.body).toBeNull()
  })

  it("keeps a file's type and length, without sending its bytes", async () => {
    const { fetch } = testBoard()
    const authorization = `Bearer ${await personToken()}`
    const uploaded = await fetch(
      new Request(`${BOARD_URL}/attachments`, { method: 'POST', headers: { authorization, 'content-type': 'image/png', 'x-board-filename': 'shot.png' }, body: PNG }),
    )
    const { attachment } = await uploaded.json()
    const { get, head } = await both(fetch, `/attachments/${attachment.id}`, { authorization })
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(PNG)
    expect(head.status).toBe(200)
    expect(head.headers.get('content-type')).toBe('image/png')
    expect(head.headers.get('content-length')).toBe(String(PNG.byteLength))
    expect(headersOf(head)).toEqual(headersOf(get))
    expect(head.body).toBeNull()
  })

  it('needs what the GET needs: no token, or one for another board, is a 401', async () => {
    const { fetch } = testBoard()
    const elsewhere = `Bearer ${await personToken('u_julian', 'https://elsewhere.test/api/board')}`
    for (const headers of [{}, { authorization: elsewhere }] as Record<string, string>[]) {
      const { get, head } = await both(fetch, '/channels', headers)
      expect(get.status).toBe(401)
      expect(head.status).toBe(401)
      expect(headersOf(head)).toEqual(headersOf(get))
      expect(head.body).toBeNull()
    }
  })

  it('finds no route a GET finds none at: a POST-only path is a 404', async () => {
    const { fetch } = testBoard({ basePath: '/api/board' })
    const authorization = `Bearer ${await personToken()}`
    const post = await fetch(new Request(`${BOARD_URL}/tasks/claim`, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: '{}' }))
    expect(post.status).not.toBe(404)
    const { get, head } = await both(fetch, '/tasks/claim', { authorization })
    expect(get.status).toBe(404)
    expect(head.status).toBe(404)
    expect(head.body).toBeNull()
  })

  it("answers the event stream's headers, and stops the long-poll behind it", async () => {
    // The local engine, with the long-polls (`wait` > 0) a stream makes after its first page kept, each live until stopped.
    const inner = a2({ store: memory() })
    const polls: AbortSignal[] = []
    const events: Backend['events'] = (caller, query, signal) => ((query.wait ?? 0) > 0 && polls.push(signal), inner.events(caller, query, signal))
    const backend = new Proxy(inner, { get: (target, key, receiver) => (key === 'events' ? events : Reflect.get(target, key, receiver)) })
    const { fetch } = board({ backend, authenticate: oidcTokens(testAuth), url: BOARD_URL })
    const headers = { authorization: `Bearer ${await personToken()}`, accept: 'text/event-stream' }
    const head = await fetch(new Request(`${BOARD_URL}/events?after=0`, { method: 'HEAD', headers }))
    expect(head.status).toBe(200)
    expect(head.headers.get('content-type')).toBe('text/event-stream')
    expect(head.body).toBeNull()
    // No one reads the stream: once what it does on its own has had time to run, no long-poll it started is still live.
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(polls.filter((signal) => !signal.aborted)).toEqual([])
  })
})

describe('HEAD on a GET that leases what it answers', () => {
  it("leaves a watcher's match for the next GET to pull", async () => {
    const { fetch, servers } = testBoard()
    const deploys = caller(fetch, await deploymentToken())
    expect((await deploys('POST', '/watchers', { watch: { fix: { tail: 'feedback' } } })).status).toBe(200)
    await caller(fetch, await personToken())('POST', '/messages', { channel: 'feedback', text: 'broken' })
    // Watchers match after the post answers: the HEAD waits for the match, so it has one it could lease.
    const queue = servers.at(-1)!.session(registrantSession('vercel:project:prj_marketing:production'))
    await vi.waitFor(async () => expect((await queue.history()).map((event: { type: string }) => event.type)).toContain('watch.matched'))
    const authorization = `Bearer ${await deploymentToken()}`
    const head = await fetch(new Request(`${BOARD_URL}/watchers/matches`, { method: 'HEAD', headers: { authorization } }))
    expect(head.status).toBe(405)
    expect(head.headers.get('allow')).toBe('GET')
    expect(head.body).toBeNull()
    const pulled = await deploys('GET', '/watchers/matches')
    expect(pulled.body.matches.map((match: { event: { message: { text: string } } }) => match.event.message.text)).toEqual(['broken'])
  })

  it("leaves an inbox's next event for the next GET to pull", async () => {
    const { fetch } = testBoard()
    const julian = caller(fetch, await personToken())
    const event = { kind: 'message', channel: 'slack:C1', thread: 'slack:C1:1', subthread: null, message: '1', isRoot: true, text: 'hi', context: null, author: { id: 'slack:user:U_ADA', handle: 'ada', name: 'Ada', avatar: null, isBot: false } }
    expect((await julian('POST', '/inbox/slack', { events: [{ id: 'e1', event, raw: null }] })).status).toBe(200)
    const head = await fetch(new Request(`${BOARD_URL}/inbox/slack/next`, { method: 'HEAD', headers: { authorization: `Bearer ${await personToken()}` } }))
    expect(head.status).toBe(405)
    expect(head.headers.get('allow')).toBe('GET')
    expect(head.body).toBeNull()
    const pulled = await julian('GET', '/inbox/slack/next')
    expect(pulled.body.items.map((item: { event: { text: string } }) => item.event.text)).toEqual(['hi'])
  })

  it("answers what the GET does where the board doesn't serve them: a board on another board's is a 404", async () => {
    const remote = testBoard()
    const sent: string[] = []
    const route = (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      sent.push(`${request.method} ${new URL(request.url).pathname}`)
      return remote.fetch(request)
    }
    const { fetch } = board({ backend: http(BOARD_URL, { fetch: bearer(route, () => deploymentToken()) }), url: V0_URL })
    const authorization = `Bearer ${await deploymentToken()}`
    for (const path of ['/watchers/matches', '/inbox/slack/next']) {
      const get = await fetch(new Request(`${V0_URL}${path}`, { headers: { authorization } }))
      const head = await fetch(new Request(`${V0_URL}${path}`, { method: 'HEAD', headers: { authorization } }))
      expect(get.status, path).toBe(404)
      expect(head.status, path).toBe(404)
      expect(headersOf(head), path).toEqual(headersOf(get))
      expect(head.body, path).toBeNull()
    }
    // Neither reached the board it uses, so neither leased anything there.
    expect(sent.filter((line) => line.includes('/watchers/matches') || line.includes('/inbox/'))).toEqual([])
  })
})
