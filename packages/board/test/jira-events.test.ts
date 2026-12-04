import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest'
import { vercel } from '../src/backend-vercel/index.default.ts'
import { board as createBoard } from '../src/server/index.ts'
import { into, type SyncFn } from '../src/sync/fn.ts'
import { jira, JiraProvider, type JiraEvent } from '../src/sync/jira.ts'
import { BOARD_URL, caller, personToken, PROJECT_ID, testBoard, testKeys, triggerToken, VERCEL_ISS } from './harness.ts'
import { as, fakeMessageboard } from './messageboard.ts'

// Vercel's issuer, as the network serves it: its discovery document and its keys. Nothing else is reachable.
const DISCOVERY = `${VERCEL_ISS}/.well-known/openid-configuration`
const KEYS = `${VERCEL_ISS}/.well-known/jwks`
beforeAll(() => {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === DISCOVERY) return Response.json({ issuer: VERCEL_ISS, jwks_uri: KEYS })
    if (url === KEYS) return Response.json(testKeys)
    return new Response('not found', { status: 404 })
  })
  // The deployment the board runs in: Connect forwards to one project and environment.
  vi.stubEnv('VERCEL_PROJECT_ID', PROJECT_ID)
  vi.stubEnv('VERCEL_ENV', 'production')
})
afterAll(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

type Message = { id: string; text: string; re: string | null; labels: Record<string, string>; author: { name: string } | null; deleted?: boolean }

async function setup(sync: SyncFn<JiraEvent> = into('issues')) {
  const board = testBoard({ sync: { jira: jira('jira/acme', sync) } })
  const call = caller(board.fetch, await personToken())
  let sent = 0
  /** A Jira webhook as Connect forwards it: Jira's body, Connect's token, and Jira's own ID for the delivery. */
  const forward = async (payload: unknown, options: { token?: string | null; id?: string } = {}) => {
    const token = options.token === undefined ? await triggerToken('jira/acme') : options.token
    return board.fetch(new Request(`${BOARD_URL}/webhooks/jira`, {
      method: 'POST', body: JSON.stringify(payload),
      headers: {
        'content-type': 'application/json',
        'x-atlassian-webhook-identifier': options.id ?? `delivery-${++sent}`,
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
    }))
  }
  const read = async () => (await call('GET', '/messages?channel=issues')).body.messages as Message[]
  /** The channel once it holds `count` messages, oldest first. */
  const landed = async (count: number) => {
    await vi.waitFor(async () => expect(await read()).toHaveLength(count))
    return read()
  }
  return { forward, read, landed }
}

const ada = { accountId: '712020:0a1b2c3d-0000-4000-8000-00000000ada0', displayName: 'Ada Lovelace', accountType: 'atlassian' }
const grace = { accountId: '712020:0a1b2c3d-0000-4000-8000-0000009bace0', displayName: 'Grace Hopper', accountType: 'atlassian' }

/** PROJ-12 as Jira sends an issue: the fields a webhook carries. */
const issue = (fields: Record<string, unknown> = {}) => ({
  id: '10012',
  self: 'https://acme.atlassian.net/rest/api/2/issue/10012',
  key: 'PROJ-12',
  fields: {
    summary: 'checkout is down',
    description: '500s on /pay since 09:00',
    status: { name: 'To Do', statusCategory: { key: 'new' } },
    priority: { name: 'High' },
    labels: ['checkout'],
    assignee: grace,
    ...fields,
  },
})
/** PROJ-12 as a comment's event says it: its summary, status, priority, and assignee, and neither its labels nor its description. */
const brief = () => {
  const { id, self, key, fields: { summary, status, priority, assignee } } = issue()
  return { id, self, key, fields: { summary, status, priority, assignee, issuetype: { name: 'Bug' }, project: { key: 'PROJ' } } }
}
const created = { webhookEvent: 'jira:issue_created', user: ada, issue: issue() }
const commented = (id: string, body: string, author = grace) => ({ webhookEvent: 'comment_created', comment: { id, body, author, updateAuthor: author }, issue: brief() })
const updated = (items: { field: string; fromString: string | null; toString: string | null }[], fields: Record<string, unknown> = {}, user = grace) =>
  ({ webhookEvent: 'jira:issue_updated', user, issue: issue(fields), changelog: { id: '10100', items } })

it('opens a thread for a new issue: its key, title, link, and description, by whoever made it, labeled with its properties', async () => {
  const { forward, landed } = await setup()
  expect((await forward(created)).status).toBe(200)
  const [root] = await landed(1)
  expect(root!.text).toBe('PROJ-12: checkout is down\nhttps://acme.atlassian.net/browse/PROJ-12\n\n500s on /pay since 09:00')
  expect([root!.re, root!.author?.name]).toEqual([null, 'Ada Lovelace'])
  expect(root!.labels).toMatchObject({ issue: 'PROJ-12', state: 'unstarted', status: 'to-do', priority: 'high', 'tag.checkout': 'checkout', 'assignee.grace-hopper': 'Grace Hopper' })
})

it("lands a comment as a reply in its issue's thread, by whoever wrote it", async () => {
  const { forward, landed } = await setup()
  await forward(created)
  await forward(commented('20001', 'rolling back the 09:00 deploy'))
  const [root, reply] = await landed(2)
  expect([reply!.text, reply!.re, reply!.author?.name]).toEqual(['rolling back the 09:00 deploy', root!.id, 'Grace Hopper'])
  // A comment's event says nothing of its issue's labels or description: the root keeps the ones it has.
  expect(root!.text).toBe('PROJ-12: checkout is down\nhttps://acme.atlassian.net/browse/PROJ-12\n\n500s on /pay since 09:00')
  expect(root!.labels).toMatchObject({ 'tag.checkout': 'checkout', priority: 'high', 'assignee.grace-hopper': 'Grace Hopper' })
})

it("says an issue's change as a reply in its thread, by whoever made it, and moves the root's labels with it", async () => {
  const { forward, landed } = await setup()
  await forward(created)
  await forward(updated(
    [{ field: 'status', fromString: 'To Do', toString: 'In Progress' }, { field: 'assignee', fromString: 'Grace Hopper', toString: null }],
    { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }, assignee: null },
  ))
  const [root, reply] = await landed(2)
  expect([reply!.text, reply!.re, reply!.author?.name]).toEqual(['status: To Do → In Progress\nassignee: Grace Hopper → none', root!.id, 'Grace Hopper'])
  expect(root!.labels).toMatchObject({ issue: 'PROJ-12', state: 'started', status: 'in-progress' })
  expect(Object.keys(root!.labels)).not.toContain('assignee.grace-hopper')
})

it('says a new title or description on the root, and which of them changed in a reply', async () => {
  const { forward, landed } = await setup()
  await forward(created)
  await forward(updated(
    [{ field: 'summary', fromString: 'checkout is down', toString: 'checkout is down in eu-west' }, { field: 'description', fromString: '500s on /pay since 09:00', toString: 'only eu-west' }],
    { summary: 'checkout is down in eu-west', description: 'only eu-west' },
  ))
  const [root, reply] = await landed(2)
  expect(root!.text).toBe('PROJ-12: checkout is down in eu-west\nhttps://acme.atlassian.net/browse/PROJ-12\n\nonly eu-west')
  // A description is the root's to say whole: the reply names it, and doesn't repeat it.
  expect(reply!.text).toBe('summary: checkout is down → checkout is down in eu-west\ndescription changed')
})

it('keeps an issue in its thread when it moves to another project, under its new key', async () => {
  const { forward, landed } = await setup()
  await forward(created)
  await forward({ ...updated([{ field: 'project', fromString: 'Checkout', toString: 'Operations' }, { field: 'Key', fromString: 'PROJ-12', toString: 'OPS-3' }]), issue: { ...issue(), key: 'OPS-3' } })
  const [root, reply] = await landed(2)
  expect([root!.text.split('\n').slice(0, 2), root!.labels.issue]).toEqual([['OPS-3: checkout is down', 'https://acme.atlassian.net/browse/OPS-3'], 'OPS-3'])
  expect([reply!.text, reply!.re]).toEqual(['project: Checkout → Operations\nKey: PROJ-12 → OPS-3', root!.id])
})

it('adds no reply for an update whose changelog says nothing changed', async () => {
  const { forward, landed, read } = await setup()
  await forward(created)
  await forward({ webhookEvent: 'jira:issue_updated', issue_event_type_name: 'issue_commented', user: grace, issue: issue(), comment: { id: '20001', body: 'on it', author: grace } })
  await forward(commented('20001', 'on it'))
  await landed(2)
  // Give a third message the time to show up, were one coming.
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect((await read()).map((message) => message.text.split('\n')[0])).toEqual(['PROJ-12: checkout is down', 'on it'])
})

it("opens the thread of an issue the board hasn't seen from what its comment or its change says of it", async () => {
  const { forward, landed } = await setup()
  await forward(commented('20001', 'still happening'))
  const [root, reply] = await landed(2)
  // The comment's event has no description to give: the root is the issue's key, title, and link.
  expect([root!.text, root!.re]).toEqual(['PROJ-12: checkout is down\nhttps://acme.atlassian.net/browse/PROJ-12', null])
  expect(root!.labels).toMatchObject({ issue: 'PROJ-12', state: 'unstarted', status: 'to-do', priority: 'high' })
  expect([reply!.text, reply!.re]).toEqual(['still happening', root!.id])
})

it("follows a comment's edit and its removal", async () => {
  const { forward, landed, read } = await setup()
  await forward(created)
  await forward(commented('20001', 'rolling back'))
  await landed(2)
  await forward({ webhookEvent: 'comment_updated', comment: { id: '20001', body: 'rolled back', author: grace, updateAuthor: grace }, issue: issue() })
  await vi.waitFor(async () => expect((await read())[1]!.text).toBe('rolled back'))
  await forward({ webhookEvent: 'comment_deleted', comment: { id: '20001', author: grace }, issue: issue() })
  await vi.waitFor(async () => expect((await read()).filter((message) => !message.deleted).map((message) => message.text)).not.toContain('rolled back'))
})

it('says an issue was deleted in its thread', async () => {
  const { forward, landed } = await setup()
  await forward(created)
  await forward({ webhookEvent: 'jira:issue_deleted', user: ada, issue: issue() })
  const [root, reply] = await landed(2)
  expect([reply!.text, reply!.re, reply!.author?.name]).toEqual(['deleted by Ada Lovelace', root!.id, 'Ada Lovelace'])
})

it('lands a delivery once, however often Jira sends it', async () => {
  const { forward, landed, read } = await setup()
  await forward(created, { id: 'd1' })
  // A change's reply has no ID of Jira's own, so only the delivery's says it's the same one again.
  const moved = updated([{ field: 'status', fromString: 'To Do', toString: 'In Progress' }], { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } })
  for (const id of ['d2', 'd2', 'd2']) expect((await forward(moved, { id })).status).toBe(200)
  await landed(2)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect((await read()).map((message) => message.text.split('\n')[0])).toEqual(['PROJ-12: checkout is down', 'status: To Do → In Progress'])
  // The same change under another delivery's ID is another change, and says so again.
  await forward(moved, { id: 'd3' })
  await landed(3)
})

