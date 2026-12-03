import {
  AhpErrorCodes,
  JsonRpcErrorCodes,
  SUPPORTED_PROTOCOL_VERSIONS,
  negotiateProtocolVersion,
  type ActionEnvelope,
  type ActionType,
  type ChatState,
  type ChatSummary,
  type ChatTurnStartedAction,
  type CreateChatParams,
  type CreateSessionParams,
  type DispatchActionParams,
  type FetchTurnsParams,
  type FetchTurnsResult,
  type InitializeParams,
  type InitializeResult,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type ListSessionsParams,
  type ListSessionsResult,
  type MessageKind,
  type ReconnectParams,
  type ReconnectResult,
  type ReconnectResultType,
  type RootState,
  type SessionLifecycle,
  type SessionState,
  type SessionStatus,
  type SessionSummary,
  type Snapshot,
  type StateAction,
  type SubscribeParams,
  type SubscribeResult,
  type Turn,
  type TurnState,
  type URI,
  type UnsubscribeParams,
} from '@microsoft/agent-host-protocol'
import type { AhpTransport, JsonRpcMessage, TransportFrame } from '@microsoft/agent-host-protocol/client'
import type { BoardEventView, ChannelView, MessageView, ThreadSummaryView } from '../api/routes.ts'
import { BoardError, type BoardClient } from '../client/client.ts'
import { VERSION } from '../version.ts'
import { AHP_ROOT_URI, chatUri, parseAhpUri, sessionUri } from './uris.ts'

export type AhpHostOptions = {
  /** Any `board()` or `BoardClient` handle to expose over AHP. */
  board: Pick<BoardClient, 'channels' | 'createChannel' | 'threads' | 'thread' | 'post' | 'reply' | 'events'>
  /** Provider ID advertised in `RootState.agents`. Defaults to `'board'`. */
  provider?: string
  /** Display name advertised in `RootState.agents`. Defaults to `'Board'`. */
  displayName?: string
  /** Description advertised in `RootState.agents`. */
  description?: string
  /** Maximum number of action envelopes retained for `reconnect` replay. Defaults to 500. */
  maxReplaySize?: number
}

export type AhpConnection = {
  close(): Promise<void>
}

export type AhpHost = {
  /** Attaches any `@microsoft/agent-host-protocol` `AhpTransport` to this host. */
  connect(transport: AhpTransport): AhpConnection
  /** Current authoritative server sequence number. */
  readonly serverSeq: number
  /** Stops the board event stream and closes all connected transports. */
  close(): Promise<void>
}

type ClientConn = {
  transport: AhpTransport
  clientId: string | null
  initialized: boolean
  subscriptions: Set<URI>
  closed: boolean
}

class HostRpcError extends Error {
  readonly code: number
  readonly data: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'HostRpcError'
    this.code = code
    this.data = data
  }
}

const SESSION_STATUS_IDLE = 1 as SessionStatus.Idle
const SESSION_LIFECYCLE_READY = 'ready' as SessionLifecycle.Ready
const TURN_STATE_COMPLETE = 'complete' as TurnState.Complete
const MSG_USER = 'user' as MessageKind.User
const MSG_AGENT = 'agent' as MessageKind.Agent

function decodeFrame(frame: TransportFrame): JsonRpcMessage | null {
  if (frame.kind === 'parsed') {
    const msg = frame.message as unknown
    return msg && typeof msg === 'object' ? (msg as JsonRpcMessage) : null
  }
  const text = frame.kind === 'text' ? frame.text : new TextDecoder().decode(frame.data)
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? (parsed as JsonRpcMessage) : null
  } catch {
    return null
  }
}

function titleFromText(text: string, fallback: string): string {
  const firstLine = text.trim().split('\n')[0]?.trim() ?? ''
  if (!firstLine) return fallback
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine
}

function messageToTurn(msg: MessageView): Turn {
  const isProfile = msg.by.profile !== null
  return {
    id: msg.id,
    startedAt: msg.createdAt,
    message: {
      text: msg.text,
      origin: { kind: isProfile ? MSG_AGENT : MSG_USER },
      _meta: { boardMessageId: msg.id, by: msg.by.actor, channel: msg.channel },
    },
    responseParts: [],
    state: TURN_STATE_COMPLETE,
    usage: undefined,
  }
}

