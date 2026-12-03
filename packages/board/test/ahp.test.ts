import { describe, expect, it } from 'vitest'
import {
  AHP_PROTOCOL_VERSIONS,
  AHP_ROOT_URI,
  AhpErrorCodes,
  AhpProtocolError,
  JsonRpcErrorCodes,
  SessionStatus,
  bridgeAhpToBoard,
  chatUri,
  createAhpClient,
  createAhpHost,
  createMemoryTransportPair,
  fromWebSocket,
  negotiateProtocolVersion,
  parseAhpUri,
  reduceChatState,
  sessionUri,
  type ActionEnvelope,
  type AhpTransport,
  type ChatState,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type RootState,
  type SessionState,
  type SessionSummary,
  type WebSocketLike,
} from '../src/ahp/index.ts'
import { testBoard } from './harness.ts'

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

describe('AHP protocol utilities', () => {
  it('negotiates highest caret-compatible SemVer and rejects malformed or unsupported versions', () => {
    expect(negotiateProtocolVersion(['1.0.0', '1.2.0', '1.1.0'], ['1.0.0'])).toBe('1.2.0')
    expect(negotiateProtocolVersion(['2.0.0', '0.9.0'], ['1.0.0'])).toBeNull()
    expect(() => negotiateProtocolVersion(['1.0.0-alpha'], ['1.0.0'])).toThrow(AhpProtocolError)
    expect(() => negotiateProtocolVersion(['01.0.0'], ['1.0.0'])).toThrow(AhpProtocolError)
  })

  it('round-trips channel names with slashes through AHP URIs', () => {
    const s = sessionUri('team/triage')
    expect(s).toBe('ahp-session:/team%2Ftriage')
    expect(parseAhpUri(s)).toEqual({ kind: 'session', id: 'team/triage' })

    const c = chatUri('msg_123')
    expect(c).toBe('ahp-chat:/msg_123')
    expect(parseAhpUri(c)).toEqual({ kind: 'chat', id: 'msg_123' })
  })

  it('ignores unknown action types and deduplicates already-present turns in reducers', () => {
    const initial: ChatState = {
      resource: chatUri('1'),
      title: 'Test',
      status: SessionStatus.Idle,
      modifiedAt: '2026-01-01T00:00:00.000Z',
      turns: [
        {
          id: 'turn-1',
          startedAt: '2026-01-01T00:00:00.000Z',
          message: { text: 'Already in snapshot', origin: { kind: 'user' } },
          responseParts: [],
          state: 'complete',
          usage: undefined,
        },
      ],
    }
    const afterUnknown = reduceChatState(initial, { type: 'chat/futureUnknownAction', payload: 123 })
    expect(afterUnknown).toBe(initial)

    const afterDupStart = reduceChatState(initial, {
      type: 'chat/turnStarted',
      turnId: 'turn-1',
      startedAt: '2026-01-01T00:00:00.000Z',
      message: { text: 'Already in snapshot', origin: { kind: 'user' } },
    })
    expect(afterDupStart).toBe(initial)
    const afterDupComplete = reduceChatState(afterDupStart, {
      type: 'chat/turnComplete',
      turnId: 'turn-1',
      state: 'complete',
    })
    expect(afterDupComplete.turns).toHaveLength(1)
  })

  it('adapts a WebSocket-like object into an AhpTransport', () => {
    const sent: string[] = []
    const listeners = new Map<string, Set<(e: unknown) => void>>()
    const ws: WebSocketLike = {
      send: (data) => sent.push(data),
      close: () => {
        for (const fn of listeners.get('close') ?? []) fn(undefined)
      },
      addEventListener: (type, fn) => {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type)!.add(fn as (e: unknown) => void)
      },
      removeEventListener: (type, fn) => {
        listeners.get(type)?.delete(fn as (e: unknown) => void)
      },
    }

    const transport = fromWebSocket(ws)
    const received: JsonRpcMessage[] = []
    let closed = false
    transport.onMessage((m) => received.push(m))
    transport.onClose(() => {
      closed = true
    })

    transport.send({ jsonrpc: '2.0', id: 1, method: 'ping', params: { channel: AHP_ROOT_URI } })
    expect(JSON.parse(sent[0]!)).toEqual({ jsonrpc: '2.0', id: 1, method: 'ping', params: { channel: AHP_ROOT_URI } })

    for (const fn of listeners.get('message') ?? []) {
      fn({ data: JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) })
    }
    expect(received).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }])

    transport.close()
    expect(closed).toBe(false) // removeEventListener runs before ws.close()
  })
})

