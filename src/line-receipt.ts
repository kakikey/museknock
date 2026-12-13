// Receipt-confirmation logic for the LINE group (step 4 of the spec).
//
// Marker convention: Muse marks a receipt confirmation by starting a line
// of its side-chat reply with `LINE返信：`. Only that line's remainder is
// sent to LINE, and only when the assistant message correlates to a
// pending LINE request. Assistant messages without the marker are never
// forwarded, so operational chat text cannot leak into the group.
//
// This module is pure logic (no I/O): marker extraction, allowlist
// parsing, the Reply-vs-Push decision, subscription event parsing, and
// the correlator that matches assistant messages to pending requests.
// Persistence lives in line-receipt-store.ts; the link session lives in
// link/receipt-session.ts.

export const receiptMarker = 'LINE返信：'

// A pending request waits at most five minutes for a marked reply.
export const pendingLifetimeMs = 5 * 60_000
// Reply tokens are short-lived; the reference implementation switches to
// Push after 50 seconds. The window is measured from the LINE webhook
// timestamp.
export const replyWindowMs = 50_000
// Subscription events arriving before a pending request is registered
// (for example before the post acknowledgement) are buffered up to this
// many entries, matching the reference implementation.
export const preAckBufferCap = 64

export function extractReceipt(text: string): string | null {
  for (const line of text.split('\n')) {
    const trimmed = line.trimStart()
    if (!trimmed.startsWith(receiptMarker)) continue
    const receipt = trimmed.slice(receiptMarker.length).trim()
    if (receipt) return receipt.slice(0, 5000)
  }
  return null
}

export function isAllowlisted(
  senderId: string | undefined,
  allowedSenders: readonly string[],
): boolean {
  return senderId !== undefined && allowedSenders.includes(senderId)
}

export function decideReceiptSend(input: {
  now: number
  webhookAt: number
  replyToken: string | null | undefined
}): 'reply' | 'push' {
  if (input.replyToken && input.now - input.webhookAt <= replyWindowMs) return 'reply'
  return 'push'
}

// One parsed subscription event from /chat/subscribe (NDJSON). Only the
// fields the correlator needs are kept.
export type ChatEvent = {
  name: string
  seq?: number
  messageId?: string
  parentId?: string
  role?: string
  text?: string
  finalText?: string
  displayTextReady?: boolean
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

export function parseChatEvent(line: string): ChatEvent | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return null
  }
  const event = asRecord(parsed)
  if (!event || event.type !== 'event') return null
  const name = asString(event.event) ?? asString(event.name)
  if (!name) return null
  const payload = asRecord(event.payload) ?? {}
  const seq =
    typeof event.seq === 'number'
      ? event.seq
      : typeof payload.seq === 'number'
        ? payload.seq
        : undefined
  return {
    name,
    seq,
    messageId:
      asString(payload.message_id) ?? asString(event.message_id) ?? asString(payload.id),
    parentId: asString(payload.reply_to_message_id) ?? asString(payload.parent_message_id),
    role: asString(payload.role),
    text: asString(payload.text),
    finalText:
      asString(payload.display_text) ?? asString(payload.transcript) ?? asString(payload.content),
    displayTextReady:
      typeof payload.display_text_ready === 'boolean' ? payload.display_text_ready : undefined,
  }
}

export type PendingRequest = {
  id: string
  // Muse message ID of the forwarded LINE message, from the post ack.
  // Null when the ack carried no ID; positional routing still applies.
  postedMessageId: string | null
  postedAt: number
  expiresAt: number
}

export type ReceiptAction = { pendingId: string; text: string }

// Matches assistant messages from the subscription stream to pending
// LINE requests, FIFO. Parent references win; when an assistant message
// has no usable parent, it is attributed positionally to the oldest
// unresolved pending request. A pending request resolves only when a
// correlated assistant message contains the receipt marker; unmarked
// messages never resolve it, so a later marked follow-up still counts.
export class ReceiptCorrelator {
  private pendings: PendingRequest[] = []
  private buffered: ChatEvent[] = []
  private readonly seenRowSeq = { value: -Infinity }
  private readonly seenLiveSeq = { value: -Infinity }
  private readonly completedAssistantIds = new Set<string>()
  private readonly deltaText = new Map<string, string>()

