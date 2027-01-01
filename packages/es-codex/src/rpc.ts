import { randomBytes } from "node:crypto"
import type { Socket } from "bun"
import type { Notification, ServerRequest } from "./protocol"

// Codex serves its local socket as a WebSocket over a unix socket. Bun's WebSocket client cannot dial one, so this is
// the small text-only client the protocol needs: one masked frame per message out, fragments joined coming in.

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message)
  }
}

type Handlers = { notification: (value: Notification) => void; request: (value: ServerRequest) => void; closed: () => void }
type Reply = { id?: number | string; method?: string; result?: unknown; error?: { code?: number; message?: string } }

export type Rpc = Awaited<ReturnType<typeof connect>>

const encode = (text: string, opcode = 1) => {
  const payload = Buffer.from(text)
  const mask = randomBytes(4)
  const size = payload.length
  const header =
    size < 126 ? Buffer.from([0x80 | opcode, 0x80 | size])
    : size < 65536 ? Buffer.from([0x80 | opcode, 0x80 | 126, size >> 8, size & 255])
    : Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | 127, 0, 0, 0, 0]), Buffer.from([(size >>> 24) & 255, (size >>> 16) & 255, (size >>> 8) & 255, size & 255])])
  for (let index = 0; index < size; index++) payload[index]! ^= mask[index & 3]!
  return Buffer.concat([header, mask, payload])
}

export const connect = async (path: string, handlers: Handlers) => {
  const waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  const state = { id: 0, open: false, closed: false, buffer: Buffer.alloc(0) as Buffer, fragments: [] as Buffer[], out: Buffer.alloc(0) as Buffer }
  const opened = Promise.withResolvers<void>()

  const finish = () => {
    if (state.closed) return
    state.closed = true
    opened.reject(new RpcError("Codex is not reachable"))
    for (const call of waiting.values()) call.reject(new RpcError("The connection to Codex closed"))
    waiting.clear()
    handlers.closed()
  }
  const receive = (text: string) => {
    const value = JSON.parse(text) as Reply
    if (value.method && value.id !== undefined) return handlers.request(value as ServerRequest)
    if (value.method) return handlers.notification(value as Notification)
    const call = waiting.get(Number(value.id))
    waiting.delete(Number(value.id))
    if (value.error) return call?.reject(new RpcError(value.error.message ?? "Codex refused the request", value.error.code))
    call?.resolve(value.result)
  }
  // One frame off the buffer, or false when it is not complete yet.
  const frame = (): boolean => {
    const data = state.buffer
    if (data.length < 2) return false
    const short = data[1]! & 127
    const offset = short === 126 ? 4 : short === 127 ? 10 : 2
    if (data.length < offset) return false
    const size = short === 126 ? data.readUInt16BE(2) : short === 127 ? Number(data.readBigUInt64BE(2)) : short
    if (data.length < offset + size) return false
    const payload = data.subarray(offset, offset + size)
    state.buffer = data.subarray(offset + size)
    const opcode = data[0]! & 15
    if (opcode === 8) return socket.end(), false
    if (opcode === 9) return write(encode(payload.toString(), 10)), true
    if (opcode > 2) return true
    state.fragments.push(payload)
    if (!(data[0]! & 128)) return true
    const text = Buffer.concat(state.fragments).toString()
    state.fragments = []
    receive(text)
    return true
  }
  const write = (data: Buffer): void => {
    state.out = state.out.length ? Buffer.concat([state.out, data]) : data
    flush()
  }
  const flush = (): void => {
    if (!state.out.length) return
    state.out = state.out.subarray(Math.max(0, socket.write(state.out)))
  }

  const socket: Socket = await Bun.connect({
    unix: path,
    socket: {
      data: (_, chunk) => {
        state.buffer = state.buffer.length ? Buffer.concat([state.buffer, chunk]) : Buffer.from(chunk)
        if (!state.open) {
          const end = state.buffer.indexOf("\r\n\r\n")
          if (end < 0) return
          if (!state.buffer.subarray(0, end).toString().startsWith("HTTP/1.1 101")) return void socket.end()
          state.buffer = state.buffer.subarray(end + 4)
          state.open = true
          opened.resolve()
        }
        while (frame());
      },
      drain: flush,
      close: finish,
      error: finish,
    },
  })
  write(Buffer.from(`GET / HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n\r\n`))
  await opened.promise

  const call = <T>(method: string, params: unknown) =>
    new Promise<T>((resolve, reject) => {
      if (state.closed) return reject(new RpcError("Codex is not connected"))
      const id = ++state.id
      waiting.set(id, { resolve: (value) => resolve(value as T), reject })
      write(encode(JSON.stringify({ id, method, params })))
    })
  await call("initialize", {
    clientInfo: { name: "electric_sheep", title: "Electric Sheep", version: "0.1.0" },
    capabilities: { experimentalApi: true, requiredHumanApproval: true, requestAttestation: false },
  })
  write(encode(JSON.stringify({ method: "initialized" })))
  return {
    call,
    respond: (id: number | string, result: unknown) => write(encode(JSON.stringify({ id, result }))),
    close: () => socket.end(),
  }
}
