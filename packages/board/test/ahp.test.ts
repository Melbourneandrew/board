import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AhpErrorCodes,
  JsonRpcErrorCodes,
  SUPPORTED_PROTOCOL_VERSIONS,
  chatReducer,
  type ActionEnvelope,
  type ActionType,
  type ChatAction,
  type ChatState,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type MessageKind,
  type RootState,
  type SessionLifecycle,
  type SessionState,
  type SessionStatus,
  type SessionSummary,
  type StateAction,
} from '@microsoft/agent-host-protocol'
import {
  AhpClient,
  InMemoryTransport,
  type AhpTransport,
  type JsonRpcMessage,
  type TransportFrame,
} from '@microsoft/agent-host-protocol/client'
import { WebSocketTransport } from '@microsoft/agent-host-protocol/ws'
import { describe, expect, it } from 'vitest'
import {
  AHP_ROOT_URI,
  bridgeAhpToBoard,
  chatUri,
  createAhpHost,
  fromWebSocket,
  parseAhpUri,
  sessionUri,
  type NodeWebSocketLike,
  type WebStandardWebSocketLike,
} from '../src/ahp/index.ts'
import { serveLocal } from '../src/cli/serve.ts'
import { createBoardClient } from '../src/client/client.ts'
import { testBoard } from './harness.ts'

const STATUS_IDLE = 1 as SessionStatus.Idle
const LIFECYCLE_READY = 'ready' as SessionLifecycle.Ready

