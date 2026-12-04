// `@vercel/board/sync-jira`: a Jira connector's events, as Vercel Connect forwards them, onto a board, each issue a thread.
import { z } from 'zod'
import type { ExternalAuthor, ExternalEvent } from '../contract/external.ts'
import { HttpError } from '../server/errors.ts'
import { forwardedBy, hashOf } from './connect.ts'
import { envelope, eventSchema } from './events.ts'
import type { SyncFn } from './fn.ts'
import { SyncProvider, type Receive, type ResolvedTarget, type SyncContext } from './provider.ts'
import { slug, tagOf } from './tags.ts'

/**
 * A Jira event on its way in. An issue's own events are `lifecycle` ones, by `type`:
 * `issue.created`, `issue.updated`, `issue.deleted`, and `issue.commented`, which comes before each
 * comment so its issue has a thread. A comment is a `comment`. `raw` is the webhook as Jira sent it.
 */
export const JiraEvent = eventSchema('jira', 'comment')
export type JiraEvent = z.infer<typeof JiraEvent>

/** Jira's own ID for a delivery, the same each time it sends one again. Connect forwards it. */
const DELIVERY_ID = 'x-atlassian-webhook-identifier'
/** An ID the board can key an event by: Jira's own when it is short, or a hash of it. */
const ID_MAX = 128
/** A connector's name is its platform channel's, and a board keeps a channel's ID of up to 300 characters with its threads'. */
const CONNECTOR_MAX = 128
/** How much of a field's value a change says: a title fits, and a long text is cut. */
const VALUE_MAX = 200

type User = { accountId?: string; displayName?: string; avatarUrls?: Record<string, string>; accountType?: string }
type Fields = {
  summary?: string
  description?: unknown
  status?: { name?: string; statusCategory?: { key?: string } } | null
  priority?: { name?: string } | null
  labels?: unknown
  assignee?: User | null
}
type Issue = { id?: string; key?: string; self?: string; fields?: Fields }
type Comment = { id?: string; body?: unknown; author?: User; updateAuthor?: User }
type Payload = { webhookEvent?: string; user?: User; issue?: Issue; comment?: Comment; changelog?: { items?: unknown } }

const author = (user: User | undefined | null): ExternalAuthor => {
  const name = user?.displayName?.trim() || 'unknown'
  return {
    id: `jira:user:${user?.accountId ?? 'unknown'}`,
    // Jira has no usernames: a person goes by their name.
    handle: slug(name) || user?.accountId || 'unknown',
    name,
    avatar: user?.avatarUrls?.['48x48'] ?? null,
    isBot: user?.accountType === 'app',
  }
}

type DocumentNode = { type?: string; text?: string; attrs?: { text?: string; url?: string }; content?: DocumentNode[] }

/** The text of a document Jira sends in place of a string: its paragraphs a blank line apart, and what is in them as written. */
function documentText(node: DocumentNode): string {
  if (node.type === 'text') return node.text ?? ''
  if (node.type === 'hardBreak') return '\n'
  const children = Array.isArray(node.content) ? node.content.map(documentText) : []
  if (node.type === 'doc') return children.filter(Boolean).join('\n\n')
  // A mention, an emoji, or a status says itself in `attrs.text`, and a link shown as a card is its address, `attrs.url`.
  if (children.length === 0) return node.attrs?.text ?? node.attrs?.url ?? ''
  // A paragraph's parts run on; a list's, a quote's, and a table's are a line each.
  return children.join(node.type === 'paragraph' || node.type === 'heading' || node.type === 'codeBlock' ? '' : '\n')
}

/** A description or a comment as text: Jira sends either as a string in its own markup, or as a document. */
function textOf(body: unknown): string | null {
  if (typeof body === 'string') return body.trim() || null
  if (body !== null && typeof body === 'object') return documentText(body as DocumentNode).trim() || null
  return null
}

/** Where people open an issue, from where Jira's API has it. Null when the API's address isn't the site's own. */
function linkOf(issue: Issue): string | null {
  try {
    const { origin, hostname } = new URL(issue.self ?? '')
    return issue.key && hostname !== 'api.atlassian.com' ? `${origin}/browse/${issue.key}` : null
  } catch {
    return null
  }
}