  // Registers a pending request and replays buffered events against it.
  addPending(pending: PendingRequest): ReceiptAction[] {
    this.pendings.push(pending)
    const replay = this.buffered
    this.buffered = []
    const actions: ReceiptAction[] = []
    for (const event of replay) actions.push(...this.route(event))
    return actions
  }

  setPostedMessageId(pendingId: string, messageId: string) {
    const pending = this.pendings.find((entry) => entry.id === pendingId)
    if (pending && !pending.postedMessageId) pending.postedMessageId = messageId
  }

  removePending(pendingId: string) {
    this.pendings = this.pendings.filter((entry) => entry.id !== pendingId)
  }

  get unresolvedCount() {
    return this.pendings.length
  }

  pendingIds(): string[] {
    return this.pendings.map((entry) => entry.id)
  }

  // Drops pendings past their expiry; returns their IDs.
  expire(now: number): string[] {
    const expired = this.pendings.filter((entry) => entry.expiresAt <= now)
    if (expired.length)
      this.pendings = this.pendings.filter((entry) => entry.expiresAt > now)
    return expired.map((entry) => entry.id)
  }

  nextExpiryAt(): number | null {
    if (!this.pendings.length) return null
    return Math.min(...this.pendings.map((entry) => entry.expiresAt))
  }

  handleEvent(event: ChatEvent): ReceiptAction[] {
    if (!this.pendings.length) {
      // Nothing to correlate yet; hold the event for the next pending
      // request (bounded), since the reply can precede registration.
      if (this.isAssistantCompletion(event) || event.name === 'message.user') {
        this.buffered.push(event)
        if (this.buffered.length > preAckBufferCap) this.buffered.shift()
      }
      return []
    }
    return this.route(event)
  }

  private isAssistantCompletion(event: ChatEvent): boolean {
    return (
      event.name === 'delta.message_done' ||
      (event.name === 'message.assistant' && event.displayTextReady !== false)
    )
  }

  private route(event: ChatEvent): ReceiptAction[] {
    // Replay dedupe: message rows and live events are numbered separately.
    const isRow = event.name === 'message.user' || event.name === 'message.assistant'
    const seen = isRow ? this.seenRowSeq : this.seenLiveSeq
    if (event.seq !== undefined) {
      if (event.seq <= seen.value) return []
      seen.value = event.seq
    }

    if (event.name === 'delta.text_append' && event.messageId && event.text) {
      const accumulated = (this.deltaText.get(event.messageId) ?? '') + event.text
      // Bound memory: a receipt line is short; keep only a tail window.
      this.deltaText.set(event.messageId, accumulated.slice(-16_384))
      return []
    }
    if (!this.isAssistantCompletion(event)) return []

    const messageId = event.messageId
    if (messageId) {
      if (this.completedAssistantIds.has(messageId)) return []
      this.completedAssistantIds.add(messageId)
    }
    const text =
      event.finalText ?? (messageId ? this.deltaText.get(messageId) : undefined) ?? ''
    if (messageId) this.deltaText.delete(messageId)
    const receipt = extractReceipt(text)
    if (!receipt) return []

    const pending = this.match(event)
    if (!pending) return []
    this.removePending(pending.id)
    return [{ pendingId: pending.id, text: receipt }]
  }

  private match(event: ChatEvent): PendingRequest | undefined {
    if (event.parentId) {
      const byParent = this.pendings.find(
        (entry) => entry.postedMessageId === event.parentId,
      )
      if (byParent) return byParent
      // A parent that matches no pending request means this reply belongs
      // to some other conversation turn; do not attribute it positionally.
      if (this.pendings.some((entry) => entry.postedMessageId)) return undefined
    }
    // Positional fallback: oldest unresolved pending request.
    return this.pendings[0]
  }
}
