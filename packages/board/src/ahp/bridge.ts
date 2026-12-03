import {
  SUPPORTED_PROTOCOL_VERSIONS,
  chatReducer,
  type ActionType,
  type ChatAction,
  type ChatResponsePartAction,
  type ChatState,
  type MessageKind,
  type ResponsePart,
  type SessionChatAddedAction,
  type SessionState,
  type SessionSummary,
  type ToolCallCancellationReason,
  type ToolCallConfirmationReason,
  type URI,
} from '@microsoft/agent-host-protocol'
import { AhpClient, type AhpTransport, type ClientEvent } from '@microsoft/agent-host-protocol/client'
import type { BoardEventView } from '../api/routes.ts'
import type { BoardClient, ProfileOption } from '../client/client.ts'
import { AHP_ROOT_URI } from './uris.ts'

export type AhpBridgeBoard = Pick<BoardClient, 'post' | 'reply' | 'events'> & {
  as?: (profile: ProfileOption) => Pick<BoardClient, 'post' | 'reply'>
}

export type AhpBridgeOptions = {
  /** Board handle to mirror AHP sessions/chats into and read user replies from. */
  board: AhpBridgeBoard
  /** Any `@microsoft/agent-host-protocol` `AhpTransport` connected to the external AHP agent host. */
  transport: AhpTransport
  /** Target board channel name, or a mapper from each AHP session to a board channel. */
  channel: string | ((session: SessionSummary) => string)
  /** Optional profile used when writing AHP agent messages to the board. */
  profile?: ProfileOption
  /** Optional client ID sent during AHP `initialize`. */
  clientId?: string
}

export type AhpBoardBridge = {
  readonly client: AhpClient
  /** Returns the board thread ID mapped to an AHP chat URI, if any. */
  threadForChat(chatUri: URI): string | undefined
  /** Returns the AHP chat URI mapped to a board thread ID, if any. */
  chatForThread(threadId: string): URI | undefined
  /** Stops the board event stream and shuts down the AHP client. */
  close(): Promise<void>
}

type PendingConfirmation = {
  turnId: string
  toolCallId: string
}

function extractResponseText(parts: readonly ResponsePart[]): string {
  const chunks: string[] = []
  for (const part of parts) {
    if (part.kind === 'markdown' && part.content) {
      chunks.push(part.content)
    } else if (part.kind === 'error') {
      chunks.push(`error: ${part.error.message}`)
    }
  }
  return chunks.join('\n\n').trim()
}

function parseApprovalReply(text: string): { approved: boolean; reason?: string } | null {
  const trimmed = text.trim()
  const lower = trimmed.toLowerCase()
  if (lower === 'approve' || lower === 'approved' || lower === 'yes') {
    return { approved: true }
  }
  if (lower === 'deny' || lower === 'denied' || lower === 'no') {
    return { approved: false }
  }
  if (lower.startsWith('deny ')) {
    return { approved: false, reason: trimmed.slice(5).trim() }
  }
  return null
}

/**
 * Connects an external AHP agent host to a `board()` handle using the official
 * `@microsoft/agent-host-protocol` client and reducers:
 * - AHP completed turns and tool confirmation prompts are mirrored into board threads.
 * - Replies on those board threads dispatch `chat/turnStarted` or `chat/toolCallConfirmed` back to the AHP host.
 */