describe('createAhpHost + createAhpClient on board()', () => {
  it('supports ping before initialize and rejects unsupported protocol versions with -32005', async () => {
    const team = testBoard()
    const host = createAhpHost({ board: team })
    const [clientTransport, hostTransport] = createMemoryTransportPair()
    host.connect(hostTransport)

    const client = createAhpClient({ transport: clientTransport, protocolVersions: ['2.0.0'] })
    await expect(client.ping()).resolves.toBeUndefined()

    await expect(client.initialize()).rejects.toMatchObject({
      code: AhpErrorCodes.UnsupportedProtocolVersion,
      data: { supportedVersions: [...AHP_PROTOCOL_VERSIONS] },
    })

    host.close()
  })

  it('lists board channels with pagination, creates sessions/chats, and syncs across multiple clients', async () => {
    const team = testBoard()
    await team.createChannel('alpha')
    const rootMsg = await team.post('alpha', 'First thread in alpha')
    await team.reply(rootMsg.id, 'Existing reply')
    await team.createChannel('beta')

    const host = createAhpHost({ board: team })
    const [c1Transport, h1Transport] = createMemoryTransportPair()
    const [c2Transport, h2Transport] = createMemoryTransportPair()
    host.connect(h1Transport)
    host.connect(h2Transport)

    const client1 = createAhpClient({ transport: c1Transport, clientId: 'c1' })
    const client2 = createAhpClient({ transport: c2Transport, clientId: 'c2' })

    const init1 = await client1.initialize({ initialSubscriptions: [AHP_ROOT_URI] })
    expect(init1.protocolVersion).toBe('1.1.0')
    expect(init1.serverInfo?.name).toBe('@vercel/board')
    expect((client1.getState<RootState>(AHP_ROOT_URI))?.activeSessions).toBe(2)

    await client2.initialize({ initialSubscriptions: [AHP_ROOT_URI] })

    // Pagination on listSessions
    const page1 = await client1.listSessions({ limit: 1 })
    expect(page1.items).toHaveLength(1)
    expect(page1.nextCursor).toBeTruthy()
    const page2 = await client1.listSessions({ limit: 1, cursor: page1.nextCursor })
    expect(page2.items).toHaveLength(1)
    expect(page2.items[0]!.resource).not.toBe(page1.items[0]!.resource)

    // Subscribe to existing session & chat
    const alphaUri = sessionUri('alpha')
    const { snapshot: sessionSnap } = await client1.subscribe<SessionState>(alphaUri)
    expect(sessionSnap.state.chats).toHaveLength(1)
    expect(sessionSnap.state.chats[0]!.resource).toBe(chatUri(rootMsg.id))

    const threadUri = chatUri(rootMsg.id)
    const { snapshot: chatSnap } = await client1.subscribe<ChatState>(threadUri)
    expect(chatSnap.state.turns.map((t) => t.message.text)).toEqual(['First thread in alpha', 'Existing reply'])

    // Missing session/chat returns AHP error codes
    await expect(client1.subscribe(sessionUri('does-not-exist'))).rejects.toMatchObject({
      code: AhpErrorCodes.SessionNotFound,
    })
    await expect(client1.subscribe(chatUri('999999'))).rejects.toMatchObject({
      code: AhpErrorCodes.NotFound,
    })

    // client2 watches root/sessionAdded when client1 creates a session
    const addedSessions: SessionSummary[] = []
    client2.onNotification((method, params) => {
      if (method === 'root/sessionAdded') addedSessions.push(params.summary as SessionSummary)
    })

    const created = await client1.createSession({ channel: sessionUri('gamma') })
    expect(created.resource).toBe(sessionUri('gamma'))
    await waitFor(
      () => addedSessions,
      (list) => list.some((s) => s.resource === sessionUri('gamma')),
    )
    await expect(client1.createSession({ channel: sessionUri('gamma') })).rejects.toMatchObject({
      code: AhpErrorCodes.SessionAlreadyExists,
    })

    // Both clients subscribe to the thread; client1 dispatches chat/turnStarted → writes to board & updates client2 once
    await client2.subscribe<ChatState>(threadUri)
    client1.dispatchAction(threadUri, {
      type: 'chat/turnStarted',
      turnId: 'turn-from-c1',
      startedAt: new Date().toISOString(),
      message: { text: 'Hello from client1', origin: { kind: 'user' } },
    })

    await waitFor(
      () => client2.getState<ChatState>(threadUri)?.turns.map((t) => t.message.text) ?? [],
      (texts) => texts.includes('Hello from client1'),
    )
    // Verify it actually wrote to the underlying board thread and did not double-emit
    const boardThread = await team.thread(rootMsg.id)
    expect(boardThread.replies.map((r) => r.text)).toEqual(['Existing reply', 'Hello from client1'])
    expect(client2.getState<ChatState>(threadUri)?.turns.filter((t) => t.message.text === 'Hello from client1')).toHaveLength(1)

    // External board write streams live to subscribed AHP clients
    await team.reply(rootMsg.id, 'External board reply')
    await waitFor(
      () => client1.getState<ChatState>(threadUri)?.turns.map((t) => t.message.text) ?? [],
      (texts) => texts.includes('External board reply'),
    )

    client1.close()
    client2.close()
    host.close()
  })

  it('supports reconnect replay within buffer and falls back to snapshot when buffer overflows', async () => {
    const team = testBoard()
    const rootMsg = await team.post('ops', 'Incident thread')

    const host = createAhpHost({ board: team, maxReplaySize: 2 })
    const [c1T, h1T] = createMemoryTransportPair()
    host.connect(h1T)

    const client = createAhpClient({ transport: c1T, clientId: 'reconnector' })
    await client.initialize({ initialSubscriptions: [AHP_ROOT_URI] })
    const cUri = chatUri(rootMsg.id)
    await client.subscribe<ChatState>(cUri)
    const seqBefore = client.lastSeenServerSeq

    // Unsubscribe temporarily so we miss the next action, then reconnect with lastSeenServerSeq
    client.unsubscribe(cUri)
    await team.reply(rootMsg.id, 'Missed while offline')
    await waitFor(() => host.serverSeq, (s) => s > seqBefore)

    // Replay case (2 envelopes for one reply: turnStarted + turnComplete, fits in maxReplaySize: 2? session/chatUpdated is a 3rd)
    // With maxReplaySize: 2, 3 actions overflow the buffer -> snapshot fallback!
    const reconnected = await client.reconnect([cUri, chatUri('nonexistent')])
    expect(reconnected.type).toBe('snapshot')
    expect(reconnected.missing).toEqual([chatUri('nonexistent')])
    expect(client.getState<ChatState>(cUri)?.turns.map((t) => t.message.text)).toContain('Missed while offline')

    client.close()
    host.close()

    // Now test exact replay with a larger replay buffer by dropping incoming frames during an outage
    const host2 = createAhpHost({ board: team, maxReplaySize: 50 })
    const [rawC2T, h2T] = createMemoryTransportPair()
    let dropIncoming = false
    const flakyC2T: AhpTransport = {
      send: (m) => rawC2T.send(m),
      onMessage: (fn) => rawC2T.onMessage((m) => { if (!dropIncoming) fn(m) }),
      onClose: (fn) => rawC2T.onClose(fn),
      close: () => rawC2T.close(),
    }
    host2.connect(h2T)

    const client2 = createAhpClient({ transport: flakyC2T, clientId: 'reconnector-2' })
    await client2.initialize({ initialSubscriptions: [AHP_ROOT_URI] })
    await client2.subscribe<ChatState>(cUri)
    const seq2 = client2.lastSeenServerSeq

    dropIncoming = true
    await team.reply(rootMsg.id, 'Replayed reply')
    await waitFor(() => host2.serverSeq, (s) => s > seq2)
    dropIncoming = false

    const replayed = await client2.reconnect([cUri])
    expect(replayed.type).toBe('replay')
    if (replayed.type === 'replay') {
      expect(replayed.actions.some((a) => a.action.type === 'chat/turnStarted')).toBe(true)
    }
    expect(client2.getState<ChatState>(cUri)?.turns.map((t) => t.message.text)).toContain('Replayed reply')

    // Also verify reconnect works directly on a brand-new transport without calling initialize first
    const [freshClientT, freshHostT] = createMemoryTransportPair()
    host2.connect(freshHostT)
    const freshClient = createAhpClient({ transport: freshClientT, clientId: 'reconnector-2' })
    const freshReconnect = await freshClient.reconnect([cUri])
    expect(freshReconnect.type).toBe('replay')
    if (freshReconnect.type === 'replay') {
      expect(freshReconnect.actions.length).toBeGreaterThan(0)
    }

    freshClient.close()
    client2.close()
    host2.close()
  })
})

