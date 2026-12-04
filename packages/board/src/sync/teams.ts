import { createHash } from 'node:crypto'
import { createTeamsAdapter, decodeThreadId, encodeThreadId } from '@chat-adapter/teams'
import { connectTeamsAdapter } from '@vercel/connect/chat'
import type { Adapter, Author as ChatAuthor, Message as ChatMessage } from 'chat'
import { z } from 'zod'
import type { ExternalAuthor } from '../contract/external.ts'
import { ChatSyncProvider, type ChatInput } from './chat-provider.ts'
import { envelope, eventSchema } from './events.ts'
import type { SyncFn } from './fn.ts'
import { UnreadableError, type ProviderDelivery, type ProviderPost, type ReceivedEvent, type ResolvedTarget, type SyncContext } from './provider.ts'

export { channels } from './fn.ts'

export const TeamsEvent = eventSchema('teams', 'message')
export type TeamsEvent = z.infer<typeof TeamsEvent>

/** Where Bot Framework takes a bot's messages for any tenant in Microsoft's public cloud. */
export const TEAMS_SERVICE_URL = 'https://smba.trafficmanager.net/teams/'

export type TeamsOptions = {
  /**
   * A Vercel Connect connector (`'microsoft-teams/acme'`) holding a Teams bot: board builds the
   * Chat SDK adapter from it. Or your own adapter from `createTeamsAdapter`.
   */
  adapter: Adapter | string
  /**
   * The Bot Framework endpoint the board posts to. Microsoft's public cloud unless given; a
   * sovereign cloud's (GCC, GCC High, DoD) for a bot there.
   */
  serviceUrl?: string
}

/**
 * Syncs Microsoft Teams with the board: `app` is a Vercel Connect connector
 * (`'microsoft-teams/acme'`) or the options, and `sync` is what each event does, both ways, like
 * `channels({ '19:abc@thread.tacv2': 'dev' })`. Each post in a channel is a thread: its replies
 * are the thread's, and a board root in a mirrored channel starts a post. Add the app to each
 * team whose channels it syncs.
 */
export function teams(app: string | TeamsOptions, sync: SyncFn<TeamsEvent>): TeamsProvider {
  return new TeamsProvider(typeof app === 'string' ? { adapter: app } : app, sync)
}

/**
 * A conversation in a team, or a group chat: `19:<id>@thread.tacv2`, `@thread.skype` for older
 * channels, `@thread.v2` for chats. A post in a channel adds `;messageid=<root>`.
 */
const CONVERSATION = /^19:([^:;]+@[^:;]+)(?:;messageid=(\d+))?$/i
/** A channel, whose posts are threads of their own; a chat is one conversation. */
const isChannel = (native: string) => /@thread\.(?:tacv2|skype)$/i.test(native)

/**
 * A Teams conversation ID as the board's own: `abc@thread.tacv2` for a channel or a chat, and
 * `abc@thread.tacv2:<root>` for a post in a channel, as Slack's are `C0123:<ts>`. Anything else
 * (a bot's 1:1 chat, `a:…`) stays as Teams has it.
 */
function nativeOf(conversation: string): string {
  const match = CONVERSATION.exec(conversation)
  if (!match) return conversation
  return match[2] ? `${match[1]}:${match[2]}` : match[1]!
}

/** The board's ID for a channel, a chat, or a post as Teams' conversation ID. */
function conversationOf(native: string): string {
  if (!native.includes('@')) return native
  const at = native.lastIndexOf(':')
  return at === -1 ? `19:${native}` : `19:${native.slice(0, at)};messageid=${native.slice(at + 1)}`
}

/** The channel or chat a native ID is in. */
const channelOf = (native: string) => (native.includes('@') ? native.replace(/:\d+$/, '') : native)

const TEAMS_HOST = /(?:^|\.)teams\.(?:microsoft\.com|cloud\.microsoft|microsoft\.us)$/i

/** A Teams link's channel or chat (`/l/channel/<id>/…`, `/l/chat/<id>/…`, `/l/message/<id>/…`) and what follows it. */
function linkOf(text: string): { kind: string; channel: string; rest: string[]; params: URLSearchParams } | null {
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (!TEAMS_HOST.test(url.hostname)) return null
  const [, l, kind, id, ...rest] = url.pathname.split('/')
  if (l !== 'l' || !kind || !id) return null
  let conversation: string
  let after: string[]
  try {
    conversation = decodeURIComponent(id)
    after = rest.map(decodeURIComponent)
  } catch {
    // A pasted link cut short, or a `%` that isn't an escape: not a link board can read.
    return null
  }
  if (!CONVERSATION.test(conversation)) return null
  return { kind, channel: channelOf(nativeOf(conversation)), rest: after, params: url.searchParams }
}

