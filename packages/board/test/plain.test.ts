import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { into, mirror, type SyncFn } from '../src/sync/fn.ts'
import { plain, type PlainEvent, type PlainMode } from '../src/sync/plain.ts'
import { slack } from '../src/sync/slack.ts'
import { fakePlatform } from './sync-fixtures.ts'
import { BOARD_URL, caller, personToken, testBoard } from './harness.ts'

const SECRET = 'whsec_test'
const WORKSPACE = 'w_01TEST'
const THREAD = 'th_01CASE'
const BOARD_BOT = 'mu_board'
const URL_OF_THREAD = `https://app.plain.com/workspace/${WORKSPACE}/thread/${THREAD}`
const peter = { id: 'c_peter', fullName: 'Peter Santos' }

type View = {
  id: string; re: string | null; text: string; labels: Record<string, string>; author: { name: string } | null
  origin: { context: string | null; message: string } | null; attachments: { name: string }[]; undelivered: Record<string, string>
}
type Call = { name: string; variables: Record<string, unknown> }
/** A timeline entry as Plain's API returns one. */
type Entry = { id: string; timestamp: { iso8601: string }; llmText: string | null; actor: Record<string, string>; entry: { __typename: string } & Record<string, unknown> }

/** Plain as its API answers: one thread, whose state a test changes, and every mutation it was sent. */
function fakePlain() {
  const thread = {
    id: THREAD, ref: 'T-812', url: URL_OF_THREAD, title: 'Unable to tail logs', description: null as string | null,
    priority: 2, status: 'TODO', externalId: 'case-42' as string | null, tier: { name: 'Enterprise' } as { name: string } | null,
    labels: [{ labelType: { name: 'Billing' } }, { labelType: { name: 'Refund request' } }],
    createdBy: { __typename: 'CustomerActor', customerId: peter.id }, customer: { id: peter.id },
  }
  const entries: Entry[] = [
    { id: 't_email', timestamp: { iso8601: '2026-12-01T10:00:00.000Z' }, llmText: null, actor: { __typename: 'CustomerActor', customerId: peter.id }, entry: { __typename: 'EmailEntry', email: 'I am **unable** to tail the logs.', emailText: 'I am unable to tail the logs.', attachments: [{ id: 'att_1', fileName: 'logs.txt' }] } },
    { id: 't_status', timestamp: { iso8601: '2026-12-01T10:01:00.000Z' }, llmText: null, actor: { __typename: 'SystemActor' }, entry: { __typename: 'ThreadStatusTransitionedEntry' } },
    { id: 't_note', timestamp: { iso8601: '2026-12-01T10:05:00.000Z' }, llmText: null, actor: { __typename: 'UserActor', userId: 'u_ada' }, entry: { __typename: 'NoteEntry', note: 'Looks like a **rate limit**.', noteText: 'Looks like a rate limit.', attachments: [] } },
    { id: 't_event', timestamp: { iso8601: '2026-12-01T10:06:00.000Z' }, llmText: 'Deployment dpl_1 failed', actor: { __typename: 'MachineUserActor', machineUserId: 'mu_triage' }, entry: { __typename: 'ThreadEventEntry' } },
  ]
  const state = { thread, entries, calls: [] as Call[], forbidden: new Set<string>(), downloads: 0 }
  const answer = (data: unknown) => new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } })
  const refuse = (code: string) => new Response(JSON.stringify({ errors: [{ message: 'no', extensions: { code } }] }), { headers: { 'content-type': 'application/json' } })
  vi.stubGlobal('fetch', async (url: string, init?: { body: string; headers: Record<string, string> }) => {
    if (String(url).startsWith('https://files.plain.test/')) {
      state.downloads++
      return new Response('2026-12-01 tail failed')
    }
    if (url !== 'https://core-api.uk.plain.com/graphql/v1') throw new Error(`unexpected request: ${url}`)
    if (init!.headers.authorization !== 'Bearer plainApiKey_test') return new Response('unauthorized', { status: 401 })
    const { query, variables } = JSON.parse(init!.body) as { query: string; variables: Record<string, unknown> }
    const name = /^(?:query|mutation) (\w+)/.exec(query)![1]!.replace(/^BoardPlain_?/, '')
    if (state.forbidden.has(name)) return refuse('FORBIDDEN')
    const input = (variables.input ?? {}) as Record<string, string>
    if (/^mutation/.test(query)) state.calls.push({ name, variables: input })
    const page = (list: Entry[]) => ({ edges: list.map((node) => ({ node })) })
    switch (name) {
      case 'Workspace': return answer({ myWorkspace: { id: WORKSPACE } })
      case 'MachineUser': return answer({ myMachineUser: { id: BOARD_BOT } })
      case 'User': return answer({ user: variables.id === 'u_ada' ? { fullName: 'Ada Lovelace', avatarUrl: 'https://avatars.test/ada.png' } : null })
      case 'MachineUserById': return answer({ machineUser: { fullName: 'Triage Bot' } })
      case 'Customer': return answer({ customer: { fullName: peter.fullName } })
      case 'Thread': return answer({ thread: variables.id === THREAD ? thread : null })
      case 'ThreadByRef': return answer({ threadByRef: variables.ref === thread.ref ? thread : null })
      case 'Messages': {
        const messages = entries.filter((entry) => ['EmailEntry', 'ChatEntry'].includes(entry.entry.__typename))
        return answer({ thread: { timelineEntries: page(query.includes('first: 1') ? messages.slice(0, 1) : messages) } })
      }
      case 'Read':
      case 'ReadByRef': {
        const from = variables.after ? Number(variables.after) : 0
        const to = from + (variables.first as number)
        const found = name === 'Read' ? variables.id === THREAD : variables.ref === thread.ref
        const read = { ...thread, timelineEntries: { ...page(entries.slice(from, to)), pageInfo: { hasNextPage: to < entries.length, endCursor: String(to) } } }
        return answer({ [name === 'Read' ? 'thread' : 'threadByRef']: found ? read : null })
      }
      case 'createNote': return answer({ createNote: { note: { id: `n_${state.calls.length}` }, error: null } })
      case 'addGeneratedReply': return answer({ addGeneratedReply: { generatedReply: { id: `gr_${state.calls.length}` }, error: null } })
      case 'createAttachmentDownloadUrl':
        return answer({ createAttachmentDownloadUrl: { attachmentDownloadUrl: { downloadUrl: `https://files.plain.test/${input.attachmentId}` }, attachmentVirusScanResult: input.attachmentId === 'att_bad' ? 'INFECTED' : 'CLEAN', error: null } })
      case 'replyToThread': case 'updateNote': case 'deleteNote': case 'dismissGeneratedReply': return answer({ [name]: { error: null } })
      default: throw new Error(`unexpected Plain call: ${query.slice(0, 80)}`)
    }
  })
  /** What the board asked Plain to write: reading a file's link isn't one. */
  const writes = () => state.calls.filter((call) => call.name !== 'createAttachmentDownloadUrl')
  return Object.assign(state, { writes })
}