describe('bridgeAhpToBoard (external AHP agent host <-> board)', () => {
  /** Minimal external AHP agent host harness for testing the client bridge end-to-end. */
  function createMockExternalAhpHost() {
    const sUri = sessionUri('agent-session-1')
    const cUri = chatUri('agent-chat-1')
    let seq = 0
    const subs = new Set<string>()
    let transport: AhpTransport | null = null
    const dispatched: { channel: string; action: Record<string, unknown> }[] = []

    const sendAction = (channel: string, action: Record<string, unknown>) => {
      if (!transport || !subs.has(channel)) return
      const env: ActionEnvelope = { channel, action: action as ActionEnvelope['action'], serverSeq: ++seq }
      const notif: JsonRpcNotification<'action', ActionEnvelope> = { jsonrpc: '2.0', method: 'action', params: env }
      transport.send(notif)
    }

    const sessionSummary: SessionSummary = {
      resource: sUri,
      provider: 'copilot',
      title: 'Pre-merge check',
      status: SessionStatus.Idle,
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
        t.onMessage((msg: JsonRpcMessage) => {
          if ('id' in msg && 'method' in msg) {
            const req = msg as JsonRpcRequest
            const params = req.params as Record<string, unknown>
            if (req.method === 'initialize') {
              const initSubs = (params.initialSubscriptions as string[] | undefined) ?? []
              for (const u of initSubs) subs.add(u)
              t.send({
                jsonrpc: '2.0',
                id: req.id,
                result: {
                  protocolVersion: '1.1.0',
                  serverSeq: seq,
                  snapshots: initSubs.includes(AHP_ROOT_URI)
                    ? [{ resource: AHP_ROOT_URI, state: { agents: [] }, fromSeq: seq }]
                    : [],
                },
              })
            } else if (req.method === 'listSessions') {
              t.send({ jsonrpc: '2.0', id: req.id, result: { items: [sessionSummary] } })
            } else if (req.method === 'subscribe') {
              const ch = params.channel as string
              subs.add(ch)
              if (ch === sUri) {
                t.send({
                  jsonrpc: '2.0',
                  id: req.id,
                  result: {
                    snapshot: {
                      resource: sUri,
                      fromSeq: seq,
                      state: {
                        ...sessionSummary,
                        lifecycle: 'ready',
                        activeClients: [],
                        chats: [
                          {
                            resource: cUri,
                            title: 'Pre-merge check',
                            status: SessionStatus.Idle,
                            modifiedAt: '2026-01-01T00:00:00.000Z',
                          },
                        ],
                      } satisfies SessionState,
                    },
                  },
                })
              } else if (ch === cUri) {
                t.send({
                  jsonrpc: '2.0',
                  id: req.id,
                  result: {
                    snapshot: {
                      resource: cUri,
                      fromSeq: seq,
                      state: {
                        resource: cUri,
                        title: 'Pre-merge check',
                        status: SessionStatus.Idle,
                        modifiedAt: '2026-01-01T00:00:00.000Z',
                        turns: [],
                      } satisfies ChatState,
                    },
                  },
                })
              }
            } else {
              t.send({
                jsonrpc: '2.0',
                id: req.id,
                error: { code: JsonRpcErrorCodes.MethodNotFound, message: `Unknown method: ${req.method}` },
              })
            }
          } else if ('method' in msg && msg.method === 'dispatchAction') {
            const p = msg.params as { channel: string; action: Record<string, unknown> }
            dispatched.push(p)
          }
        })
      },
    }
  }

  it('mirrors AHP turns and tool approvals to board and dispatches board replies back to AHP', async () => {
    const team = testBoard()
    const extHost = createMockExternalAhpHost()
    const [clientT, hostT] = createMemoryTransportPair()
    extHost.attach(hostT)

    const bridge = await bridgeAhpToBoard({
      board: team,
      transport: clientT,
      channel: 'agent-runs',
      profile: 'copilot',
    })

    // 1. External AHP host streams a turn that pauses for tool confirmation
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
        type: 'toolCall',
        id: 'part-tc-1',
        toolCall: {
          status: 'pending-confirmation',
          toolCallId: 'tc-1',
          toolName: 'run_tests',
          displayName: 'Run tests',
          intention: 'Run npm test -- chat',
        },
      },
    })

    // Bridge creates a board thread and posts the approval prompt
    const threadId = (await waitFor(
      () => bridge.threadForChat(extHost.cUri),
      (id) => typeof id === 'string',
    ))!
    await waitFor(
      async () => (await team.thread(threadId)).replies.map((r) => r.text),
      (replies) => replies.some((r) => r.includes('Approval requested: Run tests')),
    )

    // 2. A human replies "approve" on the board thread → bridge dispatches chat/toolCallConfirmed
    await team.reply(threadId, 'approve')
    await waitFor(
      () => extHost.dispatched,
      (list) => list.some((d) => d.action.type === 'chat/toolCallConfirmed' && d.action.approved === true && d.action.toolCallId === 'tc-1'),
    )

    // 3. External AHP host streams markdown response and completes the turn → bridge posts it on the board
    extHost.sendAction(extHost.cUri, {
      type: 'chat/responsePart',
      turnId: 't1',
      part: { type: 'markdown', id: 'md-1', content: 'All 42 ' },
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
      state: 'complete',
    })

    await waitFor(
      async () => (await team.thread(threadId)).replies.map((r) => r.text),
      (replies) => replies.includes('All 42 chat reducer tests passed.'),
    )

    // The turn's original prompt was already posted as the thread root during approval — must not be reposted as a reply
    const repliesAfterApproval = (await team.thread(threadId)).replies.map((r) => r.text)
    expect(repliesAfterApproval).not.toContain('Run the reducer tests before I merge.')

    // 4. A human sends a follow-up reply on the board → bridge dispatches chat/turnStarted to the AHP host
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

    // Ensure the bridge's own board messages never echoed back to the AHP host as user turns
    expect(
      extHost.dispatched.filter(
        (d) => d.action.type === 'chat/turnStarted' && (d.action.message as { text: string }).text.includes('42'),
      ),
    ).toHaveLength(0)

    bridge.close()
  })
})
