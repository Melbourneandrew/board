/**
 * Agent Host Protocol (AHP 1.1.0) wire types, error codes, URI helpers,
 * SemVer version negotiation, transport abstractions, and pure reducers.
 *
 * Isomorphic: imports nothing from Node.
 */

export const AHP_PROTOCOL_VERSIONS = ['1.1.0', '1.0.0'] as const
export const AHP_ROOT_URI = 'ahp-root://' as const
export const AHP_AUTOMATIONS_URI = 'ahp-automations://' as const

export type AhpUri = string

export const JsonRpcErrorCodes = {
  ParseError: -32700,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
} as const

export const AhpErrorCodes = {
  SessionNotFound: -32001,
  ProviderNotFound: -32002,
  SessionAlreadyExists: -32003,
  TurnInProgress: -32004,
  UnsupportedProtocolVersion: -32005,
  AuthRequired: -32007,
  NotFound: -32008,
  PermissionDenied: -32009,
  AlreadyExists: -32010,
  Conflict: -32011,
  TcpConnectionOpenFailed: -32012,
} as const

export type JsonRpcErrorCode = (typeof JsonRpcErrorCodes)[keyof typeof JsonRpcErrorCodes]
export type AhpErrorCode = (typeof AhpErrorCodes)[keyof typeof AhpErrorCodes]

export const SessionStatus = {
  Idle: 1,
  Error: 1 << 1,
  InProgress: 1 << 3,
  InputNeeded: (1 << 3) | (1 << 4),
  IsRead: 1 << 5,
  IsArchived: 1 << 6,
} as const

export type SessionStatusValue = number
export type SessionLifecycle = 'creating' | 'ready' | 'failed'
export type TurnState = 'complete' | 'cancelled' | 'error'
export type MessageKind = 'user' | 'agent' | 'tool' | 'automation' | 'systemNotification'
export type ChatInteractivity = 'full' | 'read-only' | 'hidden'

// --- JSON-RPC 2.0 wire framing -----------------------------------------------

export type JsonRpcId = string | number

export type JsonRpcRequest<M extends string = string, P = unknown> = {
  jsonrpc: '2.0'
  id: JsonRpcId
  method: M
  params: P
}

export type JsonRpcNotification<M extends string = string, P = unknown> = {
  jsonrpc: '2.0'
  method: M
  params: P
}

export type JsonRpcErrorObject = {
  code: number
  message: string
  data?: unknown
}

export type JsonRpcSuccessResponse<R = unknown> = {
  jsonrpc: '2.0'
  id: JsonRpcId
  result: R
}

export type JsonRpcErrorResponse = {
  jsonrpc: '2.0'
  id: JsonRpcId | null
  error: JsonRpcErrorObject
}

export type JsonRpcResponse<R = unknown> = JsonRpcSuccessResponse<R> | JsonRpcErrorResponse

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse

export class AhpProtocolError extends Error {
  readonly code: number
  readonly data: unknown
  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'AhpProtocolError'
    this.code = code
    this.data = data
  }
}

// --- Channel URI helpers -----------------------------------------------------

export type ParsedAhpUri =
  | { kind: 'root' }
  | { kind: 'automations' }
  | { kind: 'session'; id: string }
  | { kind: 'chat'; id: string }
  | { kind: 'automation-run'; id: string }
  | { kind: 'other'; uri: string }

export const sessionUri = (id: string): AhpUri => `ahp-session:/${encodeURIComponent(id)}`
export const chatUri = (id: string): AhpUri => `ahp-chat:/${encodeURIComponent(id)}`
export const automationRunUri = (id: string): AhpUri => `ahp-automation-run:/${encodeURIComponent(id)}`

