// Short-lived Gadget link session for LINE receipt confirmations.
//
// Unlike sendSideChat (connect, post once, disconnect), this session
// opens the side-chat subscription first, keeps it open while receipt
// decisions are pending, and posts further forwarded LINE messages over
// the same connection. The caller owns the lifetime: it closes the
// session when every pending request is resolved or expired. There is
// no reconnect; on disconnect the caller expires pending requests.

import type { Outcome } from '../delivery.ts'
import {
  connectSocket,
  openChannel,
  registrationEnvelopes,
  subscribeRequest,
  type ChatItem,
  type Vm,
} from './chat.ts'
import { bodyEnvelope, cancelEnvelope, ControlMessages, requestEnvelope } from './wire.ts'

const controlStream = 1
const subscribeStream = 2
const firstPostStream = 3
const establishTimeoutMs = 75_000
const postTimeoutMs = 75_000
// One subscription event is at most 256KiB in the reference implementation.
export const maxSubscriptionLineBytes = 256 * 1024

export type ReceiptPostResult = { outcome: Outcome; messageId?: string }

export type ReceiptSession = {
  post(message: string, items?: ChatItem[]): Promise<ReceiptPostResult>
  close(): void
  // Resolves when the connection has ended, for any reason.
  done: Promise<void>
  readonly closed: boolean
}

// The post acknowledgement carries the posted user message's ID, either
// wrapped in `result` or at the top level; accept both shapes.
export function extractAckMessageId(ack: unknown): string | undefined {
  if (!ack || typeof ack !== 'object' || Array.isArray(ack)) return undefined
  const record = ack as Record<string, unknown>
  const result =
    record.result && typeof record.result === 'object' && !Array.isArray(record.result)
      ? (record.result as Record<string, unknown>)
      : undefined
  for (const candidate of [result?.message_id, record.message_id, result?.id, record.id])
    if (typeof candidate === 'string' && candidate) return candidate
  return undefined
}

// Splits an NDJSON byte stream into lines with a hard per-line cap.
// Empty lines are keepalives and are dropped.
export class NdjsonSplitter {
  private buffered = ''
  private readonly decoder = new TextDecoder('utf-8', { fatal: true })

  push(chunk: Uint8Array): string[] {
    this.buffered += this.decoder.decode(chunk, { stream: true })
    const lines: string[] = []
    let index: number
    while ((index = this.buffered.indexOf('\n')) >= 0) {
      const line = this.buffered.slice(0, index).trim()
      this.buffered = this.buffered.slice(index + 1)
      if (line) lines.push(line)
    }
    if (this.buffered.length > maxSubscriptionLineBytes)
      throw new Error('Subscription event too large')
    return lines
  }
}

type PendingPost = {
  status?: number
  bytes: number
  text: string
  written: boolean
  resolve: (result: ReceiptPostResult) => void
}