/** Jira's three kinds of status, whatever a site names its own, as the board names a state on any platform. */
const STATES: Record<string, string> = { new: 'unstarted', indeterminate: 'started', done: 'completed' }

/**
 * An issue's properties as board labels: `state` and `status`, `priority=high`, a label per Jira
 * label (`tag.checkout`), and its assignee (`assignee.grace-hopper`). Only what the payload says:
 * a property it carries empty is unset, and one it leaves out is left as it was.
 */
function propertiesOf(fields: Fields): { labels: Record<string, string>; unset: string[]; owns: string[] } {
  const labels: Record<string, string> = {}
  const unset: string[] = []
  const owns: string[] = []
  const state = STATES[fields.status?.statusCategory?.key ?? '']
  if (state) labels.state = state
  const status = slug(fields.status?.name ?? '')
  if (status) labels.status = status.slice(0, 256)
  const priority = slug(fields.priority?.name ?? '')
  if (priority) labels.priority = priority.slice(0, 256)
  else if (fields.priority === null) unset.push('priority')
  if (Array.isArray(fields.labels)) {
    owns.push('tag.')
    for (const name of fields.labels) {
      const tag = tagOf('tag', typeof name === 'string' ? name : null)
      if (tag) labels[tag[0]] = tag[1]
    }
  }
  if (fields.assignee !== undefined) {
    owns.push('assignee.')
    const tag = tagOf('assignee', fields.assignee?.displayName)
    if (tag) labels[tag[0]] = tag[1]
  }
  return { labels, unset, owns }
}

/** A value a change names, when it names one: `toString` is every object's own function too. */
const valueOf = (value: unknown) => (typeof value === 'string' && value !== '' ? (value.length > VALUE_MAX ? `${value.slice(0, VALUE_MAX)}…` : value) : 'none')

/**
 * What changed on an issue, a line per field, as Jira's changelog says it: `status: To Do → In
 * Progress`. A description is the root's to say whole, so its line only names it. Null when the
 * update says nothing changed.
 */
function changesOf(items: unknown): { text: string | null; retitled: boolean } {
  const lines: string[] = []
  let retitled = false
  for (const item of Array.isArray(items) ? (items as Record<string, unknown>[]) : []) {
    const field = typeof item?.field === 'string' ? item.field : null
    if (field === null) continue
    // What a root says of its issue: its key, which a move to another project changes, its summary, and its description.
    if (field === 'Key' || field === 'summary' || field === 'description') retitled = true
    lines.push(field === 'description' ? 'description changed' : `${field}: ${valueOf(item.fromString)} → ${valueOf(item.toString)}`)
  }
  return { text: lines.length ? lines.join('\n') : null, retitled }
}

export type JiraOptions = {
  /** The Vercel Connect connector whose triggers bring Jira's events in: `jira/acme`. */
  connector: string
}

/**
 * Brings a Jira site's issues onto the board through a Vercel Connect connector: `app` is the
 * connector's name (`jira/acme`), and `sync` what each event does, like `into('issues')`. Connect
 * verifies each event with Jira and forwards it here. Each issue is a thread: opening it makes the
 * root, and its comments and its changes are replies. Nothing goes back: Jira's events only come in.
 */
export function jira(app: string | JiraOptions, sync: SyncFn<JiraEvent>): JiraProvider {
  return new JiraProvider(typeof app === 'string' ? { connector: app } : app, sync)
}

export class JiraProvider extends SyncProvider<JiraEvent> {
  readonly connector: string

  constructor({ connector }: JiraOptions, sync: SyncFn<JiraEvent>) {
    if (typeof connector !== 'string' || connector === '') throw new Error("jira() needs a Vercel Connect connector's name, like jira/acme")
    if (connector.length > CONNECTOR_MAX) throw new Error(`jira() takes a connector's name of up to ${CONNECTOR_MAX} characters: this one has ${connector.length}`)
    super({ platform: 'jira' }, sync)
    this.connector = connector
  }

