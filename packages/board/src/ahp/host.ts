import type { BoardEventView, ChannelView, MessageView, ThreadSummaryView } from '../api/routes.ts'
import { BoardError, type BoardClient } from '../client/client.ts'
import { VERSION } from '../version.ts'
import {
  AHP_PROTOCOL_VERSIONS,
  AHP_ROOT_URI,
  AhpErrorCodes,
  AhpProtocolError,
  JsonRpcErrorCodes,
  SessionStatus,
  chatUri,
  negotiateProtocolVersion,
  parseAhpUri,
  sessionUri,
  type ActionEnvelope,
  type AhpAction,
  type AhpTransport,
  type AhpUri,
  type ChatAction,
  type ChatState,
  type ChatSummary,
  type CreateChatParams,
  type CreateChatResult,
  type CreateSessionParams,
  type CreateSessionResult,
  type DispatchActionParams,
  type FetchTurnsParams,
  type FetchTurnsResult,
  type InitializeParams,
  type InitializeResult,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type ListSessionsParams,
  type ListSessionsResult,
  type ReconnectParams,
  type ReconnectResult,
  type RootState,
  type SessionState,
  type SessionSummary,
  type Snapshot,
  type SubscribeParams,
  type SubscribeResult,
  type Turn,
  type UnsubscribeParams,
} from './protocol.ts'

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
  close(): void
}

export type AhpHost = {
  /** Attaches a client transport to this AHP host. */
  connect(transport: AhpTransport): AhpConnection
  /** Current authoritative server sequence number. */
  readonly serverSeq: number
  /** Stops the board event stream and closes all connected clients. */
  close(): void
}

type ClientConn = {
  transport: AhpTransport
  clientId: string | null
  initialized: boolean
  subscriptions: Set<AhpUri>
}

const ISO_EPOCH = new Date(0).toISOString()

function messageToTurn(msg: MessageView): Turn {
  const isProfile = msg.by.profile !== null
  return {
    id: msg.id,
    startedAt: msg.createdAt,
    message: {
      text: msg.text,
      origin: { kind: isProfile ? 'agent' : 'user' },
      _meta: { boardMessageId: msg.id, by: msg.by.actor, channel: msg.channel },
    },
    responseParts: [],
    state: 'complete',
    usage: undefined,
  }
}

function titleFromText(text: string, fallback: string): string {
  const firstLine = text.trim().split('\n')[0]?.trim() ?? ''
  if (!firstLine) return fallback
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine
}

function threadToChatSummary(summary: ThreadSummaryView): ChatSummary {
  const modifiedAt = summary.last?.createdAt ?? summary.message.createdAt
  return {
    resource: chatUri(summary.message.id),
    title: titleFromText(summary.message.text, summary.message.id),
    status: SessionStatus.Idle,
    modifiedAt,
  }
}

function channelToSessionSummary(channel: ChannelView, provider: string, nowIso: string): SessionSummary {
  const ts = nowIso
  return {
    resource: sessionUri(channel.path),
    provider,
    title: channel.path,
    status: SessionStatus.Idle,
    createdAt: ts,
    modifiedAt: ts,
  }
}