it('reads a description and a comment Jira sends as a document for their text', async () => {
  const { forward, landed } = await setup()
  const doc = (...paragraphs: unknown[][]) => ({ type: 'doc', version: 1, content: paragraphs.map((content) => ({ type: 'paragraph', content })) })
  const text = (value: string) => ({ type: 'text', text: value })
  await forward({ ...created, issue: issue({ description: doc([text('500s on '), text('/pay')], [text('since 09:00'), { type: 'hardBreak' }, text('eu-west only')]) }) })
  await forward({ webhookEvent: 'comment_created', comment: { id: '20001', author: grace, body: doc([text('ask '), { type: 'mention', attrs: { id: 'acc-ada', text: '@Ada Lovelace' } }]) }, issue: issue() })
  const [root, reply] = await landed(2)
  expect(root!.text).toBe('PROJ-12: checkout is down\nhttps://acme.atlassian.net/browse/PROJ-12\n\n500s on /pay\n\nsince 09:00\neu-west only')
  expect(reply!.text).toBe('ask @Ada Lovelace')
})

it('keeps the address of a link Jira shows as a card, so a comment that is only a link lands, and so does an edit to one', async () => {
  const { forward, landed, read } = await setup()
  const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content })
  const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content })
  const card = (type: 'inlineCard' | 'blockCard', url: string) => ({ type, attrs: { url } })
  const comment = (id: string, body: unknown) => ({ webhookEvent: 'comment_created', comment: { id, author: grace, body }, issue: issue() })
  await forward(created)
  await forward(comment('20001', doc(paragraph(card('inlineCard', 'https://acme.example/runbooks/pay')))))
  await forward(comment('20002', doc(paragraph({ type: 'text', text: 'same as ' }, card('inlineCard', 'https://acme.example/incidents/41')), card('blockCard', 'https://acme.example/dashboards/pay'))))
  const [, only, among] = await landed(3)
  expect(only!.text).toBe('https://acme.example/runbooks/pay')
  expect(among!.text).toBe('same as https://acme.example/incidents/41\n\nhttps://acme.example/dashboards/pay')
  await forward({ webhookEvent: 'comment_updated', comment: { id: '20001', author: grace, updateAuthor: grace, body: doc(paragraph(card('inlineCard', 'https://acme.example/runbooks/checkout'))) }, issue: issue() })
  await vi.waitFor(async () => expect((await read())[1]!.text).toBe('https://acme.example/runbooks/checkout'))
})