let api: ReturnType<typeof fakePlain>
beforeEach(() => void (api = fakePlain()))
afterEach(() => vi.unstubAllGlobals())

const actor = (id: string) => id.startsWith('c_') ? { actorType: 'customer', customerId: id } : id.startsWith('mu_') ? { actorType: 'machineUser', machineUserId: id } : { actorType: 'user', userId: id }
/** A thread as a webhook carries it: the fields Plain's webhook schema has, which name neither its ref nor its tier. */
const threadPayload = (extra: Record<string, unknown> = {}) => ({
  id: THREAD, customer: peter, title: 'Unable to tail logs', previewText: 'I am unable to tail the logs.', priority: 2, externalId: 'case-42', status: 'TODO',
  labels: [], createdBy: actor(peter.id), statusChangedBy: actor(peter.id), updatedBy: actor(peter.id), ...extra,
})
let deliveries = 0
/** A webhook as Plain sends one: signed with the workspace's secret, and stamped with when this attempt was made. */
function delivery(type: string, payload: Record<string, unknown>, options: { id?: string; secret?: string; at?: number; authorization?: string } = {}) {
  const body = JSON.stringify({
    id: options.id ?? `pEv_${++deliveries}`, type, workspaceId: WORKSPACE, timestamp: new Date().toISOString(),
    payload: { eventType: type, thread: threadPayload(), ...payload },
    webhookMetadata: { webhookTargetId: 'whTarget_1', webhookDeliveryAttemptNumber: 1, webhookDeliveryAttemptTimestamp: new Date(options.at ?? Date.now()).toISOString() },
  })
  return new Request(`${BOARD_URL}/webhooks/plain`, {
    method: 'POST', body,
    headers: {
      'content-type': 'application/json',
      'plain-request-signature': createHmac('sha256', options.secret ?? SECRET).update(body).digest('hex'),
      ...(options.authorization ? { authorization: options.authorization } : {}),
    },
  })
}
const email = (id: string, text: string, by = peter.id, extra: Record<string, unknown> = {}) => ({
  email: { timelineEntryId: id, id: `em_${id}`, from: { email: 'peter@example.com', name: 'Peter Santos' }, subject: 'Logs', textContent: text, markdownContent: text, attachments: [], createdBy: actor(by), ...extra },
})
const note = (id: string, markdown: string, by: string) => ({ note: { timelineEntryId: id, id: `n_${id}`, text: markdown, markdown, createdBy: actor(by) } })