export function parseAhpUri(uri: string): ParsedAhpUri {
  if (uri === AHP_ROOT_URI) return { kind: 'root' }
  if (uri === AHP_AUTOMATIONS_URI) return { kind: 'automations' }
  if (uri.startsWith('ahp-session:/')) {
    const raw = uri.slice('ahp-session:/'.length)
    return { kind: 'session', id: safeDecode(raw) }
  }
  if (uri.startsWith('ahp-chat:/')) {
    const raw = uri.slice('ahp-chat:/'.length)
    return { kind: 'chat', id: safeDecode(raw) }
  }
  if (uri.startsWith('ahp-automation-run:/')) {
    const raw = uri.slice('ahp-automation-run:/'.length)
    return { kind: 'automation-run', id: safeDecode(raw) }
  }
  return { kind: 'other', uri }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

// --- Protocol version negotiation (strict SemVer) ----------------------------

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

type SemVer = { major: number; minor: number; patch: number; raw: string }

function parseSemVer(input: string): SemVer | null {
  const match = SEMVER_RE.exec(input)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: input,
  }
}

function compareSemVer(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

function isCaretCompatible(candidate: SemVer, baseline: SemVer): boolean {
  if (baseline.major >= 1) {
    return candidate.major === baseline.major && compareSemVer(candidate, baseline) >= 0
  }
  if (baseline.minor >= 1) {
    return candidate.major === 0 && candidate.minor === baseline.minor && candidate.patch >= baseline.patch
  }
  return candidate.major === 0 && candidate.minor === 0 && candidate.patch === baseline.patch
}

/**
 * Selects the highest offered SemVer within any caret-compatible range of `supported`,
 * returning the exact offered string, or `null` if none match.
 * Throws `AhpProtocolError(InvalidParams)` if an offered version is malformed.
 */
export function negotiateProtocolVersion(
  offered: readonly string[],
  supported: readonly string[] = ['1.0.0'],
): string | null {
  const baselines: SemVer[] = []
  for (const s of supported) {
    const parsed = parseSemVer(s)
    if (parsed) baselines.push(parsed)
  }

  let best: SemVer | null = null
  for (const raw of offered) {
    const parsed = parseSemVer(raw)
    if (!parsed) {
      throw new AhpProtocolError(JsonRpcErrorCodes.InvalidParams, `Malformed protocol version: ${raw}`)
    }
    if (baselines.some((b) => isCaretCompatible(parsed, b))) {
      if (!best || compareSemVer(parsed, best) > 0) best = parsed
    }
  }
  return best ? best.raw : null
}

// --- AHP State & Action types ------------------------------------------------

export type Implementation = {
  name: string
  version?: string
  title?: string
}

export type ErrorInfo = {
  errorType: string
  message: string
  code?: string
}

export type SessionModelInfo = {
  id: string
  name: string
  policyState?: 'enabled' | 'disabled' | 'unconfigured'
}

export type AgentInfo = {
  provider: string
  displayName: string
  description: string
  models: SessionModelInfo[]
}

export type RootState = {
  agents: AgentInfo[]
  activeSessions?: number
  _meta?: Record<string, unknown>
}

export type SessionSummary = {
  resource: AhpUri
  provider: string
  title: string
  status: SessionStatusValue
  createdAt: string
  modifiedAt: string
  activity?: string
}

export type ChatSummary = {
  resource: AhpUri
  title: string
  status: SessionStatusValue
  modifiedAt: string
  activity?: string
  interactivity?: ChatInteractivity
}

export type SessionInputRequest =
  | {
      kind: 'toolConfirmation'
      chat: AhpUri
      turnId: string
      toolCall: ToolCallPendingConfirmationState
    }
  | {
      kind: 'chatInput'
      chat: AhpUri
      request: ChatInputRequest
    }

export type SessionState = {
  resource: AhpUri
  provider: string
  title: string
  status: SessionStatusValue
  createdAt: string
  modifiedAt: string
  activity?: string
  lifecycle: SessionLifecycle
  creationError?: ErrorInfo
  activeClients: { clientId: string; displayName?: string; tools: unknown[] }[]
  chats: ChatSummary[]
  defaultChat?: AhpUri
  inputNeeded?: SessionInputRequest[]
}

export type MessageOrigin = {
  kind: MessageKind
}

export type Message = {
  text: string
  origin: MessageOrigin
  _meta?: Record<string, unknown>
}

export type MarkdownResponsePart = {
  type: 'markdown'
  id: string
  content: string
}

export type ToolCallPendingConfirmationState = {
  status: 'pending-confirmation'
  toolCallId: string
  toolName: string
  displayName: string
  intention?: string
  parameters?: unknown
}

export type ToolCallRunningState = {
  status: 'running'
  toolCallId: string
  toolName: string
  displayName: string
  intention?: string
}

export type ToolCallCompletedState = {
  status: 'completed'
  toolCallId: string
  toolName: string
  displayName: string
  result: { success: boolean; content?: { type: 'text'; text: string }[] }
}

export type ToolCallCancelledState = {
  status: 'cancelled'
  toolCallId: string
  toolName: string
  displayName: string
  reason: string
}

export type ToolCallState =
  | ToolCallPendingConfirmationState
  | ToolCallRunningState
  | ToolCallCompletedState
  | ToolCallCancelledState

export type ToolCallResponsePart = {
  type: 'toolCall'
  id: string
  toolCall: ToolCallState
}

export type ChatInputRequest = {
  id: string
  message?: string
  url?: string
  questions?: { id: string; label: string; kind: string }[]
  answers?: Record<string, unknown>
}

export type InputRequestResponsePart = {
  type: 'inputRequest'
  id: string
  request: ChatInputRequest
}

export type ErrorResponsePart = {
  type: 'error'
  id: string
  error: ErrorInfo
}

export type ResponsePart =
  | MarkdownResponsePart
  | ToolCallResponsePart
  | InputRequestResponsePart
  | ErrorResponsePart

export type Turn = {
  id: string
  startedAt?: string
  duration?: number
  message: Message
  responseParts: ResponsePart[]
  state: TurnState
  usage: undefined
}

export type ActiveTurn = {
  id: string
  startedAt?: string
  message: Message
  responseParts: ResponsePart[]
}

export type ChatState = {
  resource: AhpUri
  title: string
  status: SessionStatusValue
  modifiedAt: string
  activity?: string
  interactivity?: ChatInteractivity
  turns: Turn[]
  turnsNextCursor?: string
  activeTurn?: ActiveTurn
}

export type ChannelState = RootState | SessionState | ChatState | Record<string, unknown>

export type Snapshot<S = ChannelState> = {
  resource: AhpUri
  state: S
  fromSeq: number
}

// --- Actions -----------------------------------------------------------------

export type RootAction =
  | { type: 'root/agentsChanged'; agents: AgentInfo[] }
  | { type: 'root/activeSessionsChanged'; activeSessions: number }

export type SessionAction =
  | { type: 'session/chatAdded'; chat: ChatSummary }
  | { type: 'session/chatUpdated'; chat: AhpUri; changes: Partial<Omit<ChatSummary, 'resource'>> }
  | { type: 'session/chatRemoved'; chat: AhpUri }
  | { type: 'session/defaultChatChanged'; defaultChat?: AhpUri }
  | { type: 'session/titleChanged'; title: string }
  | { type: 'session/isReadChanged'; isRead: boolean }
  | { type: 'session/isArchivedChanged'; isArchived: boolean }
  | { type: 'session/activityChanged'; activity?: string }
  | { type: 'session/inputNeededSet'; request: SessionInputRequest }
  | { type: 'session/inputNeededCleared'; chat: AhpUri; id: string }

export type ChatAction =
  | { type: 'chat/turnStarted'; turnId: string; startedAt: string; message: Message; _meta?: Record<string, unknown> }
  | { type: 'chat/responsePart'; turnId: string; part: ResponsePart; _meta?: Record<string, unknown> }
  | { type: 'chat/delta'; turnId: string; partId: string; content: string; _meta?: Record<string, unknown> }
  | { type: 'chat/turnComplete'; turnId: string; state?: TurnState; duration?: number; _meta?: Record<string, unknown> }
  | { type: 'chat/error'; turnId: string; error: ErrorInfo; _meta?: Record<string, unknown> }
  | { type: 'chat/titleChanged'; title: string }
  | {
      type: 'chat/toolCallConfirmed'
      turnId: string
      toolCallId: string
      approved: boolean
      reason?: string
      _meta?: Record<string, unknown>
    }
  | {
      type: 'chat/toolCallComplete'
      turnId: string
      toolCallId: string
      result: { success: boolean; content?: { type: 'text'; text: string }[] }
      _meta?: Record<string, unknown>
    }
  | {
      type: 'chat/inputRequested'
      turnId: string
      partId: string
      request: ChatInputRequest
      _meta?: Record<string, unknown>
    }
  | {
      type: 'chat/inputCompleted'
      requestId: string
      answers?: Record<string, unknown>
      _meta?: Record<string, unknown>
    }

export type UnknownAction = { type: string; [key: string]: unknown }
export type AhpAction = RootAction | SessionAction | ChatAction | UnknownAction

export type ActionEnvelope<A extends AhpAction = AhpAction> = {
  channel: AhpUri
  action: A
  serverSeq: number
  origin?: { clientId: string; clientSeq?: number }
}

// --- Command params & results ------------------------------------------------

export type BaseParams = { channel: AhpUri }

export type InitializeParams = {
  channel: typeof AHP_ROOT_URI
  protocolVersions: string[]
  clientId: string
  clientInfo?: Implementation
  initialSubscriptions?: AhpUri[]
  locale?: string
}

export type InitializeResult = {
  protocolVersion: string
  serverSeq: number
  serverInfo?: Implementation
  _meta?: Record<string, unknown>
  snapshots: Snapshot[]
}

export type ReconnectParams = {
  channel: typeof AHP_ROOT_URI
  clientId: string
  lastSeenServerSeq: number
  subscriptions: AhpUri[]
}

export type ReconnectResult =
  | { type: 'replay'; actions: ActionEnvelope[]; missing?: AhpUri[] }
  | { type: 'snapshot'; snapshots: Snapshot[]; missing?: AhpUri[] }

export type SubscribeParams = {
  channel: AhpUri
}

export type SubscribeResult<S = ChannelState> = {
  snapshot: Snapshot<S>
}

export type UnsubscribeParams = {
  channel: AhpUri
}

export type DispatchActionParams<A extends AhpAction = AhpAction> = {
  channel: AhpUri
  action: A
  clientSeq?: number
}

export type ListSessionsParams = {
  channel: typeof AHP_ROOT_URI
  limit?: number
  cursor?: string
}

export type ListSessionsResult = {
  items: SessionSummary[]
  nextCursor?: string
}

export type CreateSessionParams = {
  channel: AhpUri
  provider?: string
  title?: string
}

export type CreateSessionResult = {
  resource: AhpUri
  summary: SessionSummary
}

export type CreateChatParams = {
  channel: AhpUri
  title?: string
  message?: Message
}

export type CreateChatResult = {
  resource: AhpUri
  summary: ChatSummary
}

export type FetchTurnsParams = {
  channel: AhpUri
  cursor?: string
  limit?: number
}

export type FetchTurnsResult = {
  turns: Turn[]
  nextCursor?: string
}

export type RootSessionAddedParams = {
  channel: typeof AHP_ROOT_URI
  summary: SessionSummary
}

export type RootSessionRemovedParams = {
  channel: typeof AHP_ROOT_URI
  session: AhpUri
}

export type RootSessionSummaryChangedParams = {
  channel: typeof AHP_ROOT_URI
  session: AhpUri
  changes: Partial<Omit<SessionSummary, 'resource' | 'provider' | 'createdAt'>>
}

// --- Transport abstraction ---------------------------------------------------

/**
 * Reliable, ordered, bidirectional message transport carrying complete JSON-RPC 2.0 messages.
 */
export type AhpTransport = {
  send(message: JsonRpcMessage): void
  onMessage(listener: (message: JsonRpcMessage) => void): () => void
  onClose(listener: () => void): () => void
  close(): void
}

/**
 * Creates a connected in-memory pair of AHP transports (client side and server side).
 * Useful for in-process hosts, bridges, and tests.
 */
export function createMemoryTransportPair(): [AhpTransport, AhpTransport] {
  const listenersA = new Set<(m: JsonRpcMessage) => void>()
  const listenersB = new Set<(m: JsonRpcMessage) => void>()
  const closeA = new Set<() => void>()
  const closeB = new Set<() => void>()
  let closed = false

  const closeBoth = () => {
    if (closed) return
    closed = true
    for (const fn of closeA) fn()
    for (const fn of closeB) fn()
    listenersA.clear()
    listenersB.clear()
    closeA.clear()
    closeB.clear()
  }

  const deliver = (targets: Set<(m: JsonRpcMessage) => void>, message: JsonRpcMessage) => {
    if (closed) return
    // Structured clone preserves wire isolation between client and host in memory.
    const cloned = JSON.parse(JSON.stringify(message)) as JsonRpcMessage
    queueMicrotask(() => {
      if (closed) return
      for (const fn of targets) fn(cloned)
    })
  }

  const a: AhpTransport = {
    send: (msg) => deliver(listenersB, msg),
    onMessage: (fn) => {
      listenersA.add(fn)
      return () => listenersA.delete(fn)
    },
    onClose: (fn) => {
      closeA.add(fn)
      return () => closeA.delete(fn)
    },
    close: closeBoth,
  }

  const b: AhpTransport = {
    send: (msg) => deliver(listenersA, msg),
    onMessage: (fn) => {
      listenersB.add(fn)
      return () => listenersB.delete(fn)
    },
    onClose: (fn) => {
      closeB.add(fn)
      return () => closeB.delete(fn)
    },
    close: closeBoth,
  }

  return [a, b]
}

/** Minimal WebSocket-like shape compatible with browser WebSocket, Node's global WebSocket, and `ws`. */
export type WebSocketLike = {
  send(data: string): void
  close(): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: () => void): void
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  removeEventListener(type: 'close', listener: () => void): void
}