/** A channel or chat as the board names it, from its ID with or without `19:`, or its link. */
function channelFrom(key: string): string | null {
  const text = key.trim()
  const linked = linkOf(text)
  if (linked) return linked.channel
  const native = nativeOf(text.startsWith('19:') ? text : `19:${text}`)
  return native.includes('@') && !native.includes(':') ? native : null
}

type Activity = {
  id?: string
  type?: string
  serviceUrl?: string
  timestamp?: string
  replyToId?: string
  from?: { id?: string; name?: string; aadObjectId?: string; role?: string }
  conversation?: { id?: string }
  channelData?: { eventType?: string }
}

/** How many people's names a provider keeps for reactions that come without one. */
const NAMES_MAX = 5000

/** Longer than an inbox event ID may be (`INBOX_EVENT_ID_MAX`). */
const EVENT_ID_MAX = 300

/**
 * The adapter's own parsing, for the edits and deletes it doesn't emit, and its Bot Framework
 * client, for who reacted.
 */
type TeamsAdapter = Adapter & {
  parseMessage(raw: unknown): ChatMessage
  app: { apiFor(serviceUrl: string): { conversations: { getMemberById(conversation: string, member: string): Promise<{ name?: string }> } } }
}

export class TeamsProvider extends ChatSyncProvider<TeamsEvent> {
  private readonly teams: TeamsAdapter
  /**
   * The names of people this provider has seen write or looked up, by their author ID: what a
   * reaction, which Teams may send without one, falls back on when the members API won't say.
   */
  private readonly names = new Map<string, string>()

  constructor(given: TeamsOptions, sync: SyncFn<TeamsEvent>) {
    const adapter = (typeof given.adapter === 'string'
      ? createTeamsAdapter({ ...connectTeamsAdapter(given.adapter), userName: 'board' })
      : given.adapter) as unknown as TeamsAdapter
    const serviceUrl = given.serviceUrl ?? TEAMS_SERVICE_URL
    const emitsEdits = typeof (adapter as { handleMessageUpdateActivity?: unknown }).handleMessageUpdateActivity === 'function'
    super({
      platform: 'teams',
      adapter,
      canStartThreads: true,
      // Chat SDK's IDs carry the conversation's service URL, base64url-encoded: the board keeps
      // Teams' own conversation ID, and posts through `serviceUrl`.
      fromChatId: (id) => nativeOf(decodeThreadId(`teams:${id}`).conversationId),
      toChatId: (id) => encodeThreadId({ conversationId: conversationOf(id), serviceUrl }).slice('teams:'.length),
      channelOf,
      isRoot: (thread, message) => thread.endsWith(`:${message}`),
      context: () => null,
      // A person by their Microsoft Entra ID, which is theirs in every bot and every team; Bot
      // Framework's `29:` ID is only this bot's for them.
      author: (author: ChatAuthor, raw: unknown): ExternalAuthor => {
        const from = (raw as Activity | null)?.from
        // Their display name, the only name a reaction carries too: board makes a handle of it.
        const handle = author.userName || author.userId
        return {
          id: `teams:user:${from?.aadObjectId ?? author.userId}`,
          handle,
          name: author.fullName || handle,
          avatar: null,
          isBot: author.isBot === true || from?.role === 'bot',
        }
      },
      // Adapters before 4.45 only emit new messages: edits and deletes come through here. Later
      // ones emit edits themselves, so only deletes do.
      missed(_headers, body) {
        let activity: Activity
        try {
          activity = JSON.parse(body) as Activity
        } catch {
          return []
        }
        const edited = activity.type === 'messageUpdate' && activity.channelData?.eventType === 'editMessage'
        const deleted = activity.type === 'messageDelete' && activity.channelData?.eventType === 'softDeleteMessage'
        if (edited && emitsEdits) return []
        if (!edited && !deleted) return []
        const message = adapter.parseMessage(activity)
        // The board's own: it made the change, so it already has it.
        if (message.author.isMe) return []
        return edited
          ? [{ kind: 'edited', message }]
          : [{ kind: 'deleted', thread: message.threadId, message: message.id, raw: activity }]
      },
    }, sync)
    this.teams = adapter
  }

