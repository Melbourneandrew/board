import { VERSION } from '../version.ts'
import {
  AHP_PROTOCOL_VERSIONS,
  AHP_ROOT_URI,
  AhpProtocolError,
  reduceChannelState,
  type ActionEnvelope,
  type AhpAction,
  type AhpTransport,
  type AhpUri,
  type ChannelState,
  type CreateChatParams,
  type CreateChatResult,
  type CreateSessionParams,
  type CreateSessionResult,
  type FetchTurnsParams,
  type FetchTurnsResult,
  type Implementation,
  type InitializeResult,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcResponse,
  type ListSessionsResult,
  type ReconnectResult,
  type SubscribeResult,
} from './protocol.ts'

export type AhpClientOptions = {
  transport: AhpTransport
  clientId?: string
  clientInfo?: Implementation
  protocolVersions?: readonly string[]
}

export type AhpClient = {
  readonly clientId: string
  readonly protocolVersion: string | null
  readonly lastSeenServerSeq: number
  /** Performs the `initialize` handshake and populates local state from `initialSubscriptions`. */
  initialize(opts?: { initialSubscriptions?: AhpUri[]; locale?: string }): Promise<InitializeResult>
  /** Sends a `ping` request. Valid before or after `initialize`. */
  ping(): Promise<void>
  /** Reconnects and reconciles missed actions or fresh snapshots for current subscriptions. */
  reconnect(subscriptions?: AhpUri[]): Promise<ReconnectResult>
  /** Lists sessions from `ahp-root://`. */
  listSessions(opts?: { limit?: number; cursor?: string }): Promise<ListSessionsResult>
  /** Creates a session on the host. */
  createSession(params: CreateSessionParams): Promise<CreateSessionResult>
  /** Creates a chat inside a session. */
  createChat(params: CreateChatParams): Promise<CreateChatResult>
  /** Fetches historical turns for a chat channel. */
  fetchTurns(params: FetchTurnsParams): Promise<FetchTurnsResult>
  /** Subscribes to a channel URI and stores its initial snapshot. */
  subscribe<S extends ChannelState = ChannelState>(channel: AhpUri): Promise<SubscribeResult<S>>
  /** Unsubscribes from a channel URI and removes it from local subscriptions. */
  unsubscribe(channel: AhpUri): void
  /** Dispatches a fire-and-forget action on a channel. */
  dispatchAction(channel: AhpUri, action: AhpAction): number
  /** Reads the current reduced local state for a subscribed channel. */
  getState<S extends ChannelState = ChannelState>(channel: AhpUri): S | undefined
  /** Subscribes to incoming authoritative `action` envelopes. */
  onAction(listener: (envelope: ActionEnvelope) => void): () => void
  /** Subscribes to non-action protocol notifications (e.g. `root/sessionAdded`). */
  onNotification(listener: (method: string, params: Record<string, unknown>) => void): () => void
  /** Subscribes to local state changes for any channel. */
  onStateChange(listener: (channel: AhpUri, state: ChannelState) => void): () => void
  /** Closes the transport and rejects any pending requests. */
  close(): void
}

type PendingRequest = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

function defaultClientId(): string {
  return `board-ahp-${Math.random().toString(36).slice(2, 10)}`
}

