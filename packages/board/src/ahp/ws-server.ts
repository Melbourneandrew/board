import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { AhpTransport, JsonRpcMessage, TransportFrame } from '@microsoft/agent-host-protocol/client'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 16 * 1024 * 1024

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.alloc(2)
    header[0] = 0x80 | opcode
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

/**
 * Minimal RFC 6455 WebSocket server upgrade handler with zero runtime dependencies.
 * Upgrades an incoming HTTP Upgrade request on `socket` and returns an `AhpTransport`,
 * or `null` if the request is not a valid WebSocket upgrade.
 */
export function upgradeAhpWebSocket(req: IncomingMessage, socket: Duplex, head: Buffer): AhpTransport | null {
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase()
  const key = req.headers['sec-websocket-key']
  const version = req.headers['sec-websocket-version']
  if (upgrade !== 'websocket' || typeof key !== 'string' || !key || version !== '13') {
    return null
  }

  const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'),
  )

  const queue: (TransportFrame | null)[] = []
  const waiters: ((frame: TransportFrame | null) => void)[] = []
  let closed = false
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  let fragments: Buffer[] = []
  let fragmentedOpcode: number | null = null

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

  const closeSocket = (code = 1000) => {
    if (closed) return
    finish()
    try {
      const payload = Buffer.alloc(2)
      payload.writeUInt16BE(code, 0)
      socket.write(encodeFrame(0x8, payload))
    } catch {
      // Socket already closed.
    }
    socket.end()
  }

  const processBuffer = () => {
    while (buffer.length >= 2 && !closed) {
      const b0 = buffer[0]!
      const b1 = buffer[1]!
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (buffer.length < 4) return
        payloadLen = buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return
        const bigLen = buffer.readBigUInt64BE(2)
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          closeSocket(1009)
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        closeSocket(1009)
        return
      }

      const maskLen = masked ? 4 : 0
      if (buffer.length < offset + maskLen + payloadLen) return

      const mask = masked ? buffer.subarray(offset, offset + 4) : null
      offset += maskLen

      const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen))
      buffer = buffer.subarray(offset + payloadLen)

      if (mask) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] = payload[i]! ^ mask[i & 3]!
        }
      }

      // Control frames (ping, pong, close)
      if (opcode === 0x8) {
        closeSocket(1000)
        return
      }
      if (opcode === 0x9) {
        try {
          socket.write(encodeFrame(0xa, payload))
        } catch {}
        continue
      }
      if (opcode === 0xa) {
        continue
      }

      // Data frames (text = 0x1, binary = 0x2, continuation = 0x0)
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          if (opcode === 0x1) push({ kind: 'text', text: payload.toString('utf8') })
          else push({ kind: 'binary', data: new Uint8Array(payload) })
        } else {
          fragmentedOpcode = opcode
          fragments = [payload]
        }
      } else if (opcode === 0x0 && fragmentedOpcode !== null) {
        fragments.push(payload)
        if (fin) {
          const full = Buffer.concat(fragments)
          const op = fragmentedOpcode
          fragments = []
          fragmentedOpcode = null
          if (op === 0x1) push({ kind: 'text', text: full.toString('utf8') })
          else push({ kind: 'binary', data: new Uint8Array(full) })
        }
      }
    }
  }

  socket.on('data', (chunk: Buffer) => {
    if (closed) return
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
    processBuffer()
  })
  socket.on('close', () => finish())
  socket.on('end', () => finish())
  socket.on('error', () => finish())

  if (head.length > 0) {
    buffer = head
    processBuffer()
  }

  return {
    send(message: JsonRpcMessage | string) {
      if (closed) return
      const text = typeof message === 'string' ? message : JSON.stringify(message)
      socket.write(encodeFrame(0x1, Buffer.from(text, 'utf8')))
    },

    recv(): Promise<TransportFrame | null> {
      if (queue.length > 0) return Promise.resolve(queue.shift()!)
      if (closed) return Promise.resolve(null)
      return new Promise<TransportFrame | null>((resolve) => {
        waiters.push(resolve)
      })
    },

    close() {
      closeSocket(1000)
    },
  }
}