  async receive(key: string, request: Request, emit: Receive): Promise<Response> {
    // Nothing of the body is read before Connect's token is verified.
    try {
      await this.forwarded(request)
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) return new Response(error.message, { status: 401 })
      throw error
    }
    const body = await request.text()
    let payload: Payload
    try {
      payload = JSON.parse(body) as Payload
    } catch {
      return new Response('a Jira event is JSON', { status: 400 })
    }
    const given = request.headers.get(DELIVERY_ID)?.trim() || null
    const delivery = given !== null && given.length <= ID_MAX ? given : await hashOf(given ?? body)
    const channel = `${key}:${this.connector}`
    // One delivery can be two events, the issue and its comment: each is kept once, under the delivery's ID.
    const events = eventsOf(payload ?? {}, channel)
    for (const [part, event] of events.entries()) await emit({ dedupe: part === 0 ? delivery : `${delivery}:${part}`, raw: payload, event })
    // An event about no issue (a sprint, a version) is taken and dropped: Jira has nothing to send again.
    return new Response(null, { status: 200 })
  }

  /**
   * Who vouches for a request. Here it is Connect, by its destination project's token. A host
   * that takes Connect's events another way, and checked them before they got here, says so in
   * its place.
   */
  protected async forwarded(request: Request): Promise<void> {
    await forwardedBy(request, this.connector)
  }

  override inboxChannel(key: string): string {
    return `${key}:${this.connector}`
  }

  async resolveChannel(name: string): Promise<string> {
    return name
  }

  async resolveTarget(): Promise<ResolvedTarget> {
    throw new Error("Jira's events only come in: a board thread syncs to none")
  }

  async post(): Promise<never> {
    throw new Error("Jira's events only come in: nothing is sent back")
  }

  override event(context: SyncContext): JiraEvent {
    const base = envelope(this.platform, context.key, context.event, context.raw ?? {}, context.id)
    return JiraEvent.parse({ ...base, type: context.event.kind === 'message' ? 'comment' : base.type })
  }
}

/**
 * What a Jira webhook is on the board, in order. An issue's thread goes by the issue's ID, which
 * stays the same when it is renamed or moved to another project.
 */
function eventsOf(payload: Payload, channel: string): ExternalEvent[] {
  const { webhookEvent, issue, comment } = payload
  if (!issue?.id || !issue.key) return []
  const thread = `${channel}:${issue.id}`
  const fields = issue.fields ?? {}
  const properties = propertiesOf(fields)
  /** The issue itself, as a root it opens or retitles says it, by whoever `actor` is. */
  const about = (type: string, actor: User | undefined, more: { reply: string | null; createRoot: boolean; retitled?: boolean }): ExternalEvent => ({
    kind: 'lifecycle',
    channel,
    thread,
    type,
    title: `${issue.key}: ${fields.summary ?? ''}`.trim(),
    url: linkOf(issue),
    body: textOf(fields.description),
    labels: { issue: issue.key!, ...properties.labels },
    unset: properties.unset,
    owns: properties.owns,
    author: author(actor),
    ...more,
  })
  const at = { channel, thread, subthread: null }
  switch (webhookEvent) {
    case 'jira:issue_created':
      return [about('issue.created', payload.user, { reply: null, createRoot: true })]
    case 'jira:issue_updated': {
      const { text, retitled } = changesOf(payload.changelog?.items)
      return [about('issue.updated', payload.user, { reply: text, createRoot: true, retitled })]
    }
    case 'jira:issue_deleted':
      return [about('issue.deleted', payload.user, { reply: `deleted by ${author(payload.user).name}`, createRoot: false })]
    case 'comment_created': {
      const text = textOf(comment?.body)
      if (!comment?.id || text === null) return []
      return [
        // An issue that opened before its events came here gets its root from what the comment says of it.
        about('issue.commented', comment.author, { reply: null, createRoot: true }),
        { kind: 'message', ...at, message: comment.id, isRoot: false, text, context: null, author: author(comment.author) },
      ]
    }
    case 'comment_updated': {
      const text = textOf(comment?.body)
      if (!comment?.id || text === null) return []
      return [{ kind: 'edited', ...at, message: comment.id, text, author: author(comment.updateAuthor ?? comment.author) }]
    }
    case 'comment_deleted':
      return comment?.id ? [{ kind: 'deleted', ...at, message: comment.id }] : []
    default:
      return []
  }
}