/**
 * Wraps any standard WebSocket (browser, Node 22+, or `ws`) as an `AhpTransport`.
 * Each WebSocket text frame carries one complete JSON-RPC 2.0 message.
 */
export function fromWebSocket(socket: WebSocketLike): AhpTransport {
  const messageListeners = new Set<(m: JsonRpcMessage) => void>()
  const closeListeners = new Set<() => void>()

  const onMessage = (event: { data: unknown }) => {
    const raw = typeof event.data === 'string' ? event.data : String(event.data)
    let parsed: JsonRpcMessage
    try {
      parsed = JSON.parse(raw) as JsonRpcMessage
    } catch {
      return
    }
    for (const fn of messageListeners) fn(parsed)
  }

  const onClose = () => {
    for (const fn of closeListeners) fn()
  }

  socket.addEventListener('message', onMessage)
  socket.addEventListener('close', onClose)

  return {
    send: (message) => socket.send(JSON.stringify(message)),
    onMessage: (fn) => {
      messageListeners.add(fn)
      return () => messageListeners.delete(fn)
    },
    onClose: (fn) => {
      closeListeners.add(fn)
      return () => closeListeners.delete(fn)
    },
    close: () => {
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('close', onClose)
      socket.close()
    },
  }
}

// --- Pure reducers -----------------------------------------------------------