  /**
   * `abc@thread.tacv2`, `19:abc@thread.tacv2`, or a channel's link: Teams names channels by ID, not
   * by name. A chat isn't one: it's one conversation, so a mirror's every new root would claim the
   * same thread. Skipped like a channel that doesn't exist.
   */
  override async resolveChannel(key: string) {
    const channel = channelFrom(key)
    if (!channel) throw new UnreadableError('channel_not_found', `name a Teams channel by its ID (19:…@thread.tacv2) or its link, not ${key}`)
    if (!isChannel(channel)) throw new UnreadableError('channel_not_found', `${key} is a Teams chat, one conversation, and the board syncs Teams channels only`)
    return channel
  }

  /**
   * A channel, as `resolveChannel` reads it, or a thread: a post (`abc@thread.tacv2:<root>`), a
   * chat, or a message's link.
   */
  override async resolveTarget(target: string): Promise<ResolvedTarget> {
    const located = this.locate(target)
    if (located) return this.targetFor(located.thread)
    const post = /^(?:19:)?([^:;]+@[^:;]+?)(?::|;messageid=)(\d+)$/i.exec(target.trim())
    if (post && isChannel(post[1]!)) return { target: `${post[1]}:${post[2]}`, channel: post[1]!, kind: 'thread' }
    const channel = channelFrom(target)
    if (!channel) throw new Error(`invalid Teams target: ${target}`)
    return this.targetFor(channel)
  }

  /** A native ID as a target: a channel starts posts, and a post or a chat is a thread. */
  private targetFor(native: string): ResolvedTarget {
    const channel = channelOf(native)
    return { target: native, channel, kind: native === channel && isChannel(channel) ? 'channel' : 'thread' }
  }

  /**
   * The message a Teams link names (Copy link on a message): in a channel, the post it's in, by
   * `parentMessageId` for a reply; in a chat, the chat.
   */
  override locate(url: string): { thread: string; message: string | null } | null {
    const link = linkOf(url)
    if (!link) return null
    if (link.kind === 'channel' || link.kind === 'chat') return { thread: link.channel, message: null }
    if (link.kind !== 'message') return null
    const message = link.rest[0]
    if (!message || !/^\d+$/.test(message)) return null
    if (!isChannel(link.channel)) return { thread: link.channel, message }
    const parent = link.params.get('parentMessageId')
    const root = parent && /^\d+$/.test(parent) && parent !== '0' ? parent : message
    return { thread: `${link.channel}:${root}`, message }
  }

  /**
   * A root in a mirrored channel starts a post there, which is its own thread: Teams answers with
   * the message, and its post is the channel's conversation with `;messageid=` it. A chat is one
   * conversation, so it's its own thread.
   */
  override async post(target: string, kind: ResolvedTarget['kind'], post: ProviderPost): Promise<ProviderDelivery> {
    const sent = await super.post(target, kind, post)
    if (kind === 'channel' && isChannel(target)) return { ...sent, thread: `${target}:${sent.message}` }
    return sent
  }

  // Teams shows a bot typing only in chats; a channel refuses it.
  override async startTyping(thread: string, latest: string | null, status?: string) {
    if (!isChannel(channelOf(thread))) await super.startTyping(thread, latest, status)
  }

  /**
   * A reaction by the activity that brought it: Teams sends one for each change, and the same one
   * again on a redelivery. One activity holds each emoji added or removed, so the activity, the
   * emoji, and which way say which. Hashed when that runs past what an inbox event ID may be.
   */
  override eventId(key: string, input: ChatInput): string {
    if (input.kind === 'edited') return this.editId(key, input.message)
    if (input.kind !== 'reaction') return super.eventId(key, input)
    const reaction = input.reaction
    const activity = (reaction.raw as Activity | null)?.id ?? this.deliveryHash()
    const id = `reaction:${key}:${this.toNative(reaction.threadId)}|${reaction.messageId}|${reaction.rawEmoji}|${reaction.added}|${activity}`
    return id.length <= EVENT_ID_MAX ? id : `reaction:${key}:${createHash('sha256').update(id).digest('base64url')}`
  }