async function setup(sync: SyncFn<PlainEvent, PlainMode> = into('cases'), options: { basicAuth?: string } = {}) {
  const provider = plain({ secret: SECRET, apiKey: 'plainApiKey_test', ...options }, sync)
  const board = testBoard({ sync: { plain: provider } })
  const julian = caller(board.fetch, await personToken())
  const read = async (channel = 'cases') => (await julian('GET', `/messages?channel=${channel}`)).body.messages as View[]
  const thread = async (id: string) => {
    const { message, replies } = (await julian('GET', `/messages/${id}`)).body as { message: View; replies: View[] }
    return [message, ...replies]
  }
  const send = (type: string, payload: Record<string, unknown> = {}, sent: Parameters<typeof delivery>[2] = {}) => board.fetch(delivery(type, payload, sent))
  /** The thread's root on the board, once Plain's `thread.thread_created` has opened it. */
  const opened = async () => {
    await send('thread.thread_created')
    await vi.waitFor(async () => expect(await read()).toHaveLength(1))
    return (await read())[0]!
  }
  return { provider, board, julian, read, thread, send, opened }
}

describe('what Plain sends', () => {
  it('refuses a webhook the workspace did not sign, one replayed later, and one without the target\'s credentials', async () => {
    const test = await setup(into('cases'), { basicAuth: 'board:s3cret' })
    const authorization = `Basic ${Buffer.from('board:s3cret').toString('base64')}`
    expect((await test.send('thread.thread_created', {}, { authorization, secret: 'someone-else' })).status).toBe(401)
    expect((await test.send('thread.thread_created', {}, { authorization, at: Date.now() - 6 * 60_000 })).status).toBe(401)
    expect((await test.send('thread.thread_created', {}, {})).status).toBe(401)
    expect((await test.send('thread.thread_created', {}, { authorization: `Basic ${Buffer.from('board:wrong').toString('base64')}` })).status).toBe(401)
    expect(await test.read()).toEqual([])
    expect((await test.send('thread.thread_created', {}, { authorization })).status).toBe(200)
    await vi.waitFor(async () => expect(await test.read()).toHaveLength(1))
  })

  it('opens a board thread for a new Plain thread, labeled with what Plain says it is', async () => {
    const test = await setup()
    const root = await test.opened()
    expect(root.text).toBe(`T-812: Unable to tail logs\n${URL_OF_THREAD}\n\nI am unable to tail the logs.`)
    expect(root.author?.name).toBe('Peter Santos')
    // The ref and the tier aren't in a webhook: they're Plain's answer.
    expect(root.labels).toEqual({
      'plain.case': THREAD, 'plain.ref': 'T-812', 'plain.external': 'case-42', 'plain.status': 'todo',
      priority: 'normal', tier: 'enterprise', 'tag.billing': 'Billing', 'tag.refund-request': 'Refund request',
    })
  })

  it("brings in a customer's message and a teammate's note as replies, each by who wrote it", async () => {
    const test = await setup()
    const root = await test.opened()
    await test.send('thread.email_received', email('t_1', 'Still **failing** today.'))
    await test.send('thread.note_created', note('t_2', 'Ask <@u_ada> about the rate limit.', 'u_ada'))
    await vi.waitFor(async () => expect(await test.thread(root.id)).toHaveLength(3))
    const [, customer, internal] = await test.thread(root.id)
    expect(customer).toMatchObject({ text: 'Still **failing** today.', author: { name: 'Peter Santos' }, origin: { context: 'email', message: 't_1' } })
    // A note says it's one, and names the teammate it mentions as the board mentions anyone.
    expect(internal).toMatchObject({ text: 'Ask @[plain:user:u_ada] about the rate limit.', author: { name: 'Ada Lovelace' }, origin: { context: 'note' } })
  })

  it('tells a sync function what was received, what was sent, and what is a note', async () => {
    const seen: string[] = []
    const test = await setup(async (sync) => {
      if (sync.direction !== 'in') return
      seen.push(sync.event.type)
      await sync.import('cases')
    })
    await test.opened()
    await test.send('thread.chat_received', { chat: { timelineEntryId: 't_1', id: 'ch_1', text: 'hello?', attachments: [], createdBy: actor(peter.id) } })
    await test.send('thread.email_sent', email('t_2', 'On it.', 'u_ada'))
    await test.send('thread.note_created', note('t_3', 'refund approved', 'u_ada'))
    await test.send('thread.thread_priority_changed')
    await vi.waitFor(() => expect(seen).toEqual(['thread.created', 'message.received', 'message.sent', 'note', 'thread.priority_changed']))
  })

  it('keeps the labels as Plain has them now, whatever a late event says', async () => {
    const test = await setup()
    const root = await test.opened()
    // Plain moved on while this event waited to be delivered: the thread is snoozed, urgent, and relabeled.
    Object.assign(api.thread, { status: 'SNOOZED', priority: 0, tier: null, externalId: null, labels: [{ labelType: { name: 'Outage' } }] })
    await test.send('thread.thread_status_transitioned', { thread: threadPayload({ status: 'DONE' }), previousThread: threadPayload() })
    await vi.waitFor(async () => expect((await test.thread(root.id))[0]!.labels['plain.status']).toBe('snoozed'))
    // A label Plain no longer has goes, and so does a property it no longer has.
    expect((await test.thread(root.id))[0]!.labels).toEqual({ 'plain.case': THREAD, 'plain.ref': 'T-812', 'plain.status': 'snoozed', priority: 'urgent', 'tag.outage': 'Outage' })
    // A status change says nothing in the thread: the label is the news.
    expect(await test.thread(root.id)).toHaveLength(1)
  })

  it('routes a thread by its labels, in a function of your own', async () => {
    const test = await setup(async (sync) => {
      if (sync.direction === 'in' && sync.event.kind === 'lifecycle') await sync.import(sync.event.labels['tag.billing'] ? 'cases/billing' : 'cases/other')
    })
    await test.send('thread.thread_created')
    await vi.waitFor(async () => expect(await test.read('cases/billing')).toHaveLength(1))
    expect(await test.read('cases/other')).toEqual([])
  })

  it("skips what the board's own machine user wrote, which the board already has", async () => {
    const test = await setup()
    const root = await test.opened()
    await test.send('thread.note_created', note('t_1', 'written by the board', BOARD_BOT))
    await test.send('thread.note_created', note('t_2', 'written by triage', 'mu_triage'))
    await vi.waitFor(async () => expect(await test.thread(root.id)).toHaveLength(2))
    expect((await test.thread(root.id)).map((message) => message.text)).toEqual([root.text, 'written by triage'])
    expect((await test.thread(root.id))[1]!.author?.name).toBe('Triage Bot')
  })

  it('brings in a thread it has not seen when a customer writes in it, but not one that is only being closed', async () => {
    const test = await setup()
    Object.assign(api.thread, { status: 'DONE' })
    // Ada closes and relabels an old thread: neither opens it on the board.
    const closed = threadPayload({ status: 'DONE', statusChangedBy: actor('u_ada'), updatedBy: actor('u_ada') })
    await test.send('thread.thread_status_transitioned', { thread: closed, previousThread: threadPayload() })
    await test.send('thread.thread_labels_changed', { thread: closed, changeType: 'ADDED', previousThread: threadPayload() })
    // The customer writes again: the thread comes in, its root read from Plain, by who opened it.
    await test.send('thread.email_received', email('t_1', 'It is back.'))
    await vi.waitFor(async () => expect(await test.read()).toHaveLength(2))
    const [root, reply] = await test.read()
    expect(root).toMatchObject({ re: null, text: `T-812: Unable to tail logs\n${URL_OF_THREAD}`, author: { name: 'Peter Santos' }, labels: { 'plain.status': 'done', 'plain.ref': 'T-812' } })
    expect(reply).toMatchObject({ re: root!.id, text: 'It is back.' })
  })

  it("brings a message's files onto the board, but not one Plain's scan found infected", async () => {
    const test = await setup()
    const root = await test.opened()
    const attachments = [
      { id: 'att_1', fileName: 'logs.txt', fileSizeBytes: 22, fileMimeType: 'text/plain' },
      { id: 'att_bad', fileName: 'invoice.pdf', fileSizeBytes: 22, fileMimeType: 'application/pdf' },
    ]
    await test.send('thread.email_received', email('t_1', 'Logs attached.', peter.id, { attachments }))
    await vi.waitFor(async () => expect(await test.thread(root.id)).toHaveLength(2))
    const [, message] = await test.thread(root.id)
    expect(message!.attachments.map((file) => file.name)).toEqual(['logs.txt'])
    // The one that stayed behind is named, so a reader knows it's in Plain.
    expect(message!.text).toContain('invoice.pdf')
    expect(api.downloads).toBe(1)
  })

  it('makes a task of a new thread, when the sync function says so', async () => {
    const test = await setup(async (sync) => {
      if (sync.direction !== 'in') return
      const { root } = await sync.import('cases')
      if (sync.event.type === 'thread.created' && root !== null) await sync.board.tasks.create({ re: root })
    })
    const root = await test.opened()
    await vi.waitFor(async () => expect((await test.thread(root.id))[0]!.labels['board.task']).toBe('ready'))
  })

  it('names someone by their Plain ID when the API key may not read who they are', async () => {
    api.forbidden.add('User')
    const test = await setup()
    const root = await test.opened()
    await test.send('thread.note_created', note('t_1', 'checking', 'u_ada'))
    await vi.waitFor(async () => expect(await test.thread(root.id)).toHaveLength(2))
    expect((await test.thread(root.id))[1]!.author?.name).toBe('u_ada')
  })

  it('runs the sync function once for an event, however many times Plain delivers it', async () => {
    const seen: string[] = []
    const test = await setup(async (sync) => {
      if (sync.direction !== 'in') return
      if (sync.event.kind === 'message') seen.push(sync.event.text)
      await sync.import('cases')
    })
    await test.opened()
    await test.send('thread.email_received', email('t_1', 'hello'), { id: 'pEv_same' })
    await test.send('thread.email_received', email('t_1', 'hello'), { id: 'pEv_same' })
    await test.send('thread.email_received', email('t_2', 'anyone?'), { id: 'pEv_other' })
    await vi.waitFor(() => expect(seen).toContain('anyone?'))
    expect(seen).toEqual(['hello', 'anyone?'])
  })
})