export function reduceRootState(state: RootState, action: AhpAction): RootState {
  switch (action.type) {
    case 'root/agentsChanged':
      return { ...state, agents: (action as Extract<RootAction, { type: 'root/agentsChanged' }>).agents }
    case 'root/activeSessionsChanged':
      return {
        ...state,
        activeSessions: (action as Extract<RootAction, { type: 'root/activeSessionsChanged' }>).activeSessions,
      }
    default:
      return state
  }
}

export function reduceSessionState(state: SessionState, action: AhpAction): SessionState {
  switch (action.type) {
    case 'session/chatAdded': {
      const { chat } = action as Extract<SessionAction, { type: 'session/chatAdded' }>
      const exists = state.chats.some((c) => c.resource === chat.resource)
      const chats = exists
        ? state.chats.map((c) => (c.resource === chat.resource ? chat : c))
        : [...state.chats, chat]
      return { ...state, chats, modifiedAt: chat.modifiedAt }
    }
    case 'session/chatUpdated': {
      const { chat, changes } = action as Extract<SessionAction, { type: 'session/chatUpdated' }>
      const chats = state.chats.map((c) => (c.resource === chat ? { ...c, ...changes } : c))
      return { ...state, chats, ...(changes.modifiedAt ? { modifiedAt: changes.modifiedAt } : {}) }
    }
    case 'session/chatRemoved': {
      const { chat } = action as Extract<SessionAction, { type: 'session/chatRemoved' }>
      return {
        ...state,
        chats: state.chats.filter((c) => c.resource !== chat),
        ...(state.defaultChat === chat ? { defaultChat: undefined } : {}),
      }
    }
    case 'session/defaultChatChanged': {
      const { defaultChat } = action as Extract<SessionAction, { type: 'session/defaultChatChanged' }>
      return { ...state, defaultChat }
    }
    case 'session/titleChanged': {
      const { title } = action as Extract<SessionAction, { type: 'session/titleChanged' }>
      return { ...state, title }
    }
    case 'session/isReadChanged': {
      const { isRead } = action as Extract<SessionAction, { type: 'session/isReadChanged' }>
      const status = isRead ? state.status | SessionStatus.IsRead : state.status & ~SessionStatus.IsRead
      return { ...state, status }
    }
    case 'session/isArchivedChanged': {
      const { isArchived } = action as Extract<SessionAction, { type: 'session/isArchivedChanged' }>
      const status = isArchived ? state.status | SessionStatus.IsArchived : state.status & ~SessionStatus.IsArchived
      return { ...state, status }
    }
    case 'session/activityChanged': {
      const { activity } = action as Extract<SessionAction, { type: 'session/activityChanged' }>
      return { ...state, activity }
    }
    case 'session/inputNeededSet': {
      const { request } = action as Extract<SessionAction, { type: 'session/inputNeededSet' }>
      const id = request.kind === 'toolConfirmation' ? request.toolCall.toolCallId : request.request.id
      const prev = state.inputNeeded ?? []
      const filtered = prev.filter((item) => {
        const itemId = item.kind === 'toolConfirmation' ? item.toolCall.toolCallId : item.request.id
        return !(item.chat === request.chat && itemId === id)
      })
      return {
        ...state,
        inputNeeded: [...filtered, request],
        status: state.status | SessionStatus.InputNeeded,
      }
    }
    case 'session/inputNeededCleared': {
      const { chat, id } = action as Extract<SessionAction, { type: 'session/inputNeededCleared' }>
      const next = (state.inputNeeded ?? []).filter((item) => {
        const itemId = item.kind === 'toolConfirmation' ? item.toolCall.toolCallId : item.request.id
        return !(item.chat === chat && itemId === id)
      })
      const status = next.length === 0 ? (state.status & ~SessionStatus.InputNeeded) | SessionStatus.Idle : state.status
      return { ...state, inputNeeded: next, status }
    }
    default:
      return state
  }
}

