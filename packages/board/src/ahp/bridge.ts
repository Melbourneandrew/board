import type { BoardEventView } from '../api/routes.ts'
import type { BoardClient, ProfileOption } from '../client/client.ts'
import { createAhpClient, type AhpClient } from './client.ts'
import {
  AHP_ROOT_URI,
  type ActionEnvelope,
  type AhpTransport,
  type AhpUri,
  type ChatAction,
  type ChatState,
  type ResponsePart,
  type RootSessionAddedParams,
  type SessionAction,
  type SessionState,
  type SessionSummary,
} from './protocol.ts'

export type AhpBridgeBoard = Pick<BoardClient, 'post' | 'reply' | 'events'> & {
  as?: (profile: ProfileOption) => Pick<BoardClient, 'post' | 'reply'>
}

export type AhpBridgeOptions = {
  /** Board handle to mirror AHP sessions/chats into and read user replies from. */
  board: AhpBridgeBoard
  /** Transport connected to the external AHP agent host. */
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
  threadForChat(chatUri: AhpUri): string | undefined
  /** Returns the AHP chat URI mapped to a board thread ID, if any. */
  chatForThread(threadId: string): AhpUri | undefined
  /** Stops the board event stream and closes the AHP client. */
  close(): void
}

type PendingConfirmation = {
  turnId: string
  toolCallId: string
}

function extractResponseText(parts: readonly ResponsePart[]): string {
  const chunks: string[] = []
  for (const part of parts) {
    if (part.type === 'markdown' && part.content) {
      chunks.push(part.content)
    } else if (part.type === 'error') {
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
 * Connects an external AHP agent host to a `board()` handle:
 * - AHP completed turns and tool confirmation prompts are mirrored into board threads.
 * - Replies on those board threads dispatch `chat/turnStarted` or `chat/toolCallConfirmed` back to the AHP host.
 */
export async function bridgeAhpToBoard(options: AhpBridgeOptions): Promise<AhpBoardBridge> {
  const writer = options.profile !== undefined && options.board.as ? options.board.as(options.profile) : options.board
  const client = createAhpClient({
    transport: options.transport,
    ...(options.clientId ? { clientId: options.clientId } : {}),
  })

  const resolveChannel = (session: SessionSummary): string =>
    typeof options.channel === 'function' ? options.channel(session) : options.channel

  const sessionSummaries = new Map<AhpUri, SessionSummary>()
  const chatToSession = new Map<AhpUri, AhpUri>()
  const chatToThread = new Map<AhpUri, string>()
  const threadToChat = new Map<string, AhpUri>()
  const pendingConfirmations = new Map<string, PendingConfirmation>()
  const postedTurnPrompts = new Set<string>()
  const bridgeMessageIds = new Set<string>()
  const pendingBridgeReplies = new Map<string, number>()
  const subscribedSessions = new Set<AhpUri>()
  const subscribedChats = new Set<AhpUri>()

  // Serialize per-chat board writes so thread creation never races with replies.
  const chatQueues = new Map<AhpUri, Promise<void>>()
  const enqueueChat = (chat: AhpUri, task: () => Promise<void>) => {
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

  async function ensureThreadForChat(chat: AhpUri, initialText: string, turnId?: string): Promise<string> {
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

  async function subscribeChat(sUri: AhpUri, cUri: AhpUri) {
    chatToSession.set(cUri, sUri)
    if (subscribedChats.has(cUri)) return
    subscribedChats.add(cUri)
    try {
      await client.subscribe<ChatState>(cUri)
    } catch {
      subscribedChats.delete(cUri)
    }
  }

  async function subscribeSession(summary: SessionSummary) {
    sessionSummaries.set(summary.resource, summary)
    if (subscribedSessions.has(summary.resource)) return
    subscribedSessions.add(summary.resource)
    try {
      const { snapshot } = await client.subscribe<SessionState>(summary.resource)
      for (const chat of snapshot.state.chats) {
        await subscribeChat(summary.resource, chat.resource)
      }
    } catch {
      subscribedSessions.delete(summary.resource)
    }
  }

  const offNotif = client.onNotification((method, params) => {
    if (method === 'root/sessionAdded') {
      const p = params as unknown as RootSessionAddedParams
      if (p.summary) void subscribeSession(p.summary)
    }
  })

  const offAction = client.onAction((envelope: ActionEnvelope) => {
    const { channel, action } = envelope

    if (action.type === 'session/chatAdded') {
      const a = action as Extract<SessionAction, { type: 'session/chatAdded' }>
      void subscribeChat(channel, a.chat.resource)
      return
    }

    if (action.type === 'chat/responsePart') {
      const a = action as Extract<ChatAction, { type: 'chat/responsePart' }>
      if (a.part.type === 'toolCall' && a.part.toolCall.status === 'pending-confirmation') {
        const tc = a.part.toolCall
        void enqueueChat(channel, async () => {
          const state = client.getState<ChatState>(channel)
          const title = state?.activeTurn?.message.text || state?.title || `AHP chat ${channel}`
          const threadId = await ensureThreadForChat(channel, title, a.turnId)
          pendingConfirmations.set(threadId, { turnId: a.turnId, toolCallId: tc.toolCallId })
          const lines = [
            `Approval requested: ${tc.displayName} (${tc.toolName})`,
            ...(tc.intention ? [tc.intention] : []),
            'Reply "approve" or "deny".',
          ]
          await replyAsBridge(threadId, lines.join('\n'))
        })
      }
      return
    }

    if (action.type === 'chat/turnComplete' || action.type === 'chat/error') {
      const turnId = (action as { turnId: string }).turnId
      const state = client.getState<ChatState>(channel)
      const turn = state?.turns.find((t) => t.id === turnId)
      if (!turn) return
      const responseText = extractResponseText(turn.responseParts)
      void enqueueChat(channel, async () => {
        const hadThread = chatToThread.has(channel)
        const turnKey = `${channel}\0${turnId}`
        const threadId = await ensureThreadForChat(channel, turn.message.text || state?.title || `AHP chat ${channel}`, turnId)
        // If the thread already existed and this turn's prompt wasn't already posted (e.g. as the thread root
        // during an earlier approval prompt) and didn't originate from the board, mirror the prompt once.
        if (hadThread && !postedTurnPrompts.has(turnKey) && !turn.message._meta?.boardMessageId && turn.message.text) {
          postedTurnPrompts.add(turnKey)
          await replyAsBridge(threadId, turn.message.text)
        }
        if (responseText) {
          await replyAsBridge(threadId, responseText)
        }
      })
    }
  })

  await client.initialize({ initialSubscriptions: [AHP_ROOT_URI] })
  const sessions = await client.listSessions()
  for (const summary of sessions.items) {
    await subscribeSession(summary)
  }

  const abort = new AbortController()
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
        client.dispatchAction(chat, {
          type: 'chat/toolCallConfirmed',
          turnId: pending.turnId,
          toolCallId: pending.toolCallId,
          approved: decision.approved,
          ...(decision.reason ? { reason: decision.reason } : {}),
        })
        return
      }
    }

    client.dispatchAction(chat, {
      type: 'chat/turnStarted',
      turnId: msg.id,
      startedAt: msg.createdAt,
      message: {
        text: msg.text,
        origin: { kind: 'user' },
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
    close() {
      abort.abort()
      offNotif()
      offAction()
      client.close()
    },
  }
}