describe('what goes to Plain', () => {
  const reply = async (test: Awaited<ReturnType<typeof setup>>, root: View, text: string) => (await test.julian('POST', '/messages', { re: root.id, text })).body.message as View

  it('sends nothing from a board that only takes Plain in', async () => {
    const test = await setup(into('cases'))
    const root = await test.opened()
    await reply(test, root, 'the customer is right')
    // A second thing the board would have delivered by now, had it delivered the first.
    await test.send('thread.email_received', email('t_1', 'hello'))
    await vi.waitFor(async () => expect(await test.thread(root.id)).toHaveLength(3))
    expect(api.writes()).toEqual([])
  })

  it('writes what a mirror delivers as an internal note, never to the customer', async () => {
    const test = await setup(mirror('cases'))
    const root = await test.opened()
    await reply(test, root, 'the rate limit is theirs')
    await vi.waitFor(() => expect(api.writes()).toHaveLength(1))
    expect(api.writes()).toEqual([{ name: 'createNote', variables: { customerId: peter.id, threadId: THREAD, text: '**u_julian**: the rate limit is theirs', markdown: '**u_julian**: the rate limit is theirs' } }])
  })

  it('suggests a reply on the customer\'s latest message, and answers the customer, only where the function says so', async () => {
    const test = await setup(async (sync) => {
      if (sync.direction === 'in') return void (await sync.import('cases'))
      if (sync.event.type !== 'message.posted') return
      if (sync.message.text.startsWith('draft:')) await sync.deliver({ mode: 'draft' })
      else if (sync.message.text.startsWith('send:')) await sync.deliver({ mode: 'reply' })
      else await sync.deliver()
    })
    const root = await test.opened()
    await reply(test, root, 'internal: checking the limit')
    await reply(test, root, 'draft: The rate limit stops the log drain.')
    await reply(test, root, 'send: We fixed it, **thanks** for waiting.')
    await vi.waitFor(() => expect(api.writes()).toHaveLength(3))
    expect(api.writes()).toEqual([
      { name: 'createNote', variables: expect.objectContaining({ markdown: '**u_julian**: internal: checking the limit' }) },
      // What the customer would read is the text alone: no author label from the board.
      { name: 'addGeneratedReply', variables: { threadId: THREAD, timelineEntryId: 't_email', markdown: 'draft: The rate limit stops the log drain.' } },
      { name: 'replyToThread', variables: { threadId: THREAD, textContent: 'send: We fixed it, **thanks** for waiting.', markdownContent: 'send: We fixed it, **thanks** for waiting.' } },
    ])
  })

  it("suggests a reply to the customer's latest message, or to the one a thread opened with when the customer never wrote", async () => {
    const said = (id: string, by: Record<string, string>): Entry => ({ id, timestamp: { iso8601: '2026-12-01T11:00:00.000Z' }, llmText: null, actor: by, entry: { __typename: 'ChatEntry', chat: id, attachments: [] } })
    const customer = { __typename: 'CustomerActor', customerId: peter.id }
    const teammate = { __typename: 'UserActor', userId: 'u_ada' }
    const integration = { __typename: 'MachineUserActor', machineUserId: 'mu_integration' }
    const test = await setup(async (sync) => {
      if (sync.direction === 'in') return void (await sync.import('cases'))
      await sync.deliver({ mode: 'draft' })
    })
    const root = await test.opened()
    const drafted = async (text: string) => {
      const before = api.writes().length
      await reply(test, root, text)
      await vi.waitFor(() => expect(api.writes()).toHaveLength(before + 1))
      return api.writes().at(-1)!.variables.timelineEntryId
    }
    // The team answered after the customer last wrote: the suggestion still answers the customer.
    api.entries.splice(0, api.entries.length, said('t_opening', integration), said('t_first', customer), said('t_latest', customer), said('t_answer', teammate))
    expect(await drafted('one')).toBe('t_latest')
    // A thread an integration opened for a customer who never wrote in it.
    api.entries.splice(0, api.entries.length, said('t_opening', integration), said('t_answer', teammate))
    expect(await drafted('two')).toBe('t_opening')
  })

  it('sends a message with files as a note that names them, and refuses to make it a draft or a reply', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const test = await setup(async (sync) => {
        if (sync.direction === 'in') return void (await sync.import('cases'))
        await sync.deliver(sync.message.text.startsWith('send') ? { mode: 'reply' } : {})
      })
      const root = await test.opened()
      const upload = async () => {
        const headers = { authorization: `Bearer ${await personToken()}`, 'content-type': 'text/plain', 'x-board-filename': 'fix.txt' }
        const response = await test.board.fetch(new Request(`${BOARD_URL}/attachments`, { method: 'POST', headers, body: 'the fix' }))
        return ((await response.json()) as { attachment: { id: string } }).attachment.id
      }
      const attached = async (text: string) => (await test.julian('POST', '/messages', { re: root.id, text, attachments: [await upload()] })).body.message as View
      const internal = await attached('see the fix')
      await vi.waitFor(() => expect(api.writes()).toHaveLength(1))
      expect(api.writes()[0]!.variables.markdown).toBe(`**u_julian**: see the fix\n\n📎 fix.txt (7 B, on the board: #${internal.id})`)
      // The customer would read that line, so the reply doesn't go, and the board says why.
      const sent = await attached('send: see the fix')
      await vi.waitFor(async () => {
        await test.board.skipHold(test.board.servers[0]!, 'board')
        await test.board.servers[0]!.drain('board')
        const reply = (await test.thread(root.id)).find((message) => message.id === sent.id)!
        expect(Object.values(reply.undelivered).join()).toContain("can't carry files")
      }, { timeout: 5_000 })
      expect(api.writes().map((call) => call.name)).toEqual(['createNote'])
    } finally {
      error.mockRestore()
    }
  })

  it('answers the customer once when the function fails after it delivered', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      let runs = 0
      const test = await setup(async (sync) => {
        if (sync.direction === 'in') return void (await sync.import('cases'))
        if (sync.event.type !== 'message.posted') return
        await sync.deliver({ mode: 'reply' })
        if (++runs === 1) throw new Error('failed after the reply went')
      })
      const root = await test.opened()
      await reply(test, root, 'We fixed it.')
      await vi.waitFor(() => expect(runs).toBe(1))
      await vi.waitFor(async () => {
        await test.board.skipHold(test.board.servers[0]!, 'board')
        await test.board.servers[0]!.drain('board')
        expect(runs).toBe(2)
      }, { timeout: 5_000 })
      expect(api.writes().map((call) => call.name)).toEqual(['replyToThread'])
    } finally {
      error.mockRestore()
    }
  })

  it("follows a board message's edit and delete on its note, dismisses its draft, and leaves a reply said", async () => {
    const test = await setup(async (sync) => {
      if (sync.direction === 'in') return void (await sync.import('cases'))
      const mode = sync.message.text.startsWith('draft') ? 'draft' : sync.message.text.startsWith('send') ? 'reply' : 'note'
      await sync.deliver({ mode })
    })
    const root = await test.opened()
    const internal = await reply(test, root, 'note one')
    const draft = await reply(test, root, 'draft one')
    const sent = await reply(test, root, 'send one')
    await vi.waitFor(() => expect(api.writes()).toHaveLength(3))
    // The fake names what it makes by the order it was asked: the note first, then the draft.
    const noteId = 'n_1'
    await test.julian('POST', `/messages/${internal.id}/edit`, { text: 'note two' })
    await vi.waitFor(() => expect(api.writes()).toHaveLength(4))
    expect(api.writes()[3]).toEqual({ name: 'updateNote', variables: { noteId, text: '**u_julian**: note two', markdown: '**u_julian**: note two' } })
    for (const message of [internal, draft, sent]) await test.julian('POST', `/messages/${message.id}/delete`, {})
    // One more note, after the deletes: by the time it's written, each of them has done what it does.
    await reply(test, root, 'note three')
    await vi.waitFor(() => expect(api.writes()).toHaveLength(7))
    expect(api.writes().slice(4)).toEqual([
      { name: 'deleteNote', variables: { noteId } },
      { name: 'dismissGeneratedReply', variables: { generatedReplyId: 'gr_2' } },
      // Nothing for the reply: the customer has it.
      { name: 'createNote', variables: expect.objectContaining({ markdown: '**u_julian**: note three' }) },
    ])
  })

  it('joins a board thread to a Plain thread named by its ref, and never opens one in a workspace', async () => {
    const test = await setup(mirror('cases'))
    const root = (await test.julian('POST', '/messages', { channel: 'cases', text: 'tracking this here' })).body.message as View
    expect((await test.julian('POST', `/messages/${root.id}/sync`, { target: `plain:${WORKSPACE}` })).status).toBe(400)
    expect((await test.julian('POST', `/messages/${root.id}/sync`, { target: 'plain:T-812' })).status).toBe(200)
    await reply(test, root, 'said after the join')
    await vi.waitFor(() => expect(api.writes()).toHaveLength(1))
    expect(api.writes()[0]).toMatchObject({ name: 'createNote', variables: { threadId: THREAD, markdown: '**u_julian**: said after the join' } })
  })
})