function threadToChatSummary(summary: ThreadSummaryView): ChatSummary {
  const modifiedAt = summary.last?.createdAt ?? summary.message.createdAt
  return {
    resource: chatUri(summary.message.id),
    title: titleFromText(summary.message.text, summary.message.id),
    status: SESSION_STATUS_IDLE,
    modifiedAt,
  }
}

function channelToSessionSummary(channel: ChannelView, provider: string, nowIso: string): SessionSummary {
  return {
    resource: sessionUri(channel.path),
    provider,
    title: channel.path,
    status: SESSION_STATUS_IDLE,
    createdAt: nowIso,
    modifiedAt: nowIso,
  }
}

/**
 * Exposes a `board()` handle as an AHP 1.1.0 server speaking the canonical
 * `@microsoft/agent-host-protocol` wire contract:
 * - `ahp-root://` → board agent metadata & session count
 * - `ahp-session:/<channel>` → board channel and its threads (`chats`)
 * - `ahp-chat:/<threadId>` → board thread and its messages (`turns`)
 */
export function createAhpHost(options: AhpHostOptions): AhpHost {
  const { board } = options
  const provider = options.provider ?? 'board'
  const displayName = options.displayName ?? 'Board'
  const description = options.description ?? 'Vercel Board message log and threads'
  const maxReplaySize = Math.max(0, options.maxReplaySize ?? 500)

  const clients = new Set<ClientConn>()
  const replayBuffer: ActionEnvelope[] = []
  // Maps client-chosen `ahp-chat:/<uuid>` URIs from `createChat` to board thread root IDs.
  const chatAliases = new Map<URI, string>()
  const threadToChatUri = new Map<string, URI>()
  const chatUriForThread = (threadId: string): URI => threadToChatUri.get(threadId) ?? chatUri(threadId)
  const resolveThreadId = (uri: URI): string | null => {
    const aliased = chatAliases.get(uri)
    if (aliased !== undefined) return aliased
    const parsed = parseAhpUri(uri)
    return parsed.kind === 'chat' ? parsed.id : null
  }
  let seq = 0
  let closed = false
  let eventLoopAbort: AbortController | null = null
  let eventLoopStarted = false

  // Track board messages written by our own RPCs so the live event loop doesn't emit duplicates,
  // even when `board.events()` delivers `message.posted` before `post()`/`reply()` resolves.
  const handledMessageIds = new Set<string>()
  const pendingOwnWrites = new Map<string, number>()

  const rememberHandled = (id: string) => {
    handledMessageIds.add(id)
    if (handledMessageIds.size > 1000) {
      const first = handledMessageIds.values().next().value
      if (first !== undefined) handledMessageIds.delete(first)
    }
  }

  const writeKey = (scope: string, text: string) => `${scope}\0${text}`

  const markWritePending = (scope: string, text: string) => {
    const key = writeKey(scope, text)
    pendingOwnWrites.set(key, (pendingOwnWrites.get(key) ?? 0) + 1)
    return key
  }

  const settleWrite = (key: string, id?: string) => {
    if (id) rememberHandled(id)
    const count = pendingOwnWrites.get(key) ?? 0
    if (count <= 1) pendingOwnWrites.delete(key)
    else pendingOwnWrites.set(key, count - 1)
  }

  const consumeIfOwnWrite = (scope: string, text: string, id: string): boolean => {
    if (handledMessageIds.has(id)) return true
    const key = writeKey(scope, text)
    const count = pendingOwnWrites.get(key) ?? 0
    if (count > 0) {
      if (count <= 1) pendingOwnWrites.delete(key)
      else pendingOwnWrites.set(key, count - 1)
      rememberHandled(id)
      return true
    }
    return false
  }

  const safeSend = (conn: ClientConn, message: JsonRpcMessage) => {
    if (conn.closed) return
    try {
      void Promise.resolve(conn.transport.send(message)).catch(() => {})
    } catch {
      // Transport closed mid-send.
    }
  }

  const emitAction = (
    channel: URI,
    action: StateAction,
    origin?: { clientId: string; clientSeq: number },
  ): ActionEnvelope => {
    const envelope: ActionEnvelope = {
      channel,
      action,
      serverSeq: ++seq,
      origin,
    }
    if (maxReplaySize > 0) {
      replayBuffer.push(envelope)
      if (replayBuffer.length > maxReplaySize) {
        replayBuffer.splice(0, replayBuffer.length - maxReplaySize)
      }
    }
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'action',
      params: envelope as unknown as Record<string, unknown>,
    }
    for (const client of clients) {
      if (client.initialized && client.subscriptions.has(channel)) {
        safeSend(client, notification)
      }
    }
    return envelope
  }

  const emitNotification = (channel: URI, method: string, params: Record<string, unknown>) => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      params: { channel, ...params },
    }
    for (const client of clients) {
      if (client.initialized && client.subscriptions.has(channel)) {
        safeSend(client, notification)
      }
    }
  }

  async function buildSnapshot(uri: URI): Promise<Snapshot> {
    const parsed = parseAhpUri(uri)
    if (parsed.kind === 'root') {
      const page = await board.channels({ limit: 500 })
      const state: RootState = {
        agents: [
          {
            provider,
            displayName,
            description,
            models: [],
          },
        ],
        activeSessions: page.channels.length,
      }
      return { resource: AHP_ROOT_URI, state, fromSeq: seq }
    }

    if (parsed.kind === 'session') {
      const channelPath = parsed.id
      const page = await board.channels({ prefix: channelPath, limit: 500 })
      const found = page.channels.find((c) => c.path === channelPath)
      if (!found) {
        throw new HostRpcError(AhpErrorCodes.SessionNotFound, `Session not found: ${uri}`)
      }
      const allThreads: ThreadSummaryView[] = []
      let before: string | undefined
      do {
        const threadPage = await board.threads({
          channel: channelPath,
          limit: 100,
          ...(before ? { before } : {}),
        })
        allThreads.push(...threadPage.threads)
        before = threadPage.older ?? undefined
      } while (before)
      const chats = allThreads.map((t) => ({
        ...threadToChatSummary(t),
        resource: chatUriForThread(t.message.id),
      }))
      const state: SessionState = {
        provider,
        title: channelPath,
        status: SESSION_STATUS_IDLE,
        lifecycle: SESSION_LIFECYCLE_READY,
        activeClients: [],
        chats,
        ...(chats[0] ? { defaultChat: chats[0].resource } : {}),
      }
      return { resource: sessionUri(channelPath), state, fromSeq: seq }
    }

    if (parsed.kind === 'chat') {
      const threadId = resolveThreadId(uri)
      if (!threadId) {
        throw new HostRpcError(AhpErrorCodes.NotFound, `Chat not found: ${uri}`)
      }
      try {
        const view = await board.thread(threadId)
        const turns = [view.message, ...view.replies].map(messageToTurn)
        const modifiedAt = view.replies.at(-1)?.createdAt ?? view.message.createdAt
        const resolvedUri = chatUriForThread(view.message.id)
        const state: ChatState = {
          resource: resolvedUri,
          title: titleFromText(view.message.text, view.message.id),
          status: SESSION_STATUS_IDLE,
          modifiedAt,
          turns,
        }
        return { resource: resolvedUri, state, fromSeq: seq }
      } catch (err) {
        if (err instanceof BoardError && err.status === 404) {
          throw new HostRpcError(AhpErrorCodes.NotFound, `Chat not found: ${uri}`)
        }
        throw err
      }
    }

    throw new HostRpcError(AhpErrorCodes.NotFound, `Unsupported channel URI: ${uri}`)
  }

  function handleBoardEvent(event: BoardEventView) {
    if (event.type === 'channel.created') {
      const path = event.payload.channel
      const nowIso = new Date().toISOString()
      emitNotification(AHP_ROOT_URI, 'root/sessionAdded', {
        summary: channelToSessionSummary({ path }, provider, nowIso),
      })
      return
    }

    if (event.type === 'message.posted') {
      const msg = event.message
      if (!msg) return
      const scope = msg.re === null ? `channel:${msg.channel}` : `thread:${msg.re}`
      if (consumeIfOwnWrite(scope, msg.text, msg.id)) return
      const sUri = sessionUri(msg.channel)
      if (msg.re === null) {
        const summary: ChatSummary = {
          resource: chatUriForThread(msg.id),
          title: titleFromText(msg.text, msg.id),
          status: SESSION_STATUS_IDLE,
          modifiedAt: msg.createdAt,
        }
        emitAction(sUri, { type: 'session/chatAdded' as ActionType.SessionChatAdded, summary })
        emitNotification(AHP_ROOT_URI, 'root/sessionSummaryChanged', {
          session: sUri,
          changes: { modifiedAt: msg.createdAt },
        })
      } else {
        const cUri = chatUriForThread(msg.re)
        const turn = messageToTurn(msg)
        emitAction(cUri, {
          type: 'chat/turnStarted' as ActionType.ChatTurnStarted,
          turnId: turn.id,
          startedAt: msg.createdAt,
          message: turn.message,
        })
        emitAction(cUri, {
          type: 'chat/turnComplete' as ActionType.ChatTurnComplete,
          turnId: turn.id,
          duration: 0,
        })
        emitAction(sUri, {
          type: 'session/chatUpdated' as ActionType.SessionChatUpdated,
          chat: cUri,
          changes: { modifiedAt: msg.createdAt },
        })
      }
    }
  }

  function ensureEventLoop() {
    if (eventLoopStarted || closed) return
    eventLoopStarted = true
    const ac = new AbortController()
    eventLoopAbort = ac
    void (async () => {
      try {
        for await (const event of board.events({ all: true }, { signal: ac.signal })) {
          if (ac.signal.aborted || closed) break
          handleBoardEvent(event)
        }
      } catch {
        // Closed or aborted.
      }
    })()
  }

  async function handleRequest(conn: ClientConn, req: JsonRpcRequest): Promise<unknown> {
    const { method, params } = req

    if (method === 'ping') {
      return {}
    }

    if (method === 'initialize') {
      const p = params as InitializeParams | undefined
      if (!p || !Array.isArray(p.protocolVersions) || typeof p.clientId !== 'string') {
        throw new HostRpcError(JsonRpcErrorCodes.InvalidParams, 'initialize requires protocolVersions[] and clientId')
      }
      let negotiated: string | undefined
      try {
        negotiated = negotiateProtocolVersion(p.protocolVersions)
      } catch (err) {
        throw new HostRpcError(JsonRpcErrorCodes.InvalidParams, err instanceof Error ? err.message : String(err))
      }
      if (!negotiated) {
        throw new HostRpcError(AhpErrorCodes.UnsupportedProtocolVersion, 'Unsupported protocol version', {
          supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
        })
      }
      conn.clientId = p.clientId
      conn.initialized = true
      ensureEventLoop()

      const snapshots: Snapshot[] = []
      for (const uri of p.initialSubscriptions ?? []) {
        const snap = await buildSnapshot(uri)
        conn.subscriptions.add(uri)
        snapshots.push(snap)
      }

      const result: InitializeResult = {
        protocolVersion: negotiated,
        serverSeq: seq,
        serverInfo: { name: '@vercel/board', version: VERSION, title: displayName },
        snapshots,
      }
      return result
    }

    if (method === 'reconnect') {
      const p = params as ReconnectParams | undefined
      if (!p || typeof p.lastSeenServerSeq !== 'number' || !Array.isArray(p.subscriptions)) {
        throw new HostRpcError(JsonRpcErrorCodes.InvalidParams, 'reconnect requires lastSeenServerSeq and subscriptions[]')
      }
      conn.clientId = p.clientId ?? conn.clientId
      conn.initialized = true
      ensureEventLoop()
      conn.subscriptions.clear()

      const valid: URI[] = []
      const missing: URI[] = []
      const snapshots: Snapshot[] = []

      for (const uri of p.subscriptions) {
        try {
          const snap = await buildSnapshot(uri)
          valid.push(uri)
          conn.subscriptions.add(uri)
          snapshots.push(snap)
        } catch (err) {
          if (err instanceof HostRpcError && (err.code === AhpErrorCodes.SessionNotFound || err.code === AhpErrorCodes.NotFound)) {
            missing.push(uri)
          } else {
            throw err
          }
        }
      }

      const oldestSeq = replayBuffer[0]?.serverSeq
      const canReplay =
        p.lastSeenServerSeq === seq ||
        (oldestSeq !== undefined && p.lastSeenServerSeq >= oldestSeq - 1 && p.lastSeenServerSeq <= seq)

      if (canReplay) {
        const validSet = new Set(valid)
        const actions = replayBuffer.filter(
          (env) => env.serverSeq > p.lastSeenServerSeq && validSet.has(env.channel),
        )
        const result: ReconnectResult = {
          type: 'replay' as ReconnectResultType.Replay,
          actions,
          missing,
        }
        return result
      }

      const result: ReconnectResult = {
        type: 'snapshot' as ReconnectResultType.Snapshot,
        snapshots,
      }
      return result
    }

    if (!conn.initialized) {
      throw new HostRpcError(JsonRpcErrorCodes.InvalidRequest, 'Client must initialize before calling other methods')
    }

    if (method === 'subscribe') {
      const p = params as SubscribeParams | undefined
      if (!p || typeof p.channel !== 'string') {
        throw new HostRpcError(JsonRpcErrorCodes.InvalidParams, 'subscribe requires channel')
      }
      const snapshot = await buildSnapshot(p.channel)
      conn.subscriptions.add(p.channel)
      const result: SubscribeResult = { snapshot }
      return result
    }

    if (method === 'listSessions') {
      const p = (params ?? {}) as ListSessionsParams
      const page = await board.channels({
        ...(p.limit !== undefined ? { limit: p.limit } : {}),
        ...(p.cursor !== undefined ? { after: p.cursor } : {}),
      })
      const nowIso = new Date().toISOString()
      const result: ListSessionsResult = {
        items: page.channels.map((ch) => channelToSessionSummary(ch, provider, nowIso)),
        ...(page.next ? { nextCursor: page.next } : {}),
      }
      return result
    }

    if (method === 'createSession') {
      const p = params as CreateSessionParams | undefined
      if (!p || typeof p.channel !== 'string') {
        throw new HostRpcError(JsonRpcErrorCodes.InvalidParams, 'createSession requires channel')
      }
      const parsed = parseAhpUri(p.channel)
      if (parsed.kind !== 'session') {
        throw new HostRpcError(JsonRpcErrorCodes.InvalidParams, 'createSession channel must be an ahp-session:/ URI')
      }
      const res = await board.createChannel(parsed.id)
      if (!res.created) {
        throw new HostRpcError(AhpErrorCodes.SessionAlreadyExists, `Session already exists: ${p.channel}`)
      }
      const summary = channelToSessionSummary(res.channel, p.provider ?? provider, new Date().toISOString())
      emitNotification(AHP_ROOT_URI, 'root/sessionAdded', { summary })
      const all = await board.channels({ limit: 500 })
      emitAction(AHP_ROOT_URI, {
        type: 'root/activeSessionsChanged' as ActionType.RootActiveSessionsChanged,
        activeSessions: all.channels.length,
      })
      return null
    }

    if (method === 'createChat') {
      const p = params as CreateChatParams | undefined
      if (!p || typeof p.channel !== 'string' || typeof p.chat !== 'string') {
        throw new HostRpcError(JsonRpcErrorCodes.InvalidParams, 'createChat requires channel and chat URIs')
      }
      const parsedSession = parseAhpUri(p.channel)
      if (parsedSession.kind !== 'session') {
        throw new HostRpcError(JsonRpcErrorCodes.InvalidParams, 'createChat channel must be an ahp-session:/ URI')
      }
      const parsedChat = parseAhpUri(p.chat)
      if (parsedChat.kind !== 'chat') {
        throw new HostRpcError(JsonRpcErrorCodes.InvalidParams, 'createChat chat must be an ahp-chat:/ URI')
      }
      if (chatAliases.has(p.chat)) {
        throw new HostRpcError(AhpErrorCodes.AlreadyExists, `Chat already exists: ${p.chat}`)
      }
      const text = p.initialMessage?.text ?? 'New chat'
      const key = markWritePending(`channel:${parsedSession.id}`, text)
      let msg: MessageView
      try {
        msg = await board.post(parsedSession.id, text)
        settleWrite(key, msg.id)
      } catch (err) {
        settleWrite(key)
        throw err
      }
      chatAliases.set(p.chat, msg.id)
      threadToChatUri.set(msg.id, p.chat)
      const summary: ChatSummary = {
        resource: p.chat,
        title: titleFromText(msg.text, msg.id),
        status: SESSION_STATUS_IDLE,
        modifiedAt: msg.createdAt,
      }
      emitAction(sessionUri(parsedSession.id), { type: 'session/chatAdded' as ActionType.SessionChatAdded, summary })
      return null
    }

    if (method === 'fetchTurns') {
      const p = params as FetchTurnsParams | undefined
      if (!p || typeof p.channel !== 'string') {
        throw new HostRpcError(JsonRpcErrorCodes.InvalidParams, 'fetchTurns requires channel')
      }
      const threadId = resolveThreadId(p.channel)
      if (!threadId) {
        throw new HostRpcError(JsonRpcErrorCodes.InvalidParams, 'fetchTurns channel must be an ahp-chat:/ URI')
      }
      await board.thread(threadId)
      const result: FetchTurnsResult = {}
      return result
    }

    throw new HostRpcError(JsonRpcErrorCodes.MethodNotFound, `Unknown method: ${method}`)
  }

  async function handleNotification(conn: ClientConn, notif: JsonRpcNotification): Promise<void> {
    if (!conn.initialized) return

    if (notif.method === 'unsubscribe') {
      const p = notif.params as UnsubscribeParams | undefined
      if (p && typeof p.channel === 'string') {
        conn.subscriptions.delete(p.channel)
      }
      return
    }

    if (notif.method === 'dispatchAction') {
      const p = notif.params as DispatchActionParams | undefined
      if (!p || typeof p.channel !== 'string' || !p.action) return
      const parsed = parseAhpUri(p.channel)
      const origin =
        conn.clientId && p.clientSeq !== undefined
          ? { clientId: conn.clientId, clientSeq: p.clientSeq }
          : undefined

      if (parsed.kind === 'chat' && p.action.type === 'chat/turnStarted') {
        const threadId = resolveThreadId(p.channel)
        if (!threadId) return
        const action = p.action as ChatTurnStartedAction
        const key = markWritePending(`thread:${threadId}`, action.message.text)
        let msg: MessageView
        try {
          msg = await board.reply(threadId, action.message.text)
          settleWrite(key, msg.id)
        } catch (err) {
          settleWrite(key)
          throw err
        }
        const turnId = action.turnId || msg.id
        const resolvedChatUri = chatUriForThread(threadId)
        emitAction(
          resolvedChatUri,
          {
            type: 'chat/turnStarted' as ActionType.ChatTurnStarted,
            turnId,
            startedAt: msg.createdAt,
            message: {
              ...action.message,
              _meta: { ...action.message._meta, boardMessageId: msg.id, by: msg.by.actor, channel: msg.channel },
            },
          },
          origin,
        )
        emitAction(resolvedChatUri, { type: 'chat/turnComplete' as ActionType.ChatTurnComplete, turnId, duration: 0 })
        emitAction(sessionUri(msg.channel), {
          type: 'session/chatUpdated' as ActionType.SessionChatUpdated,
          chat: resolvedChatUri,
          changes: { modifiedAt: msg.createdAt },
        })
        return
      }

      emitAction(p.channel, p.action, origin)
    }
  }

  async function driveConnection(conn: ClientConn) {
    try {
      while (!conn.closed && !closed) {
        const frame = await conn.transport.recv()
        if (frame === null) break
        const msg = decodeFrame(frame)
        if (!msg) continue

        if ('method' in msg && 'id' in msg) {
          const req = msg as JsonRpcRequest
          void handleRequest(conn, req).then(
            (result) => {
              safeSend(conn, { jsonrpc: '2.0', id: req.id, result })
            },
            (err: unknown) => {
              const rpcErr =
                err instanceof HostRpcError
                  ? err
                  : new HostRpcError(
                      JsonRpcErrorCodes.InternalError,
                      err instanceof Error ? err.message : String(err),
                    )
              safeSend(conn, {
                jsonrpc: '2.0',
                id: req.id,
                error: {
                  code: rpcErr.code,
                  message: rpcErr.message,
                  ...(rpcErr.data !== undefined ? { data: rpcErr.data } : {}),
                },
              })
              if (rpcErr.code === AhpErrorCodes.UnsupportedProtocolVersion) {
                queueMicrotask(() => {
                  conn.closed = true
                  void Promise.resolve(conn.transport.close()).catch(() => {})
                })
              }
            },
          )
        } else if ('method' in msg) {
          void handleNotification(conn, msg as JsonRpcNotification).catch(() => {})
        }
      }
    } catch {
      // Transport errored or closed.
    } finally {
      conn.closed = true
      clients.delete(conn)
    }
  }

  return {
    get serverSeq() {
      return seq
    },

    connect(transport: AhpTransport): AhpConnection {
      const conn: ClientConn = {
        transport,
        clientId: null,
        initialized: false,
        subscriptions: new Set(),
        closed: false,
      }
      clients.add(conn)
      void driveConnection(conn)

      return {
        async close() {
          if (conn.closed) return
          conn.closed = true
          clients.delete(conn)
          await conn.transport.close()
        },
      }
    },

    async close() {
      if (closed) return
      closed = true
      eventLoopAbort?.abort()
      const closing = [...clients].map(async (client) => {
        client.closed = true
        await Promise.resolve(client.transport.close()).catch(() => {})
      })
      clients.clear()
      await Promise.all(closing)
    },
  }
}