export async function bridgeAhpToBoard(options: AhpBridgeOptions): Promise<AhpBoardBridge> {
  const writer = options.profile !== undefined && options.board.as ? options.board.as(options.profile) : options.board
  const client = new AhpClient(options.transport)
  client.connect()

  const resolveChannel = (session: SessionSummary): string =>
    typeof options.channel === 'function' ? options.channel(session) : options.channel

  const sessionSummaries = new Map<URI, SessionSummary>()
  const chatStates = new Map<URI, ChatState>()
  const chatToSession = new Map<URI, URI>()
  const chatToThread = new Map<URI, string>()
  const threadToChat = new Map<string, URI>()
  const pendingConfirmations = new Map<string, PendingConfirmation>()
  const promptedToolCalls = new Set<string>()
  const postedTurnPrompts = new Set<string>()
  const bridgeMessageIds = new Set<string>()
  const pendingBridgeReplies = new Map<string, number>()
  const subscribedSessions = new Set<URI>()
  const subscribedChats = new Set<URI>()

  // Serialize per-chat board writes so thread creation never races with replies.
  const chatQueues = new Map<URI, Promise<void>>()
  const enqueueChat = (chat: URI, task: () => Promise<void>) => {
    const prev = chatQueues.get(chat) ?? Promise.resolve()
    const next = prev.then(task, task)
    chatQueues.set(chat, next)
    return next
  }

  const rememberBridgeMsg = (id: string) => {
    bridgeMessageIds.add(id)
    if (bridgeMessageIds.size > 2000) {
      const first = bridgeMessageIds.values().next().value
      if (first !== undefined) bridgeMessageIds.delete(first)
    }
  }

  async function replyAsBridge(threadId: string, text: string) {
    const key = `${threadId}\0${text}`
    pendingBridgeReplies.set(key, (pendingBridgeReplies.get(key) ?? 0) + 1)
    try {
      const msg = await writer.reply(threadId, text)
      rememberBridgeMsg(msg.id)
      return msg
    } finally {
      const count = pendingBridgeReplies.get(key) ?? 0
      if (count <= 1) pendingBridgeReplies.delete(key)
      else pendingBridgeReplies.set(key, count - 1)
    }
  }

  const isOwnBridgeReply = (threadId: string, text: string, id: string): boolean => {
    if (bridgeMessageIds.has(id)) return true
    const key = `${threadId}\0${text}`
    const count = pendingBridgeReplies.get(key) ?? 0
    if (count > 0) {
      if (count <= 1) pendingBridgeReplies.delete(key)
      else pendingBridgeReplies.set(key, count - 1)
      rememberBridgeMsg(id)
      return true
    }
    return false
  }

  async function ensureThreadForChat(chat: URI, initialText: string, turnId?: string): Promise<string> {
    const existing = chatToThread.get(chat)
    if (existing) return existing
    const sUri = chatToSession.get(chat)
    const session = sUri ? sessionSummaries.get(sUri) : undefined
    const boardChannel = session
      ? resolveChannel(session)
      : typeof options.channel === 'string'
        ? options.channel
        : 'ahp'
    const posted = await writer.post(boardChannel, {
      text: initialText || `AHP chat ${chat}`,
      labels: {
        ...(sUri ? { ahp_session: sUri } : {}),
        ahp_chat: chat,
      },
    })
    rememberBridgeMsg(posted.id)
    chatToThread.set(chat, posted.id)
    threadToChat.set(posted.id, chat)
    if (turnId) postedTurnPrompts.add(`${chat}\0${turnId}`)
    return posted.id
  }

  function notifyPendingConfirmation(
    channel: URI,
    turnId: string,
    tc: { toolCallId: string; toolName: string; displayName: string; invocationMessage?: string | { markdown: string } },
  ) {
    const promptKey = `${channel}\0${tc.toolCallId}`
    if (promptedToolCalls.has(promptKey)) return
    promptedToolCalls.add(promptKey)
    void enqueueChat(channel, async () => {
      const state = chatStates.get(channel)
      const title = state?.activeTurn?.message.text || state?.title || `AHP chat ${channel}`
      const threadId = await ensureThreadForChat(channel, title, turnId)
      pendingConfirmations.set(threadId, { turnId, toolCallId: tc.toolCallId })
      const lines = [
        `Approval requested: ${tc.displayName} (${tc.toolName})`,
        ...(tc.invocationMessage
          ? [typeof tc.invocationMessage === 'string' ? tc.invocationMessage : tc.invocationMessage.markdown]
          : []),
        'Reply "approve" or "deny".',
      ]
      await replyAsBridge(threadId, lines.join('\n'))
    })
  }

  async function subscribeChat(sUri: URI, cUri: URI) {
    chatToSession.set(cUri, sUri)
    if (subscribedChats.has(cUri)) return
    subscribedChats.add(cUri)
    try {
      const { result } = await client.subscribe(cUri)
      if (result.snapshot) {
        const chatState = result.snapshot.state as ChatState
        chatStates.set(cUri, chatState)
        if (chatState.activeTurn) {
          for (const part of chatState.activeTurn.responseParts) {
            if (part.kind === 'toolCall' && part.toolCall.status === 'pending-confirmation') {
              notifyPendingConfirmation(cUri, chatState.activeTurn.id, part.toolCall)
            }
          }
        }
      }
    } catch {
      subscribedChats.delete(cUri)
    }
  }

  async function subscribeSession(summary: SessionSummary) {
    sessionSummaries.set(summary.resource, summary)
    if (subscribedSessions.has(summary.resource)) return
    subscribedSessions.add(summary.resource)
    try {
      const { result } = await client.subscribe(summary.resource)
      if (result.snapshot) {
        const sessionState = result.snapshot.state as SessionState
        for (const chat of sessionState.chats) {
          await subscribeChat(summary.resource, chat.resource)
        }
      }
    } catch {
      subscribedSessions.delete(summary.resource)
    }
  }

  const abort = new AbortController()
  const eventsStream = client.events()

  const handleClientEvent = (ev: ClientEvent) => {
    if (ev.event.type === 'sessionAdded') {
      void subscribeSession(ev.event.params.summary)
      return
    }
    if (ev.event.type !== 'action') return

    const { channel, action } = ev.event.params

    if (action.type === 'session/chatAdded') {
      const a = action as SessionChatAddedAction
      void subscribeChat(channel, a.summary.resource)
      return
    }

    const prevChat = chatStates.get(channel)
    if (prevChat) {
      const nextChat = chatReducer(prevChat, action as ChatAction)
      chatStates.set(channel, nextChat)
    }

    if (action.type === 'chat/responsePart') {
      const a = action as ChatResponsePartAction
      if (a.part.kind === 'toolCall' && a.part.toolCall.status === 'pending-confirmation') {
        notifyPendingConfirmation(channel, a.turnId, a.part.toolCall)
      }
      return
    }

    if (action.type === 'chat/turnComplete' || action.type === 'chat/error') {
      const turnId = (action as { turnId: string }).turnId
      const state = chatStates.get(channel)
      const turn = state?.turns.find((t) => t.id === turnId)
      if (!turn) return
      const responseText = extractResponseText(turn.responseParts)
      void enqueueChat(channel, async () => {
        const hadThread = chatToThread.has(channel)
        const turnKey = `${channel}\0${turnId}`
        const threadId = await ensureThreadForChat(
          channel,
          turn.message.text || state?.title || `AHP chat ${channel}`,
          turnId,
        )
        if (hadThread && !postedTurnPrompts.has(turnKey) && !turn.message._meta?.boardMessageId && turn.message.text) {
          postedTurnPrompts.add(turnKey)
          await replyAsBridge(threadId, turn.message.text)
        }
        if (responseText) {
          await replyAsBridge(threadId, responseText)
        }
      })
    }
  }

  void (async () => {
    try {
      for await (const ev of eventsStream) {
        if (abort.signal.aborted) break
        handleClientEvent(ev)
      }
    } catch {
      // Client shut down.
    }
  })()

  await client.initialize({
    clientId: options.clientId ?? `board-ahp-${Math.random().toString(36).slice(2, 10)}`,
    protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
    initialSubscriptions: [AHP_ROOT_URI],
  })

  let cursor: string | undefined
  do {
    const page = await client.request('listSessions', {
      channel: AHP_ROOT_URI,
      ...(cursor ? { cursor } : {}),
    })
    for (const summary of page.items) {
      await subscribeSession(summary)
    }
    cursor = page.nextCursor
  } while (cursor)

  const handleBoardEvent = (event: BoardEventView) => {
    if (event.type !== 'message.posted') return
    const msg = event.message
    if (!msg || msg.re === null) return
    const rootId = msg.re
    if (isOwnBridgeReply(rootId, msg.text, msg.id)) return
    const chat = threadToChat.get(rootId)
    if (!chat) return

    const pending = pendingConfirmations.get(rootId)
    if (pending) {
      const decision = parseApprovalReply(msg.text)
      if (decision) {
        pendingConfirmations.delete(rootId)
        if (decision.approved) {
          client.dispatch(chat, {
            type: 'chat/toolCallConfirmed' as ActionType.ChatToolCallConfirmed,
            turnId: pending.turnId,
            toolCallId: pending.toolCallId,
            approved: true,
            confirmed: 'user-action' as ToolCallConfirmationReason.UserAction,
          })
        } else {
          client.dispatch(chat, {
            type: 'chat/toolCallConfirmed' as ActionType.ChatToolCallConfirmed,
            turnId: pending.turnId,
            toolCallId: pending.toolCallId,
            approved: false,
            reason: 'denied' as ToolCallCancellationReason.Denied,
            ...(decision.reason ? { reasonMessage: decision.reason } : {}),
          })
        }
        return
      }
    }

    client.dispatch(chat, {
      type: 'chat/turnStarted' as ActionType.ChatTurnStarted,
      turnId: msg.id,
      startedAt: msg.createdAt,
      message: {
        text: msg.text,
        origin: { kind: 'user' as MessageKind.User },
        _meta: { boardMessageId: msg.id, by: msg.by.actor, channel: msg.channel },
      },
    })
  }

  void (async () => {
    try {
      for await (const event of options.board.events({ all: true }, { signal: abort.signal })) {
        if (abort.signal.aborted) break
        handleBoardEvent(event)
      }
    } catch {
      // Closed or aborted.
    }
  })()

  return {
    client,
    threadForChat: (chat) => chatToThread.get(chat),
    chatForThread: (threadId) => threadToChat.get(threadId),
    async close() {
      abort.abort()
      await client.shutdown()
    },
  }
}