  /**
   * An edit by when Teams says it was made: the same on a redelivery, and new for each edit, even
   * one back to text the message had before, which an ID by its text would take for the earlier
   * edit. It never carries the text, so a long message's edit fits an inbox event ID.
   */
  private editId(key: string, message: ChatMessage): string {
    const at = (message.raw as Activity | null)?.timestamp ?? this.deliveryHash()
    const id = `edited:${key}:${this.toNative(message.threadId)}|${message.id}|${at}`
    return id.length <= EVENT_ID_MAX ? id : `edited:${key}:${createHash('sha256').update(id).digest('base64url')}`
  }

  /**
   * A reaction on the message it's on, by who it's from. The adapter takes a post's root from the
   * conversation ID before the message Teams says was reacted to (`replyToId`), so a reply's
   * reaction would land on its root. And Teams may leave the reacting person's name out, which the
   * adapter fills in as `unknown`: the board would rename them that, so their name is asked of the
   * conversation's members, as the adapter does for a message's author, or taken from what they
   * last wrote.
   */
  protected override async normalize(key: string, input: ChatInput) {
    if (input.kind !== 'reaction') return this.inPost(key, await super.normalize(key, input), input)
    const activity = (input.reaction.raw ?? {}) as Activity
    const reacted = activity.replyToId
    let received = await super.normalize(key, reacted ? { kind: 'reaction', reaction: { ...input.reaction, messageId: reacted } } : input)
    if (received.event.kind !== 'reaction') return received
    // A reaction in a channel whose conversation doesn't name its post is on a post's root, the
    // message Teams says was reacted to: a channel itself holds no messages.
    const { event } = received
    if (reacted && event.thread === event.channel && isChannel(event.channel.slice(key.length + 1))) {
      received = { ...received, event: { ...event, thread: `${event.channel}:${reacted}` } }
    }
    const reaction = received.event as typeof event
    if (activity.from?.name) return received
    const name = await this.memberName(activity, reaction.author.id)
    return { ...received, event: { ...reaction, author: { ...reaction.author, handle: name, name } } }
  }

  /**
   * A message in a channel whose conversation doesn't name its post (no `;messageid=`), in the post
   * it's in: a channel holds no messages outside posts, so it starts one, or replies to the one
   * `replyToId` names.
   */
  private inPost(key: string, received: ReceivedEvent, input: Exclude<ChatInput, { kind: 'reaction' }>): ReceivedEvent {
    const { event } = received
    if (event.kind === 'reaction' || event.kind === 'lifecycle' || event.thread !== event.channel || !isChannel(event.channel.slice(key.length + 1))) return received
    const raw = (input.kind === 'deleted' ? input.raw : input.message.raw) as Activity | null
    const root = raw?.replyToId || event.message
    const thread = `${event.channel}:${root}`
    return { ...received, event: event.kind === 'message' ? { ...event, thread, isRoot: root === event.message } : { ...event, thread } }
  }

  /** A reacting person's name from the conversation's members, or their ID when Teams won't say. */
  private async memberName(activity: Activity, author: string): Promise<string> {
    const id = activity.from?.id
    try {
      const { serviceUrl, conversation } = activity
      if (id && serviceUrl && conversation?.id) {
        const { name } = await this.teams.app.apiFor(serviceUrl).conversations.getMemberById(conversation.id, id)
        if (name) return this.remember(author, name)
      }
    } catch {
      // Their name from what they wrote, below.
    }
    // A name the board already has for them stays: their ID only names someone never seen here.
    return this.names.get(author) ?? id ?? 'unknown'
  }

  /** Keeps a person's name, the most recent few thousand people's. */
  private remember(author: string, name: string): string {
    this.names.delete(author)
    this.names.set(author, name)
    if (this.names.size > NAMES_MAX) this.names.delete(this.names.keys().next().value!)
    return name
  }

  protected override async authorOf(message: ChatMessage) {
    const author = await super.authorOf(message)
    if ((message.raw as Activity | null)?.from?.name) this.remember(author.id, author.name)
    return author
  }

  private deliveryHash(): string {
    const delivery = this.delivery()
    if (delivery === null) throw new Error('teams: a reaction outside a webhook has no identity')
    return createHash('sha256').update(delivery).digest('base64url')
  }

  override event(context: SyncContext): TeamsEvent {
    return TeamsEvent.parse(envelope(this.platform, context.key, context.event, context.raw, context.id))
  }
}