export async function openReceiptSession(
  vm: Vm,
  nodeId: string,
  sessionId: string,
  onEventLine: (line: string) => void,
): Promise<ReceiptSession> {
  const controller = new AbortController()
  const establishTimer = setTimeout(() => controller.abort(), establishTimeoutMs)
  let socket: (WebSocket & { accept(): void }) | undefined
  let closed = false
  const posts = new Map<number, PendingPost>()
  let nextPostStream = firstPostStream
  let postChain: Promise<unknown> = Promise.resolve()
  let finishDone!: () => void
  const done = new Promise<void>((resolve) => {
    finishDone = resolve
  })

  function shutdown() {
    if (closed) return
    closed = true
    clearTimeout(establishTimer)
    controller.abort()
    try {
      if (socket && socket.readyState < 2) socket.close(1000)
    } catch {
      // The peer may have closed first.
    }
    for (const pending of posts.values())
      pending.resolve({ outcome: pending.written ? 'unknown' : 'not_sent' })
    posts.clear()
    finishDone()
  }

  try {
    socket = await connectSocket(vm, controller.signal)
    const { write, read } = await openChannel(socket, controller.signal)
    const registration = crypto.randomUUID()
    for (const envelope of registrationEnvelopes(controlStream, nodeId, registration))
      await write(envelope)

    const messages = new ControlMessages()
    const splitter = new NdjsonSplitter()
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let registered = false
    let subscribed = false
    let establish!: { resolve: () => void; reject: (error: Error) => void }
    const established = new Promise<void>((resolve, reject) => {
      establish = { resolve, reject }
    })

    const readLoop = (async () => {
      try {
        while (!closed) {
          const frame = await read()
          if (frame.reset) throw new Error('Muse reset an active Link stream')
          if (frame.stream === controlStream) {
            if (
              frame.ended ||
              (frame.status !== undefined && (frame.status < 200 || frame.status >= 300))
            )
              throw new Error('Muse closed the control stream')
            for (const reply of messages.push(frame.body)) {
              if (reply.event === 'link.unpaired' || reply.event === 'node.unpaired')
                throw new Error('Device unpaired')
              if (registered || reply.id !== registration || reply.method !== undefined)
                continue
              if (reply.error || reply.ok === false)
                throw new Error('Muse rejected gadget registration')
              registered = true
              await write(subscribeRequest(subscribeStream, sessionId))
            }
          } else if (frame.stream === subscribeStream) {
            if (frame.status !== undefined) {
              if (frame.status === 404) throw new Error('Side chat not found')
              if (frame.status < 200 || frame.status >= 300)
                throw new Error('Side chat subscription failed')
              if (!subscribed) {
                subscribed = true
                clearTimeout(establishTimer)
                establish.resolve()
              }
            }
            if (frame.body.length)
              for (const line of splitter.push(frame.body)) {
                try {
                  onEventLine(line)
                } catch (error) {
                  console.warn('Receipt event handling failed', error)
                }
              }
            if (frame.ended) throw new Error('Muse ended the subscription stream')
          } else {
            const pending = posts.get(frame.stream)
            if (!pending) continue
            if (frame.status !== undefined) {
              if (pending.status !== undefined || frame.status < 100 || frame.status > 599)
                throw new Error('Invalid Muse response status')
              pending.status = frame.status
            }
            pending.bytes += frame.body.length
            if (pending.status === undefined || pending.bytes > 1024 * 1024)
              throw new Error('Invalid Muse response body')
            pending.text += decoder.decode(frame.body, { stream: !frame.ended })
            if (frame.ended) {
              posts.delete(frame.stream)
              if (pending.status === 429) pending.resolve({ outcome: 'not_sent' })
              else if (pending.status < 200 || pending.status >= 300)
                pending.resolve({ outcome: 'unknown' })
              else {
                try {
                  const ack: unknown = JSON.parse(pending.text)
                  const messageId = extractAckMessageId(ack)
                  pending.resolve({
                    outcome:
                      ack !== null && typeof ack === 'object' && !Array.isArray(ack)
                        ? 'sent'
                        : 'unknown',
                    ...(messageId ? { messageId } : {}),
                  })
                } catch {
                  pending.resolve({ outcome: 'unknown' })
                }
              }
            }
          }
        }
      } catch (error) {
        if (!subscribed)
          establish.reject(error instanceof Error ? error : new Error('Link session failed'))
      } finally {
        shutdown()
      }
    })()
    void readLoop
    await established

    async function postOnce(
      message: string,
      items?: ChatItem[],
    ): Promise<ReceiptPostResult> {
      if (closed) return { outcome: 'not_sent' }
      const stream = nextPostStream++
      const result = new Promise<ReceiptPostResult>((resolve) => {
        posts.set(stream, { bytes: 0, text: '', written: false, resolve })
      })
      const timer = setTimeout(() => {
        const pending = posts.get(stream)
        if (pending) {
          posts.delete(stream)
          pending.resolve({ outcome: pending.written ? 'unknown' : 'not_sent' })
        }
      }, postTimeoutMs)
      try {
        const headers: [string, string][] = [
          ['Content-Type', 'application/json'],
          ['x-request-id', crypto.randomUUID()],
          ['x-app-id', 'musegadget'],
        ]
        const body = new TextEncoder().encode(
          JSON.stringify({
            message,
            output_modality: 'text',
            device_id: nodeId,
            session_id: sessionId,
            ...(items?.length ? { items } : {}),
          }),
        )
        if (body.length <= 64 * 1024) {
          await write(requestEnvelope(stream, '/chat/stream', headers, body))
        } else {
          await write(requestEnvelope(stream, '/chat/stream', headers))
          for (let start = 0; start < body.length; start += 16 * 1024) {
            const end = Math.min(start + 16 * 1024, body.length)
            await write(bodyEnvelope(stream, body.subarray(start, end), end === body.length))
          }
        }
        const pending = posts.get(stream)
        if (pending) pending.written = true
        return await result
      } catch {
        const pending = posts.get(stream)
        posts.delete(stream)
        return { outcome: pending?.written ? 'unknown' : 'not_sent' }
      } finally {
        clearTimeout(timer)
      }
    }

    return {
      post(message, items) {
        const run = postChain.then(() => postOnce(message, items))
        postChain = run.then(
          () => {},
          () => {},
        )
        return run
      },
      close() {
        if (!closed) void write(cancelEnvelope(subscribeStream)).catch(() => {})
        shutdown()
      },
      done,
      get closed() {
        return closed
      },
    }
  } catch (error) {
    shutdown()
    throw error
  }
}