describe('reading Plain on demand (vb sources <key> read)', () => {
  const source = (test: Awaited<ReturnType<typeof setup>>, target: string, query = '') => test.julian('GET', `/sources/plain/read?target=${encodeURIComponent(target)}${query}`)

  it('reads a thread by its ref: what it is, then what was said in it, with a link to each file', async () => {
    const test = await setup()
    const { status, body } = await source(test, 'T-812')
    expect(status).toBe(200)
    expect(body).toMatchObject({ channel: WORKSPACE, thread: THREAD, more: false })
    expect(body.messages.map((message: { author: string; text: string; files: unknown[] }) => [message.author, message.text, message.files])).toEqual([
      ['Peter Santos', `T-812: Unable to tail logs\ntodo · normal · enterprise · Billing · Refund request\n${URL_OF_THREAD}`, []],
      ['Peter Santos', 'I am **unable** to tail the logs.', [{ name: 'logs.txt', url: 'https://files.plain.test/att_1' }]],
      // A status change says nothing, so it isn't a message; an entry Plain writes out for a reader is.
      ['Ada Lovelace', 'Looks like a **rate limit**.', []],
      ['Triage Bot', 'Deployment dpl_1 failed', []],
    ])
    // Nothing was synced: the board has no thread for it.
    expect(await test.read()).toEqual([])
  })

  it('pages through a long thread, and reads one by its link', async () => {
    const test = await setup()
    const first = (await source(test, URL_OF_THREAD, '&limit=2')).body
    expect(first.messages.map((message: { id: string }) => message.id)).toEqual([THREAD, 't_email'])
    expect(first).toMatchObject({ more: true, next: '2' })
    const rest = (await source(test, THREAD, `&limit=2&after=${first.next}`)).body
    expect(rest.messages.map((message: { id: string }) => message.id)).toEqual(['t_note', 't_event'])
    expect(rest).toMatchObject({ more: false, next: null })
  })

  it('shows a message that is only its files', async () => {
    const test = await setup()
    api.entries.push({ id: 't_files', timestamp: { iso8601: '2026-12-01T10:07:00.000Z' }, llmText: null, actor: { __typename: 'CustomerActor', customerId: peter.id }, entry: { __typename: 'ChatEntry', chat: null, attachments: [{ id: 'att_2', fileName: 'screenshot.png' }] } })
    const { messages } = (await source(test, THREAD)).body as { messages: { id: string; text: string; files: unknown[] }[] }
    expect(messages.at(-1)).toMatchObject({ id: 't_files', text: '', files: [{ name: 'screenshot.png', url: 'https://files.plain.test/att_2' }] })
  })

  it("says so when Plain has no such thread, or the target doesn't name one", async () => {
    const test = await setup()
    expect((await source(test, 'T-999')).body.error.code).toBe('channel_not_found')
    expect((await source(test, 'billing')).body.error.code).toBe('invalid_target')
  })
})

describe('a mode is the platform\'s own', () => {
  it('only typechecks on a platform that has one', () => {
    // Slack posts one way: its `deliver` takes no mode.
    slack({ adapter: fakePlatform('slack').adapter }, async (sync) => {
      // @ts-expect-error -- `mode` is `never` off Plain
      if (sync.direction === 'out') await sync.deliver({ mode: 'reply' })
    })
    plain({ secret: SECRET, apiKey: 'plainApiKey_test' }, async (sync) => {
      // @ts-expect-error -- Plain has no such way to post
      if (sync.direction === 'out') await sync.deliver({ mode: 'broadcast' })
    })
  })

  it('finds the board thread a Plain link names', async () => {
    const test = await setup()
    const root = await test.opened()
    const { body } = await test.julian('GET', `/links?url=${encodeURIComponent(URL_OF_THREAD)}`)
    expect(body.message.id).toBe(root.id)
  })
})