/**
 * Exposes a `board()` handle as an AHP 1.1.0 server:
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

  const nextSeq = () => ++seq

  const emitAction = (channel: AhpUri, action: AhpAction, origin?: { clientId: string; clientSeq?: number }): ActionEnvelope => {
    const envelope: ActionEnvelope = {
      channel,
      action,
      serverSeq: nextSeq(),
      ...(origin ? { origin } : {}),
    }
    if (maxReplaySize > 0) {
      replayBuffer.push(envelope)
      if (replayBuffer.length > maxReplaySize) {
        replayBuffer.splice(0, replayBuffer.length - maxReplaySize)
      }
    }
    const notification: JsonRpcNotification<'action', ActionEnvelope> = {
      jsonrpc: '2.0',
      method: 'action',
      params: envelope,
    }
    for (const client of clients) {
      if (client.initialized && client.subscriptions.has(channel)) {
        client.transport.send(notification)
      }
    }
    return envelope
  }

  const emitNotification = (channel: AhpUri, method: string, params: Record<string, unknown>) => {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      params: { channel, ...params },
    }
    for (const client of clients) {
      if (client.initialized && client.subscriptions.has(channel)) {
        client.transport.send(notification)
      }
    }
  }

  async function buildSnapshot(uri: AhpUri): Promise<Snapshot> {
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
        throw new AhpProtocolError(AhpErrorCodes.SessionNotFound, `Session not found: ${uri}`)
      }
      const threads = await board.threads({ channel: channelPath, limit: 100 })
      const chats = threads.threads.map(threadToChatSummary)
      const nowIso = chats[0]?.modifiedAt ?? ISO_EPOCH
      const state: SessionState = {
        resource: sessionUri(channelPath),
        provider,
        title: channelPath,
        status: SessionStatus.Idle,
        createdAt: nowIso,
        modifiedAt: nowIso,
        lifecycle: 'ready',
        activeClients: [],
        chats,
        ...(chats[0] ? { defaultChat: chats[0].resource } : {}),
      }
      return { resource: sessionUri(channelPath), state, fromSeq: seq }
    }

    if (parsed.kind === 'chat') {
      const threadId = parsed.id
      try {
        const view = await board.thread(threadId)
        const turns = [view.message, ...view.replies].map(messageToTurn)
        const modifiedAt = view.replies.at(-1)?.createdAt ?? view.message.createdAt
        const state: ChatState = {
          resource: chatUri(view.message.id),
          title: titleFromText(view.message.text, view.message.id),
          status: SessionStatus.Idle,
          modifiedAt,
          turns,
        }
        return { resource: chatUri(view.message.id), state, fromSeq: seq }
      } catch (err) {
        if (err instanceof BoardError && err.status === 404) {
          throw new AhpProtocolError(AhpErrorCodes.NotFound, `Chat not found: ${uri}`)
        }
        throw err
      }
    }

    throw new AhpProtocolError(AhpErrorCodes.NotFound, `Unsupported channel URI: ${uri}`)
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
        const chat: ChatSummary = {
          resource: chatUri(msg.id),
          title: titleFromText(msg.text, msg.id),
          status: SessionStatus.Idle,
          modifiedAt: msg.createdAt,
        }
        emitAction(sUri, { type: 'session/chatAdded', chat })
        emitNotification(AHP_ROOT_URI, 'root/sessionSummaryChanged', {
          session: sUri,
          changes: { modifiedAt: msg.createdAt },
        })
      } else {
        const rootId = msg.re
        const cUri = chatUri(rootId)
        const turn = messageToTurn(msg)
        emitAction(cUri, {
          type: 'chat/turnStarted',
          turnId: turn.id,
          startedAt: msg.createdAt,
          message: turn.message,
        })
        emitAction(cUri, {
          type: 'chat/turnComplete',
          turnId: turn.id,
          state: 'complete',
        })
        emitAction(sUri, {
          type: 'session/chatUpdated',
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
        throw new AhpProtocolError(JsonRpcErrorCodes.InvalidParams, 'initialize requires protocolVersions[] and clientId')
      }
      const negotiated = negotiateProtocolVersion(p.protocolVersions, ['1.0.0'])
      if (!negotiated) {
        throw new AhpProtocolError(AhpErrorCodes.UnsupportedProtocolVersion, 'Unsupported protocol version', {
          supportedVersions: [...AHP_PROTOCOL_VERSIONS],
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
        throw new AhpProtocolError(JsonRpcErrorCodes.InvalidParams, 'reconnect requires lastSeenServerSeq and subscriptions[]')
      }
      conn.clientId = p.clientId ?? conn.clientId
      conn.initialized = true
      ensureEventLoop()
      conn.subscriptions.clear()

      const valid: AhpUri[] = []
      const missing: AhpUri[] = []
      const snapshots: Snapshot[] = []

      for (const uri of p.subscriptions) {
        try {
          const snap = await buildSnapshot(uri)
          valid.push(uri)
          conn.subscriptions.add(uri)
          snapshots.push(snap)
        } catch (err) {
          if (err instanceof AhpProtocolError && (err.code === AhpErrorCodes.SessionNotFound || err.code === AhpErrorCodes.NotFound)) {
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
          type: 'replay',
          actions,
          ...(missing.length > 0 ? { missing } : {}),
        }
        return result
      }

      const result: ReconnectResult = {
        type: 'snapshot',
        snapshots,
        ...(missing.length > 0 ? { missing } : {}),
      }
      return result
    }

    if (!conn.initialized) {
      throw new AhpProtocolError(JsonRpcErrorCodes.InvalidRequest, 'Client must initialize before calling other methods')
    }

    if (method === 'subscribe') {
      const p = params as SubscribeParams | undefined
      if (!p || typeof p.channel !== 'string') {
        throw new AhpProtocolError(JsonRpcErrorCodes.InvalidParams, 'subscribe requires channel')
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
        throw new AhpProtocolError(JsonRpcErrorCodes.InvalidParams, 'createSession requires channel')
      }
      const parsed = parseAhpUri(p.channel)
      const channelPath =
        parsed.kind === 'session'
          ? parsed.id
          : (p.title?.trim().toLowerCase().replace(/[^a-z0-9/_-]+/g, '-') || `session-${Date.now()}`)

      const res = await board.createChannel(channelPath)
      if (!res.created && parsed.kind === 'session') {
        throw new AhpProtocolError(AhpErrorCodes.SessionAlreadyExists, `Session already exists: ${p.channel}`)
      }
      const summary = channelToSessionSummary(res.channel, p.provider ?? provider, new Date().toISOString())
      emitNotification(AHP_ROOT_URI, 'root/sessionAdded', { summary })
      const all = await board.channels({ limit: 500 })
      emitAction(AHP_ROOT_URI, { type: 'root/activeSessionsChanged', activeSessions: all.channels.length })
      const result: CreateSessionResult = {
        resource: summary.resource,
        summary,
      }
      return result
    }

    if (method === 'createChat') {
      const p = params as CreateChatParams | undefined
      if (!p || typeof p.channel !== 'string') {
        throw new AhpProtocolError(JsonRpcErrorCodes.InvalidParams, 'createChat requires channel')
      }
      const parsed = parseAhpUri(p.channel)
      if (parsed.kind !== 'session') {
        throw new AhpProtocolError(JsonRpcErrorCodes.InvalidParams, 'createChat channel must be an ahp-session:/ URI')
      }
      const text = p.message?.text ?? p.title ?? 'New chat'
      const key = markWritePending(`channel:${parsed.id}`, text)
      let msg: MessageView
      try {
        msg = await board.post(parsed.id, text)
        settleWrite(key, msg.id)
      } catch (err) {
        settleWrite(key)
        throw err
      }
      const summary: ChatSummary = {
        resource: chatUri(msg.id),
        title: p.title ?? titleFromText(msg.text, msg.id),
        status: SessionStatus.Idle,
        modifiedAt: msg.createdAt,
      }
      emitAction(sessionUri(parsed.id), { type: 'session/chatAdded', chat: summary })
      const result: CreateChatResult = {
        resource: summary.resource,
        summary,
      }
      return result
    }

    if (method === 'fetchTurns') {
      const p = params as FetchTurnsParams | undefined
      if (!p || typeof p.channel !== 'string') {
        throw new AhpProtocolError(JsonRpcErrorCodes.InvalidParams, 'fetchTurns requires channel')
      }
      const parsed = parseAhpUri(p.channel)
      if (parsed.kind !== 'chat') {
        throw new AhpProtocolError(JsonRpcErrorCodes.InvalidParams, 'fetchTurns channel must be an ahp-chat:/ URI')
      }
      const view = await board.thread(parsed.id, {
        ...(p.limit !== undefined ? { limit: p.limit } : {}),
      })
      const result: FetchTurnsResult = {
        turns: [view.message, ...view.replies].map(messageToTurn),
      }
      return result
    }

    throw new AhpProtocolError(JsonRpcErrorCodes.MethodNotFound, `Unknown method: ${method}`)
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
      const origin = conn.clientId
        ? { clientId: conn.clientId, ...(p.clientSeq !== undefined ? { clientSeq: p.clientSeq } : {}) }
        : undefined

      if (parsed.kind === 'chat' && p.action.type === 'chat/turnStarted') {
        const action = p.action as Extract<ChatAction, { type: 'chat/turnStarted' }>
        const key = markWritePending(`thread:${parsed.id}`, action.message.text)
        let msg: MessageView
        try {
          msg = await board.reply(parsed.id, action.message.text)
          settleWrite(key, msg.id)
        } catch (err) {
          settleWrite(key)
          throw err
        }
        const turnId = action.turnId || msg.id
        emitAction(
          p.channel,
          {
            type: 'chat/turnStarted',
            turnId,
            startedAt: msg.createdAt,
            message: {
              ...action.message,
              _meta: { ...action.message._meta, boardMessageId: msg.id, by: msg.by.actor, channel: msg.channel },
            },
          },
          origin,
        )
        emitAction(p.channel, { type: 'chat/turnComplete', turnId, state: 'complete' })
        emitAction(sessionUri(msg.channel), {
          type: 'session/chatUpdated',
          chat: p.channel,
          changes: { modifiedAt: msg.createdAt },
        })
        return
      }

      // Echo other recognized state actions for multi-client convergence.
      emitAction(p.channel, p.action, origin)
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
      }
      clients.add(conn)

      const offMsg = transport.onMessage((msg: JsonRpcMessage) => {
        if ('method' in msg && 'id' in msg) {
          const req = msg as JsonRpcRequest
          void handleRequest(conn, req).then(
            (result) => {
              transport.send({ jsonrpc: '2.0', id: req.id, result })
            },
            (err: unknown) => {
              const protoErr =
                err instanceof AhpProtocolError
                  ? err
                  : new AhpProtocolError(
                      JsonRpcErrorCodes.InternalError,
                      err instanceof Error ? err.message : String(err),
                    )
              transport.send({
                jsonrpc: '2.0',
                id: req.id,
                error: {
                  code: protoErr.code,
                  message: protoErr.message,
                  ...(protoErr.data !== undefined ? { data: protoErr.data } : {}),
                },
              })
              if (protoErr.code === AhpErrorCodes.UnsupportedProtocolVersion) {
                queueMicrotask(() => transport.close())
              }
            },
          )
        } else if ('method' in msg) {
          void handleNotification(conn, msg as JsonRpcNotification).catch(() => {
            // Fire-and-forget notifications never emit responses.
          })
        }
      })

      const offClose = transport.onClose(() => {
        clients.delete(conn)
      })

      return {
        close() {
          offMsg()
          offClose()
          clients.delete(conn)
          transport.close()
        },
      }
    },

    close() {
      if (closed) return
      closed = true
      eventLoopAbort?.abort()
      for (const client of [...clients]) {
        client.transport.close()
      }
      clients.clear()
    },
  }
}