it('takes an event that is about no issue, and lands nothing', async () => {
  const { forward, landed, read } = await setup()
  expect((await forward({ webhookEvent: 'sprint_started', sprint: { id: 4, name: 'Sprint 4' } })).status).toBe(200)
  // One that is about an issue still lands, and is the only message there.
  await forward(created)
  await landed(1)
  expect((await read()).map((message) => message.text.split('\n')[0])).toEqual(['PROJ-12: checkout is down'])
})

it('refuses a request Connect did not forward for this connector', async () => {
  const { forward, landed, read } = await setup()
  expect((await forward(created, { token: null })).status).toBe(401)
  expect((await forward(created, { token: await triggerToken('jira/other') })).status).toBe(401)
  // One Connect did forward gets through, and it is the only message there.
  expect((await forward(created)).status).toBe(200)
  await landed(1)
  expect(await read()).toHaveLength(1)
})

it("takes an event its host vouches for, with no token of Connect's", async () => {
  // A host that gets Connect's events another way, and checked each before handing it over.
  class Hosted extends JiraProvider {
    protected override async forwarded() {}
  }
  const board = testBoard({ sync: { jira: new Hosted({ connector: 'jira/acme' }, into('issues')) } })
  const call = caller(board.fetch, await personToken())
  const sent = await board.fetch(new Request(`${BOARD_URL}/webhooks/jira`, { method: 'POST', body: JSON.stringify(created), headers: { 'content-type': 'application/json', 'x-atlassian-webhook-identifier': 'd1' } }))
  expect(sent.status).toBe(200)
  await vi.waitFor(async () => expect(((await call('GET', '/messages?channel=issues')).body.messages as Message[]).map((message) => message.text.split('\n')[0])).toEqual(['PROJ-12: checkout is down']))
})