async function waitFor<T>(check: () => T | Promise<T>, predicate: (v: T) => boolean, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T
  for (;;) {
    last = await check()
    if (predicate(last)) return last
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out; last value: ${JSON.stringify(last)}`)
    }
    await new Promise((r) => setTimeout(r, 20))
  }
}

function decodeFrame(frame: TransportFrame): JsonRpcMessage {
  if (frame.kind === 'parsed') return frame.message as unknown as JsonRpcMessage
  const text = frame.kind === 'text' ? frame.text : new TextDecoder().decode(frame.data)
  return JSON.parse(text) as JsonRpcMessage
}

describe('AHP URI helpers', () => {
  it('round-trips channel names with slashes through AHP URIs', () => {
    const s = sessionUri('team/triage')
    expect(s).toBe('ahp-session:/team%2Ftriage')
    expect(parseAhpUri(s)).toEqual({ kind: 'session', id: 'team/triage' })

    const c = chatUri('msg_123')
    expect(c).toBe('ahp-chat:/msg_123')
    expect(parseAhpUri(c)).toEqual({ kind: 'chat', id: 'msg_123' })
  })
})

describe('createAhpHost with official @microsoft/agent-host-protocol AhpClient', () => {
  it('supports ping before initialize and rejects unsupported protocol versions with -32005', async () => {
    const team = testBoard()
    const host = createAhpHost({ board: team })
    const [clientTransport, hostTransport] = InMemoryTransport.pair()
    host.connect(hostTransport)

    const client = new AhpClient(clientTransport)
    client.connect()

    await expect(client.ping()).resolves.toBeUndefined()

    await expect(
      client.initialize({ clientId: 'bad-ver', protocolVersions: ['2.0.0'] }),
    ).rejects.toMatchObject({
      code: AhpErrorCodes.UnsupportedProtocolVersion,
      data: { supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS] },
    })

    await client.shutdown()
    await host.close()
  })

  it('lists board channels with pagination, creates sessions/chats, and syncs across two official AhpClients', async () => {
    const team = testBoard()
    await team.createChannel('alpha')
    const rootMsg = await team.post('alpha', 'First thread in alpha')
    await team.reply(rootMsg.id, 'Existing reply')
    await team.createChannel('beta')

    const host = createAhpHost({ board: team })
    const [c1Transport, h1Transport] = InMemoryTransport.pair()
    const [c2Transport, h2Transport] = InMemoryTransport.pair()
    host.connect(h1Transport)
    host.connect(h2Transport)

    const client1 = new AhpClient(c1Transport)
    const client2 = new AhpClient(c2Transport)
    client1.connect()
    client2.connect()

    const init1 = await client1.initialize({
      clientId: 'c1',
      protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
      initialSubscriptions: [AHP_ROOT_URI],
    })
    expect(init1.protocolVersion).toBe('1.0.0')
    expect(init1.serverInfo?.name).toBe('@vercel/board')
    expect((init1.snapshots[0]?.state as RootState).activeSessions).toBe(2)

    await client2.initialize({
      clientId: 'c2',
      protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
      initialSubscriptions: [AHP_ROOT_URI],
    })

    // Pagination on listSessions
    const page1 = await client1.request('listSessions', { channel: AHP_ROOT_URI, limit: 1 })
    expect(page1.items).toHaveLength(1)
    expect(page1.nextCursor).toBeTruthy()
    const page2 = await client1.request('listSessions', {
      channel: AHP_ROOT_URI,
      limit: 1,
      cursor: page1.nextCursor,
    })
    expect(page2.items).toHaveLength(1)
    expect(page2.items[0]!.resource).not.toBe(page1.items[0]!.resource)

    // Subscribe to existing session & chat
    const alphaUri = sessionUri('alpha')
    const { result: sessionSub } = await client1.subscribe(alphaUri)
    const sessionState = sessionSub.snapshot!.state as SessionState
    expect(sessionState.chats).toHaveLength(1)
    expect(sessionState.chats[0]!.resource).toBe(chatUri(rootMsg.id))

    const threadUri = chatUri(rootMsg.id)
    const { result: chatSub1, subscription: chatSub1Stream } = await client1.subscribe(threadUri)
    let chat1State = chatSub1.snapshot!.state as ChatState
    expect(chat1State.turns.map((t) => t.message.text)).toEqual(['First thread in alpha', 'Existing reply'])

    void (async () => {
      for await (const ev of chatSub1Stream) {
        if (ev.type === 'action') {
          chat1State = chatReducer(chat1State, ev.params.action as ChatAction)
        }
      }
    })()

    // Missing session/chat returns canonical AHP error codes
    await expect(client1.subscribe(sessionUri('does-not-exist'))).rejects.toMatchObject({
      code: AhpErrorCodes.SessionNotFound,
    })
    await expect(client1.subscribe(chatUri('999999'))).rejects.toMatchObject({
      code: AhpErrorCodes.NotFound,
    })

    // client2 watches root/sessionAdded when client1 creates a session
    const addedSessions: SessionSummary[] = []
    const rootSub2 = client2.attachSubscription(AHP_ROOT_URI)
    void (async () => {
      for await (const ev of rootSub2) {
        if (ev.type === 'sessionAdded') addedSessions.push(ev.params.summary)
      }
    })()

    await client1.request('createSession', { channel: sessionUri('gamma') })
    await waitFor(
      () => addedSessions,
      (list) => list.some((s) => s.resource === sessionUri('gamma')),
    )
    await expect(client1.request('createSession', { channel: sessionUri('gamma') })).rejects.toMatchObject({
      code: AhpErrorCodes.SessionAlreadyExists,
    })

    // client2 subscribes to thread; client1 dispatches chat/turnStarted → writes to board & updates client2 once
    const { result: chatSub2, subscription: chatSub2Stream } = await client2.subscribe(threadUri)
    let chat2State = chatSub2.snapshot!.state as ChatState
    void (async () => {
      for await (const ev of chatSub2Stream) {
        if (ev.type === 'action') {
          chat2State = chatReducer(chat2State, ev.params.action as ChatAction)
        }
      }
    })()

    client1.dispatch(threadUri, {
      type: 'chat/turnStarted' as ActionType.ChatTurnStarted,
      turnId: 'turn-from-c1',
      startedAt: new Date().toISOString(),
      message: { text: 'Hello from client1', origin: { kind: 'user' as MessageKind.User } },
    })

    await waitFor(
      () => chat2State.turns.map((t) => t.message.text),
      (texts) => texts.includes('Hello from client1'),
    )
    const boardThread = await team.thread(rootMsg.id)
    expect(boardThread.replies.map((r) => r.text)).toEqual(['Existing reply', 'Hello from client1'])
    expect(chat2State.turns.filter((t) => t.message.text === 'Hello from client1')).toHaveLength(1)

    // External board write streams live to subscribed AHP clients
    await team.reply(rootMsg.id, 'External board reply')
    await waitFor(
      () => chat1State.turns.map((t) => t.message.text),
      (texts) => texts.includes('External board reply'),
    )

    // createChat honors the client-chosen chat URI for subscribe and dispatch
    const customChatUri = chatUri('client-chosen-uuid-1')
    await client1.request('createChat', {
      channel: alphaUri,
      chat: customChatUri,
      initialMessage: { text: 'Started via createChat', origin: { kind: 'user' as MessageKind.User } },
    })
    const { result: customSub } = await client1.subscribe(customChatUri)
    const customState = customSub.snapshot!.state as ChatState
    expect(customState.resource).toBe(customChatUri)
    expect(customState.turns.map((t) => t.message.text)).toEqual(['Started via createChat'])

    await client1.shutdown()
    await client2.shutdown()
    await host.close()
  })

  it('supports reconnect on a fresh connection (replay within buffer, snapshot fallback on overflow)', async () => {
    const team = testBoard()
    const rootMsg = await team.post('ops', 'Incident thread')
    const cUri = chatUri(rootMsg.id)

    // Overflow case: maxReplaySize = 2 -> snapshot fallback
    const hostSmall = createAhpHost({ board: team, maxReplaySize: 2 })
    const [c1T, h1T] = InMemoryTransport.pair()
    hostSmall.connect(h1T)

    const client1 = new AhpClient(c1T)
    client1.connect()
    const init1 = await client1.initialize({
      clientId: 'reconnector-1',
      protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
      initialSubscriptions: [AHP_ROOT_URI],
    })
    const seqBefore = init1.serverSeq
    await client1.shutdown()

    await team.reply(rootMsg.id, 'Missed while offline')
    await waitFor(() => hostSmall.serverSeq, (s) => s > seqBefore)

    // Fresh transport reconnects directly without initialize
    const [c1FreshT, h1FreshT] = InMemoryTransport.pair()
    hostSmall.connect(h1FreshT)
    const client1Fresh = new AhpClient(c1FreshT)
    client1Fresh.connect()

    const reconnected = await client1Fresh.reconnect({
      clientId: 'reconnector-1',
      lastSeenServerSeq: seqBefore,
      subscriptions: [cUri, chatUri('nonexistent')],
    })
    expect(reconnected.type).toBe('snapshot')
    if (reconnected.type === 'snapshot') {
      const snap = reconnected.snapshots.find((s) => s.resource === cUri)?.state as ChatState
      expect(snap.turns.map((t) => t.message.text)).toContain('Missed while offline')
    }
    await client1Fresh.shutdown()
    await hostSmall.close()

    // Replay case: maxReplaySize = 50 -> exact action replay + missing channel reporting on fresh connection
    const hostLarge = createAhpHost({ board: team, maxReplaySize: 50 })
    const [c2T, h2T] = InMemoryTransport.pair()
    hostLarge.connect(h2T)

    const client2 = new AhpClient(c2T)
    client2.connect()
    const init2 = await client2.initialize({
      clientId: 'reconnector-2',
      protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
      initialSubscriptions: [AHP_ROOT_URI],
    })
    const { result: sub2 } = await client2.subscribe(cUri)
    let chat2State = sub2.snapshot!.state as ChatState
    const seq2 = Math.max(init2.serverSeq, sub2.snapshot!.fromSeq)
    await client2.shutdown()

    await team.reply(rootMsg.id, 'Replayed reply')
    await waitFor(() => hostLarge.serverSeq, (s) => s > seq2)

    const [c2FreshT, h2FreshT] = InMemoryTransport.pair()
    hostLarge.connect(h2FreshT)
    const client2Fresh = new AhpClient(c2FreshT)
    client2Fresh.connect()

    const replayed = await client2Fresh.reconnect({
      clientId: 'reconnector-2',
      lastSeenServerSeq: seq2,
      subscriptions: [cUri, chatUri('nonexistent')],
    })
    expect(replayed.type).toBe('replay')
    if (replayed.type === 'replay') {
      expect(replayed.missing).toEqual([chatUri('nonexistent')])
      for (const env of replayed.actions) {
        if (env.channel === cUri) {
          chat2State = chatReducer(chat2State, env.action as ChatAction)
        }
      }
    }
    expect(chat2State.turns.map((t) => t.message.text)).toContain('Replayed reply')

    await client2Fresh.shutdown()
    await hostLarge.close()
  })
})

describe('bridgeAhpToBoard (external AHP agent host <-> board)', () => {
  function createMockExternalAhpHost() {
    const sUri = sessionUri('agent-session-1')
    const cUri = chatUri('agent-chat-1')
    let seq = 0
    const subs = new Set<string>()
    let transport: AhpTransport | null = null
    const dispatched: { channel: string; action: Record<string, unknown> }[] = []

    const sendAction = (channel: string, action: Record<string, unknown>) => {
      if (!transport || !subs.has(channel)) return
      const env: ActionEnvelope = {
        channel,
        action: action as unknown as StateAction,
        serverSeq: ++seq,
        origin: undefined,
      }
      const notif: JsonRpcNotification = {
        jsonrpc: '2.0',
        method: 'action',
        params: env as unknown as Record<string, unknown>,
      }
      void transport.send(notif)
    }

    const sessionSummary: SessionSummary = {
      resource: sUri,
      provider: 'copilot',
      title: 'Pre-merge check',
      status: STATUS_IDLE,
      createdAt: '2026-01-01T00:00:00.000Z',
      modifiedAt: '2026-01-01T00:00:00.000Z',
    }

    return {
      sUri,
      cUri,
      dispatched,
      sendAction,
      attach(t: AhpTransport) {
        transport = t
        void (async () => {
          for (;;) {
            const frame = await t.recv()
            if (frame === null) break
            const msg = decodeFrame(frame)
            if ('id' in msg && 'method' in msg) {
              const req = msg as JsonRpcRequest
              const params = req.params as Record<string, unknown>
              if (req.method === 'initialize') {
                const initSubs = (params.initialSubscriptions as string[] | undefined) ?? []
                for (const u of initSubs) subs.add(u)
                void t.send({
                  jsonrpc: '2.0',
                  id: req.id,
                  result: {
                    protocolVersion: '1.0.0',
                    serverSeq: seq,
                    snapshots: initSubs.includes(AHP_ROOT_URI)
                      ? [{ resource: AHP_ROOT_URI, state: { agents: [] }, fromSeq: seq }]
                      : [],
                  },
                })
              } else if (req.method === 'listSessions') {
                void t.send({ jsonrpc: '2.0', id: req.id, result: { items: [sessionSummary] } })
              } else if (req.method === 'subscribe') {
                const ch = params.channel as string
                subs.add(ch)
                if (ch === sUri) {
                  const state: SessionState = {
                    provider: 'copilot',
                    title: 'Pre-merge check',
                    status: STATUS_IDLE,
                    lifecycle: LIFECYCLE_READY,
                    activeClients: [],
                    chats: [
                      {
                        resource: cUri,
                        title: 'Pre-merge check',
                        status: STATUS_IDLE,
                        modifiedAt: '2026-01-01T00:00:00.000Z',
                      },
                    ],
                  }
                  void t.send({
                    jsonrpc: '2.0',
                    id: req.id,
                    result: { snapshot: { resource: sUri, fromSeq: seq, state } },
                  })
                } else if (ch === cUri) {
                  const state: ChatState = {
                    resource: cUri,
                    title: 'Pre-merge check',
                    status: STATUS_IDLE,
                    modifiedAt: '2026-01-01T00:00:00.000Z',
                    turns: [],
                  }
                  void t.send({
                    jsonrpc: '2.0',
                    id: req.id,
                    result: { snapshot: { resource: cUri, fromSeq: seq, state } },
                  })
                }
              } else {
                void t.send({
                  jsonrpc: '2.0',
                  id: req.id,
                  error: { code: JsonRpcErrorCodes.MethodNotFound, message: `Unknown method: ${req.method}` },
                })
              }
            } else if ('method' in msg && msg.method === 'dispatchAction') {
              const p = msg.params as { channel: string; action: Record<string, unknown> }
              dispatched.push(p)
            }
          }
        })()
      },
    }
  }

  it('mirrors AHP turns and tool approvals to board without reposting prompts and dispatches board replies back', async () => {
    const team = testBoard()
    const extHost = createMockExternalAhpHost()
    const [clientT, hostT] = InMemoryTransport.pair()
    extHost.attach(hostT)

    const bridge = await bridgeAhpToBoard({
      board: team,
      transport: clientT,
      channel: 'agent-runs',
      profile: 'copilot',
    })

    // 1. External AHP host starts a turn and pauses for tool confirmation
    extHost.sendAction(extHost.cUri, {
      type: 'chat/turnStarted',
      turnId: 't1',
      startedAt: '2026-01-01T00:01:00.000Z',
      message: { text: 'Run the reducer tests before I merge.', origin: { kind: 'user' } },
    })
    extHost.sendAction(extHost.cUri, {
      type: 'chat/responsePart',
      turnId: 't1',
      part: {
        kind: 'toolCall',
        toolCall: {
          status: 'pending-confirmation',
          toolCallId: 'tc-1',
          toolName: 'run_tests',
          displayName: 'Run tests',
          invocationMessage: 'Run npm test -- chat',
        },
      },
    })

    const threadId = (await waitFor(
      () => bridge.threadForChat(extHost.cUri),
      (id) => typeof id === 'string',
    ))!
    await waitFor(
      async () => (await team.thread(threadId)).replies.map((r) => r.text),
      (replies) => replies.some((r) => r.includes('Approval requested: Run tests')),
    )

    // 2. Human replies "approve" on the board → bridge dispatches canonical chat/toolCallConfirmed
    await team.reply(threadId, 'approve')
    await waitFor(
      () => extHost.dispatched,
      (list) =>
        list.some(
          (d) =>
            d.action.type === 'chat/toolCallConfirmed' &&
            d.action.approved === true &&
            d.action.confirmed === 'user-action' &&
            d.action.toolCallId === 'tc-1',
        ),
    )

    // 3. External AHP host streams markdown response and completes the turn
    extHost.sendAction(extHost.cUri, {
      type: 'chat/responsePart',
      turnId: 't1',
      part: { kind: 'markdown', id: 'md-1', content: 'All 42 ' },
    })
    extHost.sendAction(extHost.cUri, {
      type: 'chat/delta',
      turnId: 't1',
      partId: 'md-1',
      content: 'chat reducer tests passed.',
    })
    extHost.sendAction(extHost.cUri, {
      type: 'chat/turnComplete',
      turnId: 't1',
      duration: 1200,
    })

    await waitFor(
      async () => (await team.thread(threadId)).replies.map((r) => r.text),
      (replies) => replies.includes('All 42 chat reducer tests passed.'),
    )

    // Original prompt was posted as the thread root during approval — must not be reposted as a reply
    const repliesAfterApproval = (await team.thread(threadId)).replies.map((r) => r.text)
    expect(repliesAfterApproval).not.toContain('Run the reducer tests before I merge.')

    // 4. Human sends a follow-up reply on the board → bridge dispatches chat/turnStarted to the AHP host
    await team.reply(threadId, 'Great, now tag the release.')
    await waitFor(
      () => extHost.dispatched,
      (list) =>
        list.some(
          (d) =>
            d.action.type === 'chat/turnStarted' &&
            (d.action.message as { text: string }).text === 'Great, now tag the release.',
        ),
    )

    // Bridge's own replies must never echo back as user turns
    expect(
      extHost.dispatched.filter(
        (d) => d.action.type === 'chat/turnStarted' && (d.action.message as { text: string }).text.includes('42'),
      ),
    ).toHaveLength(0)

    await bridge.close()
  })

  it('paginates listSessions and posts approval prompts for tool calls already pending in the subscribe snapshot', async () => {
    const team = testBoard()
    const s1 = sessionUri('paged-session-1')
    const s2 = sessionUri('paged-session-2')
    const c2 = chatUri('paged-chat-2')
    const dispatched: { channel: string; action: Record<string, unknown> }[] = []

    const [clientT, hostT] = InMemoryTransport.pair()
    void (async () => {
      for (;;) {
        const frame = await hostT.recv()
        if (frame === null) break
        const msg = decodeFrame(frame)
        if ('id' in msg && 'method' in msg) {
          const req = msg as JsonRpcRequest
          const params = req.params as Record<string, unknown>
          if (req.method === 'initialize') {
            void hostT.send({
              jsonrpc: '2.0',
              id: req.id,
              result: {
                protocolVersion: '1.0.0',
                serverSeq: 1,
                snapshots: [{ resource: AHP_ROOT_URI, state: { agents: [] }, fromSeq: 1 }],
              },
            })
          } else if (req.method === 'listSessions') {
            if (!params.cursor) {
              void hostT.send({
                jsonrpc: '2.0',
                id: req.id,
                result: {
                  items: [
                    {
                      resource: s1,
                      provider: 'copilot',
                      title: 'Page 1 session',
                      status: STATUS_IDLE,
                      createdAt: '2026-01-01T00:00:00.000Z',
                      modifiedAt: '2026-01-01T00:00:00.000Z',
                    },
                  ],
                  nextCursor: 'page-2',
                },
              })
            } else {
              void hostT.send({
                jsonrpc: '2.0',
                id: req.id,
                result: {
                  items: [
                    {
                      resource: s2,
                      provider: 'copilot',
                      title: 'Page 2 session',
                      status: STATUS_IDLE,
                      createdAt: '2026-01-01T00:00:00.000Z',
                      modifiedAt: '2026-01-01T00:00:00.000Z',
                    },
                  ],
                },
              })
            }
          } else if (req.method === 'subscribe') {
            const ch = params.channel as string
            if (ch === s1) {
              void hostT.send({
                jsonrpc: '2.0',
                id: req.id,
                result: {
                  snapshot: {
                    resource: s1,
                    fromSeq: 1,
                    state: { provider: 'copilot', title: 'Page 1 session', status: STATUS_IDLE, lifecycle: LIFECYCLE_READY, activeClients: [], chats: [] },
                  },
                },
              })
            } else if (ch === s2) {
              void hostT.send({
                jsonrpc: '2.0',
                id: req.id,
                result: {
                  snapshot: {
                    resource: s2,
                    fromSeq: 1,
                    state: {
                      provider: 'copilot',
                      title: 'Page 2 session',
                      status: STATUS_IDLE,
                      lifecycle: LIFECYCLE_READY,
                      activeClients: [],
                      chats: [{ resource: c2, title: 'Pending migration', status: STATUS_IDLE, modifiedAt: '2026-01-01T00:00:00.000Z' }],
                    },
                  },
                },
              })
            } else if (ch === c2) {
              void hostT.send({
                jsonrpc: '2.0',
                id: req.id,
                result: {
                  snapshot: {
                    resource: c2,
                    fromSeq: 1,
                    state: {
                      resource: c2,
                      title: 'Pending migration',
                      status: STATUS_IDLE,
                      modifiedAt: '2026-01-01T00:00:00.000Z',
                      turns: [],
                      activeTurn: {
                        id: 't-snap',
                        message: { text: 'Migrate prod table', origin: { kind: 'user' } },
                        responseParts: [
                          {
                            kind: 'toolCall',
                            toolCall: {
                              status: 'pending-confirmation',
                              toolCallId: 'tc-snap-1',
                              toolName: 'run_sql',
                              displayName: 'Run SQL',
                              invocationMessage: 'ALTER TABLE orders ADD COLUMN v2',
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              })
            }
          }
        } else if ('method' in msg && msg.method === 'dispatchAction') {
          dispatched.push(msg.params as { channel: string; action: Record<string, unknown> })
        }
      }
    })()

    const bridge = await bridgeAhpToBoard({
      board: team,
      transport: clientT,
      channel: 'agent-runs',
    })

    // Bridge followed nextCursor to page 2 and surfaced the already-pending confirmation from the snapshot
    const threadId = (await waitFor(
      () => bridge.threadForChat(c2),
      (id) => typeof id === 'string',
    ))!
    await waitFor(
      async () => (await team.thread(threadId)).replies.map((r) => r.text),
      (replies) => replies.some((r) => r.includes('Approval requested: Run SQL')),
    )

    await team.reply(threadId, 'approve')
    await waitFor(
      () => dispatched,
      (list) => list.some((d) => d.action.type === 'chat/toolCallConfirmed' && d.action.toolCallId === 'tc-snap-1'),
    )

    await bridge.close()
  })
})

describe('WebSocket transport adapter and vb serve /ahp endpoint', () => {
  it('adapts both EventEmitter (ws / @vercel/functions) and WHATWG WebSockets via fromWebSocket()', async () => {
    const sentNode: string[] = []
    const nodeListeners = new Map<string, Set<(...args: unknown[]) => void>>()
    const nodeWs: NodeWebSocketLike = {
      send: (d) => sentNode.push(d),
      close: () => {
        for (const fn of nodeListeners.get('close') ?? []) fn()
      },
      on: (ev, fn) => {
        if (!nodeListeners.has(ev)) nodeListeners.set(ev, new Set())
        nodeListeners.get(ev)!.add(fn as (...args: unknown[]) => void)
      },
      off: (ev, fn) => {
        nodeListeners.get(ev)?.delete(fn)
      },
    }

    const tNode = fromWebSocket(nodeWs)
    tNode.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: { channel: AHP_ROOT_URI } })
    expect(JSON.parse(sentNode[0]!)).toEqual({ jsonrpc: '2.0', id: 1, method: 'ping', params: { channel: AHP_ROOT_URI } })

    const nextNodeFrame = tNode.recv()
    for (const fn of nodeListeners.get('message') ?? []) fn(Buffer.from('{"jsonrpc":"2.0","id":1,"result":{}}'))
    expect(await nextNodeFrame).toEqual({ kind: 'text', text: '{"jsonrpc":"2.0","id":1,"result":{}}' })
    tNode.close()
    expect(await tNode.recv()).toBeNull()

    const sentWeb: string[] = []
    const webListeners = new Map<string, Set<(e: unknown) => void>>()
    const webWs: WebStandardWebSocketLike = {
      send: (d) => sentWeb.push(d),
      close: () => {
        for (const fn of webListeners.get('close') ?? []) fn(undefined)
      },
      addEventListener: (ev, fn) => {
        if (!webListeners.has(ev)) webListeners.set(ev, new Set())
        webListeners.get(ev)!.add(fn as (e: unknown) => void)
      },
      removeEventListener: (ev, fn) => {
        webListeners.get(ev)?.delete(fn as (e: unknown) => void)
      },
    }

    const tWeb = fromWebSocket(webWs)
    tWeb.send('{"jsonrpc":"2.0","id":2,"result":{}}')
    expect(sentWeb[0]).toBe('{"jsonrpc":"2.0","id":2,"result":{}}')
    const nextWebFrame = tWeb.recv()
    for (const fn of webListeners.get('message') ?? []) fn({ data: '{"jsonrpc":"2.0","id":2,"result":{}}' })
    expect(await nextWebFrame).toEqual({ kind: 'text', text: '{"jsonrpc":"2.0","id":2,"result":{}}' })
    tWeb.close()
    expect(await tWeb.recv()).toBeNull()
  })

  it('serves authenticated AHP over real WebSockets at /ahp in serveLocal()', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'board-ahp-ws-'))
    const served = await serveLocal({ dir, port: 0 })
    try {
      const httpBoard = createBoardClient({ url: served.url, token: served.token })
      const rootMsg = await httpBoard.post('general', 'Hello over HTTP')

      // Unauthenticated upgrade must be rejected
      await expect(WebSocketTransport.connect(served.ahpUrl)).rejects.toThrow()

      // Authenticated upgrade connects via Microsoft's official WebSocketTransport + AhpClient
      const wsTransport = await WebSocketTransport.connect(
        `${served.ahpUrl}?token=${encodeURIComponent(served.token)}`,
      )
      const client = new AhpClient(wsTransport)
      client.connect()

      const init = await client.initialize({
        clientId: 'real-ws-client',
        protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
        initialSubscriptions: [AHP_ROOT_URI],
      })
      expect(init.protocolVersion).toBe('1.0.0')
      expect((init.snapshots[0]?.state as RootState).activeSessions).toBe(1)

      const sessions = await client.request('listSessions', { channel: AHP_ROOT_URI })
      expect(sessions.items.map((s) => s.title)).toEqual(['general'])

      const cUri = chatUri(rootMsg.id)
      const { result: sub, subscription } = await client.subscribe(cUri)
      let chatState = sub.snapshot!.state as ChatState
      expect(chatState.turns.map((t) => t.message.text)).toEqual(['Hello over HTTP'])

      void (async () => {
        for await (const ev of subscription) {
          if (ev.type === 'action') {
            chatState = chatReducer(chatState, ev.params.action as ChatAction)
          }
        }
      })()

      client.dispatch(cUri, {
        type: 'chat/turnStarted' as ActionType.ChatTurnStarted,
        turnId: 'ws-turn-1',
        startedAt: new Date().toISOString(),
        message: { text: 'Reply over real WebSocket', origin: { kind: 'user' as MessageKind.User } },
      })

      await waitFor(
        () => chatState.turns.map((t) => t.message.text),
        (texts) => texts.includes('Reply over real WebSocket'),
      )

      const thread = await httpBoard.thread(rootMsg.id)
      expect(thread.replies.map((r) => r.text)).toEqual(['Reply over real WebSocket'])

      await client.shutdown()
    } finally {
      await served.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
