import type { AhpTransport, JsonRpcMessage, TransportFrame } from '@microsoft/agent-host-protocol/client'

/** EventEmitter-style WebSocket (`ws` and `@vercel/functions` `upgradeWebSocket`). */
export type NodeWebSocketLike = {
  send(data: string): void
  close(code?: number, reason?: string): void
  on(event: 'message', listener: (data: unknown) => void): unknown
  on(event: 'close', listener: () => void): unknown
  on(event: 'error', listener: (err: unknown) => void): unknown
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown
}

/** WHATWG WebSocket (browser global `WebSocket`, Node 22+ global `WebSocket`). */
export type WebStandardWebSocketLike = {
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: () => void): void
  addEventListener(type: 'error', listener: () => void): void
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  removeEventListener(type: 'close', listener: () => void): void
  removeEventListener(type: 'error', listener: () => void): void
}

export type WebSocketLike = NodeWebSocketLike | WebStandardWebSocketLike

function isNodeSocket(ws: WebSocketLike): ws is NodeWebSocketLike {
  return typeof (ws as NodeWebSocketLike).on === 'function'
}

function toText(data: unknown): string {
  if (typeof data === 'string') return data
  if (data instanceof Uint8Array) return new TextDecoder().decode(data)
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data))
  if (Array.isArray(data)) {
    const parts = data.map((part) => toText(part))
    return parts.join('')
  }
  return String(data)
}

/**
 * Adapts a WebSocket (Node `ws`, `@vercel/functions` `upgradeWebSocket`, or browser/Node global
 * `WebSocket`) into an `@microsoft/agent-host-protocol` `AhpTransport`.
 */
export function fromWebSocket(socket: WebSocketLike): AhpTransport {
  const queue: (TransportFrame | null)[] = []
  const waiters: ((frame: TransportFrame | null) => void)[] = []
  let closed = false

  const push = (frame: TransportFrame | null) => {
    const waiter = waiters.shift()
    if (waiter) waiter(frame)
    else queue.push(frame)
  }

  const finish = () => {
    if (closed) return
    closed = true
    while (waiters.length > 0) waiters.shift()!(null)
  }

  let detach: () => void

  if (isNodeSocket(socket)) {
    const onMessage = (data: unknown) => {
      if (closed) return
      push({ kind: 'text', text: toText(data) })
    }
    const onClose = () => finish()
    const onError = () => finish()

    socket.on('message', onMessage)
    socket.on('close', onClose)
    socket.on('error', onError)

    detach = () => {
      const remove = socket.off?.bind(socket) ?? socket.removeListener?.bind(socket)
      if (!remove) return
      remove('message', onMessage as (...args: unknown[]) => void)
      remove('close', onClose)
      remove('error', onError)
    }
  } else {
    const onMessage = (event: { data: unknown }) => {
      if (closed) return
      push({ kind: 'text', text: toText(event.data) })
    }
    const onClose = () => finish()
    const onError = () => finish()

    socket.addEventListener('message', onMessage)
    socket.addEventListener('close', onClose)
    socket.addEventListener('error', onError)

    detach = () => {
      socket.removeEventListener('message', onMessage)
      socket.removeEventListener('close', onClose)
      socket.removeEventListener('error', onError)
    }
  }

  return {
    send(message: JsonRpcMessage | string) {
      if (closed) return
      socket.send(typeof message === 'string' ? message : JSON.stringify(message))
    },

    recv(): Promise<TransportFrame | null> {
      if (queue.length > 0) return Promise.resolve(queue.shift()!)
      if (closed) return Promise.resolve(null)
      return new Promise<TransportFrame | null>((resolve) => {
        waiters.push(resolve)
      })
    },

    close() {
      if (closed) return
      detach()
      finish()
      try {
        socket.close()
      } catch {
        // Already closed.
      }
    },
  }
}