export function reduceChatState(state: ChatState, action: AhpAction): ChatState {
  switch (action.type) {
    case 'chat/turnStarted': {
      const a = action as Extract<ChatAction, { type: 'chat/turnStarted' }>
      if (state.activeTurn?.id === a.turnId || state.turns.some((t) => t.id === a.turnId)) {
        return state
      }
      return {
        ...state,
        status: (state.status & ~SessionStatus.Idle) | SessionStatus.InProgress,
        modifiedAt: a.startedAt,
        activeTurn: {
          id: a.turnId,
          startedAt: a.startedAt,
          message: a.message,
          responseParts: [],
        },
      }
    }
    case 'chat/responsePart': {
      const a = action as Extract<ChatAction, { type: 'chat/responsePart' }>
      if (!state.activeTurn || state.activeTurn.id !== a.turnId) return state
      if (a.part.type === 'error') return state
      const parts = state.activeTurn.responseParts
      const idx = parts.findIndex((p) => p.id === a.part.id)
      const nextParts = idx >= 0 ? parts.map((p, i) => (i === idx ? a.part : p)) : [...parts, a.part]
      const needsInput =
        (a.part.type === 'toolCall' && a.part.toolCall.status === 'pending-confirmation') ||
        a.part.type === 'inputRequest'
      return {
        ...state,
        ...(needsInput ? { status: state.status | SessionStatus.InputNeeded } : {}),
        activeTurn: { ...state.activeTurn, responseParts: nextParts },
      }
    }
    case 'chat/delta': {
      const a = action as Extract<ChatAction, { type: 'chat/delta' }>
      if (!state.activeTurn || state.activeTurn.id !== a.turnId) return state
      const nextParts = state.activeTurn.responseParts.map((p) =>
        p.type === 'markdown' && p.id === a.partId ? { ...p, content: p.content + a.content } : p,
      )
      return {
        ...state,
        activeTurn: { ...state.activeTurn, responseParts: nextParts },
      }
    }
    case 'chat/toolCallConfirmed': {
      const a = action as Extract<ChatAction, { type: 'chat/toolCallConfirmed' }>
      if (!state.activeTurn || state.activeTurn.id !== a.turnId) return state
      const nextParts = state.activeTurn.responseParts.map((p) => {
        if (p.type !== 'toolCall' || p.toolCall.toolCallId !== a.toolCallId) return p
        if (p.toolCall.status !== 'pending-confirmation') return p
        const nextToolCall: ToolCallState = a.approved
          ? {
              status: 'running',
              toolCallId: p.toolCall.toolCallId,
              toolName: p.toolCall.toolName,
              displayName: p.toolCall.displayName,
              ...(p.toolCall.intention ? { intention: p.toolCall.intention } : {}),
            }
          : {
              status: 'cancelled',
              toolCallId: p.toolCall.toolCallId,
              toolName: p.toolCall.toolName,
              displayName: p.toolCall.displayName,
              reason: a.reason ?? 'denied',
            }
        return { ...p, toolCall: nextToolCall }
      })
      return {
        ...state,
        status: (state.status & ~SessionStatus.InputNeeded) | SessionStatus.InProgress,
        activeTurn: { ...state.activeTurn, responseParts: nextParts },
      }
    }
    case 'chat/toolCallComplete': {
      const a = action as Extract<ChatAction, { type: 'chat/toolCallComplete' }>
      if (!state.activeTurn || state.activeTurn.id !== a.turnId) return state
      const nextParts = state.activeTurn.responseParts.map((p) => {
        if (p.type !== 'toolCall' || p.toolCall.toolCallId !== a.toolCallId) return p
        return {
          ...p,
          toolCall: {
            status: 'completed' as const,
            toolCallId: p.toolCall.toolCallId,
            toolName: p.toolCall.toolName,
            displayName: p.toolCall.displayName,
            result: a.result,
          },
        }
      })
      return {
        ...state,
        activeTurn: { ...state.activeTurn, responseParts: nextParts },
      }
    }
    case 'chat/inputRequested': {
      const a = action as Extract<ChatAction, { type: 'chat/inputRequested' }>
      if (!state.activeTurn || state.activeTurn.id !== a.turnId) return state
      const part: InputRequestResponsePart = { type: 'inputRequest', id: a.partId, request: a.request }
      const parts = state.activeTurn.responseParts
      const idx = parts.findIndex((p) => p.id === a.partId)
      const nextParts = idx >= 0 ? parts.map((p, i) => (i === idx ? part : p)) : [...parts, part]
      return {
        ...state,
        status: state.status | SessionStatus.InputNeeded,
        activeTurn: { ...state.activeTurn, responseParts: nextParts },
      }
    }
    case 'chat/inputCompleted': {
      const a = action as Extract<ChatAction, { type: 'chat/inputCompleted' }>
      if (!state.activeTurn) return state
      const nextParts = state.activeTurn.responseParts.map((p) => {
        if (p.type !== 'inputRequest' || p.request.id !== a.requestId) return p
        return { ...p, request: { ...p.request, answers: a.answers ?? p.request.answers } }
      })
      return {
        ...state,
        status: (state.status & ~SessionStatus.InputNeeded) | SessionStatus.InProgress,
        activeTurn: { ...state.activeTurn, responseParts: nextParts },
      }
    }
    case 'chat/turnComplete': {
      const a = action as Extract<ChatAction, { type: 'chat/turnComplete' }>
      if (!state.activeTurn || state.activeTurn.id !== a.turnId) return state
      const completed: Turn = {
        id: state.activeTurn.id,
        ...(state.activeTurn.startedAt ? { startedAt: state.activeTurn.startedAt } : {}),
        ...(a.duration !== undefined ? { duration: a.duration } : {}),
        message: state.activeTurn.message,
        responseParts: state.activeTurn.responseParts,
        state: a.state ?? 'complete',
        usage: undefined,
      }
      const nextStatus =
        completed.state === 'error'
          ? (state.status & ~SessionStatus.InputNeeded) | SessionStatus.Error
          : (state.status & ~SessionStatus.InputNeeded) | SessionStatus.Idle
      return {
        ...state,
        status: nextStatus,
        turns: [...state.turns, completed],
        activeTurn: undefined,
      }
    }
    case 'chat/error': {
      const a = action as Extract<ChatAction, { type: 'chat/error' }>
      if (!state.activeTurn || state.activeTurn.id !== a.turnId) return state
      const errorPart: ErrorResponsePart = { type: 'error', id: `error-${a.turnId}`, error: a.error }
      const completed: Turn = {
        id: state.activeTurn.id,
        ...(state.activeTurn.startedAt ? { startedAt: state.activeTurn.startedAt } : {}),
        message: state.activeTurn.message,
        responseParts: [...state.activeTurn.responseParts, errorPart],
        state: 'error',
        usage: undefined,
      }
      return {
        ...state,
        status: (state.status & ~SessionStatus.InputNeeded) | SessionStatus.Error,
        turns: [...state.turns, completed],
        activeTurn: undefined,
      }
    }
    case 'chat/titleChanged': {
      const a = action as Extract<ChatAction, { type: 'chat/titleChanged' }>
      return { ...state, title: a.title }
    }
    default:
      return state
  }
}

export function reduceChannelState(channel: AhpUri, state: ChannelState, action: AhpAction): ChannelState {
  const parsed = parseAhpUri(channel)
  if (parsed.kind === 'root') return reduceRootState(state as RootState, action)
  if (parsed.kind === 'session') return reduceSessionState(state as SessionState, action)
  if (parsed.kind === 'chat') return reduceChatState(state as ChatState, action)
  return state
}