export function createAhpClient(options: AhpClientOptions): AhpClient {
  const { transport } = options
  const clientId = options.clientId ?? defaultClientId()
  const clientInfo: Implementation = options.clientInfo ?? {
    name: '@vercel/board',
    version: VERSION,
  }
  const offeredVersions = [...(options.protocolVersions ?? AHP_PROTOCOL_VERSIONS)]

  let nextRequestId = 1
  let clientSeq = 0
  let negotiatedVersion: string | null = null
  let lastSeenSeq = 0

  const pending = new Map<string | number, PendingRequest>()
  const states = new Map<AhpUri, ChannelState>()
  const subscriptions = new Set<AhpUri>()

  const actionListeners = new Set<(env: ActionEnvelope) => void>()
  const notifListeners = new Set<(method: string, params: Record<string, unknown>) => void>()
  const stateListeners = new Set<(channel: AhpUri, state: ChannelState) => void>()

  const applyEnvelope = (envelope: ActionEnvelope) => {
    if (envelope.serverSeq > lastSeenSeq) {
      lastSeenSeq = envelope.serverSeq
    }
    const prev = states.get(envelope.channel)
    if (prev !== undefined) {
      const next = reduceChannelState(envelope.channel, prev, envelope.action)
      if (next !== prev) {
        states.set(envelope.channel, next)
        for (const fn of stateListeners) fn(envelope.channel, next)
      }
    }
    for (const fn of actionListeners) fn(envelope)
  }

  const offMsg = transport.onMessage((msg: JsonRpcMessage) => {
    if ('id' in msg && !('method' in msg)) {
      const resp = msg as JsonRpcResponse
      const entry = resp.id !== null ? pending.get(resp.id) : undefined
      if (!entry) return
      pending.delete(resp.id!)
      if ('error' in resp) {
        entry.reject(new AhpProtocolError(resp.error.code, resp.error.message, resp.error.data))
      } else {
        entry.resolve(resp.result)
      }
      return
    }

    if ('method' in msg && !('id' in msg)) {
      const notif = msg as JsonRpcNotification
      if (notif.method === 'action' && notif.params && typeof notif.params === 'object') {
        applyEnvelope(notif.params as ActionEnvelope)
        return
      }
      const params = (notif.params ?? {}) as Record<string, unknown>
      for (const fn of notifListeners) fn(notif.method, params)
    }
  })

  const offClose = transport.onClose(() => {
    for (const [, entry] of pending) {
      entry.reject(new Error('AHP transport closed'))
    }
    pending.clear()
  })

  function request<R>(method: string, params: Record<string, unknown>): Promise<R> {
    const id = nextRequestId++
    return new Promise<R>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      transport.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  return {
    clientId,
    get protocolVersion() {
      return negotiatedVersion
    },
    get lastSeenServerSeq() {
      return lastSeenSeq
    },

    async initialize(opts = {}) {
      const result = await request<InitializeResult>('initialize', {
        channel: AHP_ROOT_URI,
        protocolVersions: offeredVersions,
        clientId,
        clientInfo,
        ...(opts.initialSubscriptions ? { initialSubscriptions: opts.initialSubscriptions } : {}),
        ...(opts.locale ? { locale: opts.locale } : {}),
      })
      negotiatedVersion = result.protocolVersion
      lastSeenSeq = result.serverSeq
      for (const snap of result.snapshots) {
        subscriptions.add(snap.resource)
        states.set(snap.resource, snap.state)
        for (const fn of stateListeners) fn(snap.resource, snap.state)
      }
      return result
    },

    async ping() {
      await request<Record<string, never>>('ping', { channel: AHP_ROOT_URI })
    },

    async reconnect(subs) {
      const list = subs ?? [...subscriptions]
      const result = await request<ReconnectResult>('reconnect', {
        channel: AHP_ROOT_URI,
        clientId,
        lastSeenServerSeq: lastSeenSeq,
        subscriptions: list,
      })
      if (result.missing) {
        for (const uri of result.missing) {
          subscriptions.delete(uri)
          states.delete(uri)
        }
      }
      if (result.type === 'replay') {
        for (const env of result.actions) {
          applyEnvelope(env)
        }
      } else {
        for (const snap of result.snapshots) {
          if (snap.fromSeq > lastSeenSeq) lastSeenSeq = snap.fromSeq
          subscriptions.add(snap.resource)
          states.set(snap.resource, snap.state)
          for (const fn of stateListeners) fn(snap.resource, snap.state)
        }
      }
      return result
    },

    listSessions(opts = {}) {
      return request<ListSessionsResult>('listSessions', {
        channel: AHP_ROOT_URI,
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
      })
    },

    createSession(params) {
      return request<CreateSessionResult>('createSession', params as unknown as Record<string, unknown>)
    },

    createChat(params) {
      return request<CreateChatResult>('createChat', params as unknown as Record<string, unknown>)
    },

    fetchTurns(params) {
      return request<FetchTurnsResult>('fetchTurns', params as unknown as Record<string, unknown>)
    },

    async subscribe<S extends ChannelState = ChannelState>(channel: AhpUri) {
      const result = await request<SubscribeResult<S>>('subscribe', { channel })
      subscriptions.add(channel)
      if (result.snapshot.fromSeq > lastSeenSeq) lastSeenSeq = result.snapshot.fromSeq
      states.set(channel, result.snapshot.state)
      for (const fn of stateListeners) fn(channel, result.snapshot.state)
      return result
    },

    unsubscribe(channel: AhpUri) {
      subscriptions.delete(channel)
      states.delete(channel)
      transport.send({
        jsonrpc: '2.0',
        method: 'unsubscribe',
        params: { channel },
      })
    },

    dispatchAction(channel: AhpUri, action: AhpAction) {
      const seqNum = ++clientSeq
      transport.send({
        jsonrpc: '2.0',
        method: 'dispatchAction',
        params: { channel, action, clientSeq: seqNum },
      })
      return seqNum
    },

    getState<S extends ChannelState = ChannelState>(channel: AhpUri): S | undefined {
      return states.get(channel) as S | undefined
    },

    onAction(listener) {
      actionListeners.add(listener)
      return () => actionListeners.delete(listener)
    },

    onNotification(listener) {
      notifListeners.add(listener)
      return () => notifListeners.delete(listener)
    },

    onStateChange(listener) {
      stateListeners.add(listener)
      return () => stateListeners.delete(listener)
    },

    close() {
      offMsg()
      offClose()
      transport.close()
    },
  }
}
