import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import {
  decideReceiptSend,
  extractReceipt,
  isAllowlisted,
  parseChatEvent,
  pendingLifetimeMs,
  ReceiptCorrelator,
  type ChatEvent,
} from '../src/line-receipt.ts'
import { extractAckMessageId, NdjsonSplitter } from '../src/link/receipt-session.ts'

test('extractReceipt finds the marked line and strips the marker', () => {
  assert.equal(extractReceipt('LINE返信：リマインドを設定します'), 'リマインドを設定します')
  assert.equal(
    extractReceipt('承知しました。\nLINE返信：確認して、後でお知らせします\n詳細は後ほど。'),
    '確認して、後でお知らせします',
  )
  assert.equal(extractReceipt('  LINE返信：  空白を除去  '), '空白を除去')
  // Only the marked line is taken, never the surrounding text.
  assert.equal(
    extractReceipt('LINE返信：受付しました\n秘密のメモ'),
    '受付しました',
  )
})

test('extractReceipt returns null without a usable marker line', () => {
  assert.equal(extractReceipt('リマインドを設定します'), null)
  assert.equal(extractReceipt('LINE返信：'), null)
  assert.equal(extractReceipt('LINE返信：   '), null)
  assert.equal(extractReceipt('文中のLINE返信：は対象外'), null)
  assert.equal(extractReceipt(''), null)
})

test('isAllowlisted gates on exact sender IDs', () => {
  assert.equal(isAllowlisted('U1', ['U1', 'U2']), true)
  assert.equal(isAllowlisted('U3', ['U1', 'U2']), false)
  assert.equal(isAllowlisted(undefined, ['U1']), false)
  assert.equal(isAllowlisted('U1', []), false)
})

test('decideReceiptSend switches at the 50 second boundary', () => {
  const webhookAt = 1_000_000
  assert.equal(
    decideReceiptSend({ now: webhookAt + 49_999, webhookAt, replyToken: 't' }),
    'reply',
  )
  assert.equal(
    decideReceiptSend({ now: webhookAt + 50_000, webhookAt, replyToken: 't' }),
    'reply',
  )
  assert.equal(
    decideReceiptSend({ now: webhookAt + 50_001, webhookAt, replyToken: 't' }),
    'push',
  )
  assert.equal(decideReceiptSend({ now: webhookAt, webhookAt, replyToken: null }), 'push')
  assert.equal(
    decideReceiptSend({ now: webhookAt, webhookAt, replyToken: undefined }),
    'push',
  )
})

test('parseChatEvent reads subscription event shapes', () => {
  const done = parseChatEvent(
    JSON.stringify({
      type: 'event',
      event: 'delta.message_done',
      seq: 7,
      payload: {
        message_id: 'a1',
        reply_to_message_id: 'u1',
        display_text: 'LINE返信：受付しました',
      },
    }),
  )
  assert.deepEqual(done, {
    name: 'delta.message_done',
    seq: 7,
    messageId: 'a1',
    parentId: 'u1',
    role: undefined,
    text: undefined,
    finalText: 'LINE返信：受付しました',
    displayTextReady: undefined,
  })
  assert.equal(parseChatEvent('not json'), null)
  assert.equal(parseChatEvent(JSON.stringify({ type: 'other' })), null)
  assert.equal(parseChatEvent(JSON.stringify({ type: 'event' })), null)
})

function pending(id: string, postedMessageId: string | null = null, postedAt = 0) {
  return { id, postedMessageId, postedAt, expiresAt: postedAt + pendingLifetimeMs }
}

function assistantDone(
  messageId: string,
  text: string,
  extra: Partial<ChatEvent> = {},
): ChatEvent {
  return { name: 'delta.message_done', messageId, finalText: text, ...extra }
}

test('correlator matches by parent chain', () => {
  const correlator = new ReceiptCorrelator()
  correlator.addPending(pending('p1', 'u1'))
  correlator.addPending(pending('p2', 'u2'))
  const actions = correlator.handleEvent(
    assistantDone('a2', 'LINE返信：2件目を受付しました', { parentId: 'u2' }),
  )
  assert.deepEqual(actions, [{ pendingId: 'p2', text: '2件目を受付しました' }])
  assert.equal(correlator.unresolvedCount, 1)
})

test('correlator falls back to positional FIFO without a parent', () => {
  const correlator = new ReceiptCorrelator()
  correlator.addPending(pending('p1'))
  correlator.addPending(pending('p2'))
  assert.deepEqual(
    correlator.handleEvent(assistantDone('a1', 'LINE返信：1件目')),
    [{ pendingId: 'p1', text: '1件目' }],
  )
  assert.deepEqual(
    correlator.handleEvent(assistantDone('a2', 'LINE返信：2件目')),
    [{ pendingId: 'p2', text: '2件目' }],
  )
})