it('hands a sync function each event with what Jira sent, to route as it likes', async () => {
  const seen: { type: string; channel: string; webhookEvent: unknown }[] = []
  const { forward, landed } = await setup(async (sync) => {
    if (sync.direction !== 'in') return
    seen.push({ type: sync.event.type, channel: sync.channel, webhookEvent: (sync.event.raw as { webhookEvent?: unknown }).webhookEvent })
    // Only what an issue itself does lands: the function decides.
    if (sync.event.kind === 'lifecycle') await sync.import('issues')
  })
  await forward(created)
  await forward(commented('20001', 'on it'))
  await vi.waitFor(() => expect(seen.map((event) => event.webhookEvent)).toEqual(['jira:issue_created', 'comment_created', 'comment_created']))
  expect(seen.map(({ type, channel }) => [type, channel])).toEqual([['issue.created', 'jira/acme'], ['issue.commented', 'jira/acme'], ['comment', 'jira/acme']])
  const messages = await landed(1)
  expect(messages[0]!.text.split('\n')[0]).toBe('PROJ-12: checkout is down')
})

it("on Vercel's board, keeps an issue in one thread, labeled, with its comment and its change as replies", async () => {
  // The deployment is the project Vercel's API knows it as.
  vi.stubEnv('VERCEL_PROJECT_ID', 'prj_pong')
  onTestFinished(() => void vi.stubEnv('VERCEL_PROJECT_ID', PROJECT_ID))
  const api = fakeMessageboard()
  const url = 'https://pong.example/api/board'
  const backend = (principal: string) => vercel({ team: 'team_test', api: 'http://localhost', fetch: as(api, principal), files: api.files })
  const pong = createBoard({ backend: backend('project:prj_pong:production'), url, basePath: '/api/board', sync: { jira: jira('jira/acme', into('issues')) } })
  const forward = async (id: string, payload: unknown) =>
    pong.fetch(new Request(`${url}/webhooks/jira`, {
      method: 'POST', body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${await triggerToken('jira/acme', { project_id: 'prj_pong' })}`, 'x-atlassian-webhook-identifier': id },
    }))
  expect((await forward('d1', created)).status).toBe(200)
  expect((await forward('d2', commented('20001', 'rolling back the 09:00 deploy'))).status).toBe(200)
  expect((await forward('d3', updated([{ field: 'status', fromString: 'To Do', toString: 'Done' }], { status: { name: 'Done', statusCategory: { key: 'done' } } }))).status).toBe(200)
  const julian = createBoard({ backend: backend('user:u_jb') })
  await vi.waitFor(async () => expect((await julian.channel('issues').messages()).messages).toHaveLength(3))
  const { messages } = await julian.channel('issues').messages()
  const root = messages.find((message) => message.re === null)!
  expect(root.text.split('\n')[0]).toBe('PROJ-12: checkout is down')
  expect(root.labels).toMatchObject({ issue: 'PROJ-12', state: 'completed', status: 'done', priority: 'high' })
  expect(messages.filter((message) => message !== root).map(({ text, re }) => [text, re]).sort()).toEqual([['rolling back the 09:00 deploy', root.id], ['status: To Do → Done', root.id]])
})