test('correlator ignores a marked reply parented to another turn', () => {
  const correlator = new ReceiptCorrelator()
  correlator.addPending(pending('p1', 'u1'))
  assert.deepEqual(
    correlator.handleEvent(assistantDone('a9', 'LINE返信：別件', { parentId: 'u9' })),
    [],
  )
  assert.equal(correlator.unresolvedCount, 1)
})

test('unmarked assistant messages never resolve a pending request', () => {
  const correlator = new ReceiptCorrelator()
  correlator.addPending(pending('p1', 'u1'))
  assert.deepEqual(
    correlator.handleEvent(assistantDone('a1', '運用連絡です', { parentId: 'u1' })),
    [],
  )
  assert.equal(correlator.unresolvedCount, 1)
  // A later marked follow-up still counts.
  assert.deepEqual(
    correlator.handleEvent(assistantDone('a2', 'LINE返信：受付しました', { parentId: 'u1' })),
    [{ pendingId: 'p1', text: '受付しました' }],
  )
})

test('correlator dedupes replays by seq and by assistant message ID', () => {
  const correlator = new ReceiptCorrelator()
  correlator.addPending(pending('p1', 'u1'))
  correlator.addPending(pending('p2', 'u2'))
  const first = assistantDone('a1', 'LINE返信：受付しました', { parentId: 'u1', seq: 10 })
  assert.equal(correlator.handleEvent(first).length, 1)
  // Same live seq replayed: dropped.
  assert.deepEqual(correlator.handleEvent({ ...first }), [])
  // Same assistant message completing again as a row: dropped by ID.
  assert.deepEqual(
    correlator.handleEvent({
      name: 'message.assistant',
      messageId: 'a1',
      parentId: 'u1',
      finalText: 'LINE返信：受付しました',
      seq: 3,
    }),
    [],
  )
  assert.equal(correlator.unresolvedCount, 1)
})

test('correlator assembles delta text and waits for display_text_ready', () => {
  const correlator = new ReceiptCorrelator()
  correlator.addPending(pending('p1', 'u1'))
  correlator.handleEvent({
    name: 'delta.text_append',
    messageId: 'a1',
    text: 'LINE返信：受付',
    seq: 1,
  })
  correlator.handleEvent({
    name: 'delta.text_append',
    messageId: 'a1',
    text: 'しました',
    seq: 2,
  })
  assert.deepEqual(
    correlator.handleEvent({
      name: 'message.assistant',
      messageId: 'a1',
      parentId: 'u1',
      displayTextReady: false,
      seq: 1,
    }),
    [],
  )
  assert.deepEqual(
    correlator.handleEvent({ name: 'delta.message_done', messageId: 'a1', parentId: 'u1', seq: 3 }),
    [{ pendingId: 'p1', text: '受付しました' }],
  )
})

test('correlator buffers completions that precede registration', () => {
  const correlator = new ReceiptCorrelator()
  assert.deepEqual(
    correlator.handleEvent(assistantDone('a1', 'LINE返信：受付しました', { parentId: 'u1' })),
    [],
  )
  const actions = correlator.addPending(pending('p1', 'u1'))
  assert.deepEqual(actions, [{ pendingId: 'p1', text: '受付しました' }])
})

test('correlator expires pending requests after five minutes', () => {
  const correlator = new ReceiptCorrelator()
  correlator.addPending(pending('p1', 'u1', 0))
  correlator.addPending(pending('p2', 'u2', 60_000))
  assert.deepEqual(correlator.expire(pendingLifetimeMs - 1), [])
  assert.deepEqual(correlator.expire(pendingLifetimeMs), ['p1'])
  assert.equal(correlator.nextExpiryAt(), 60_000 + pendingLifetimeMs)
  assert.deepEqual(correlator.pendingIds(), ['p2'])
})

test('extractAckMessageId accepts wrapped and unwrapped acks', () => {
  assert.equal(extractAckMessageId({ result: { message_id: 'm1' } }), 'm1')
  assert.equal(extractAckMessageId({ message_id: 'm2' }), 'm2')
  assert.equal(extractAckMessageId({ result: { id: 'm3' } }), 'm3')
  assert.equal(extractAckMessageId({ id: 'm4' }), 'm4')
  assert.equal(extractAckMessageId({ result: {} }), undefined)
  assert.equal(extractAckMessageId('m5'), undefined)
  assert.equal(extractAckMessageId(null), undefined)
})

test('NdjsonSplitter splits chunked lines and drops keepalives', () => {
  const splitter = new NdjsonSplitter()
  const encoder = new TextEncoder()
  assert.deepEqual(splitter.push(encoder.encode('{"a":1}\n\n{"b"')), ['{"a":1}'])
  assert.deepEqual(splitter.push(encoder.encode(':2}\n')), ['{"b":2}'])
  assert.throws(
    () => splitter.push(encoder.encode('x'.repeat(300 * 1024))),
    /too large/,
  )
})

// Store-level behavior runs in Miniflare, like tests/store.test.mjs.
let runtime: Miniflare
before(async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { DeliveryQueue } from './src/store.ts';
        import { LineReceiptStore } from './src/line-receipt-store.ts';
        import { DurableObject } from "cloudflare:workers";
        export class TestInbox extends DurableObject {
          async fetch(request) {
            const [, method, args] = await request.json()
            this.queue ??= new DeliveryQueue(this.ctx.storage, 'device-a')
            this.receipts ??= new LineReceiptStore(this.ctx.storage)
            const target = method.startsWith('receipt') ? this.receipts : this.queue
            const name = method.startsWith('receipt')
              ? method.slice('receipt'.length).replace(/^./, (c) => c.toLowerCase())
              : method
            return Response.json(target[name](...args) ?? null)
          }
        }
        export default {
          async fetch(request, env) {
            const [name] = await request.clone().json()
            return env.INBOX.getByName(name).fetch(request)
          }
        }
      `,
      resolveDir: process.cwd(),
    },
    bundle: true,
    format: 'esm',
    external: ['cloudflare:*'],
    write: false,
  })
  runtime = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      compatibilityDate: '2025-09-01',
      durableObjects: { INBOX: { className: 'TestInbox', useSQLite: true } },
      script: bundle.outputFiles[0].text,
    }),
  )
})
after(async () => runtime?.dispose())

function inbox(name: string) {
  return async (method: string, ...args: unknown[]) => {
    const response = await runtime.dispatchFetch('http://localhost', {
      method: 'POST',
      body: JSON.stringify([name, method, args]),
    })
    const body = await response.text()
    assert.equal(response.status, 200, body)
    return JSON.parse(body)
  }
}

test('pending store claims each send exactly once', async () => {
  const call = inbox('receipt-claim')
  const now = Date.now()
  await call('receiptCreate', {
    id: 'p1',
    lineMessageId: 'm1',
    replyToken: 'token',
    webhookAt: now,
    senderId: 'U1',
    groupId: 'C1',
    createdAt: now,
    expiresAt: now + pendingLifetimeMs,
  })
  const claimed = await call('receiptClaimForSend', 'p1', '受付しました')
  assert.equal(claimed.state, 'sending')
  assert.equal(claimed.receiptText, '受付しました')
  // A second claim, even with different text, loses.
  assert.equal(await call('receiptClaimForSend', 'p1', '重複'), null)
  await call('receiptFinish', 'p1', 'sent_reply')
  const row = await call('receiptGet', 'p1')
  assert.equal(row.state, 'sent_reply')
  assert.equal(row.replyToken, null)
})

test('pending store expires stale and orphaned requests only while pending', async () => {
  const call = inbox('receipt-expire')
  const now = Date.now()
  for (const id of ['old', 'fresh', 'claimed']) {
    await call('receiptCreate', {
      id,
      webhookAt: now,
      senderId: 'U1',
      groupId: 'C1',
      createdAt: now,
      expiresAt: id === 'old' ? now - 1 : now + pendingLifetimeMs,
    })
  }
  await call('receiptClaimForSend', 'claimed', '受付しました')
  assert.deepEqual(await call('receiptExpireStale', now), ['old'])
  // Orphan expiry does not touch a claimed send.
  await call('receiptExpirePending', ['fresh', 'claimed'], now)
  assert.equal((await call('receiptGet', 'fresh')).state, 'expired')
  assert.equal((await call('receiptGet', 'claimed')).state, 'sending')
  // An expired request can no longer be claimed.
  assert.equal(await call('receiptClaimForSend', 'fresh', '遅い受付'), null)
})

test('LINE events claim ahead of other sources and bypass the rate limit', async () => {
  const call = inbox('line-priority')
  await call('registerSideChat', 'ops', 'main-room', 'vm-a')
  const event = (key: string, source: string) => ({ source, key, type: 'message', text: key })
  // Fill the 3/min delivery budget with other sources.
  for (const key of ['a', 'b', 'c']) await call('enqueue', event(key, 'monitor'))
  for (const key of ['a', 'b', 'c']) {
    const claim = await call('claim', ['vm-a'])
    assert.equal(claim.text, key)
    await call('finish', claim.id, claim.attempt, 'sent')
  }
  await call('enqueue', event('d', 'monitor'))
  await call('enqueue', event('line-1', 'line'))
  // Rate limit is exhausted for monitor, but LINE still claims first.
  const claim = await call('claim', ['vm-a'])
  assert.equal(claim.source, 'line')
  await call('finish', claim.id, claim.attempt, 'sent')
  // The monitor event stays queued until the minute window passes.
  assert.equal(await call('claim', ['vm-a']), null)
  const wake = await call('nextWakeAt')
  assert.ok(wake > Date.now())
})
