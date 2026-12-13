import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  bytesToBase64,
  fetchLineMessageContent,
  lineConfig,
  maxLineImageBytes,
  pushLineMessages,
} from '../src/line-api.ts'
import { evaluatePush, quotaUsage, tokyoMonthKey } from '../src/line-quota.ts'

test('tokyoMonthKey follows the Japan calendar month', () => {
  assert.equal(tokyoMonthKey(Date.UTC(2026, 11, 11, 0, 0, 0)), '2026-12')
  // 2026-12-31 23:59:59 JST is still December; one second later is January.
  assert.equal(tokyoMonthKey(Date.UTC(2026, 11, 31, 14, 59, 59)), '2026-12')
  assert.equal(tokyoMonthKey(Date.UTC(2026, 11, 31, 15, 0, 0)), '2027-01')
  assert.equal(tokyoMonthKey(Date.UTC(2026, 0, 31, 15, 0, 0)), '2026-02')
})

test('evaluatePush counts per recipient and refuses sends over budget', () => {
  assert.deepEqual(evaluatePush(0, 2), {
    allowed: true,
    used: 0,
    after: 2,
    remaining: 198,
    alertCrossed: false,
  })
  assert.equal(evaluatePush(198, 2).allowed, true)
  assert.equal(evaluatePush(198, 2).remaining, 0)
  assert.equal(evaluatePush(199, 2).allowed, false)
  assert.equal(evaluatePush(200, 2).allowed, false)
  assert.equal(evaluatePush(199, 2).after, 199)
})

test('evaluatePush flags crossing the 160 alert threshold once', () => {
  assert.equal(evaluatePush(157, 2).alertCrossed, false)
  assert.equal(evaluatePush(158, 2).alertCrossed, true)
  assert.equal(evaluatePush(159, 2).alertCrossed, true)
  assert.equal(evaluatePush(160, 2).alertCrossed, false)
  assert.equal(evaluatePush(199, 2).alertCrossed, false)
})

test('quotaUsage reports budget, threshold and remaining', () => {
  assert.deepEqual(quotaUsage('2026-12', 42), {
    month: '2026-12',
    used: 42,
    budget: 200,
    alertThreshold: 160,
    remaining: 158,
  })
  assert.equal(quotaUsage('2026-12', 250).remaining, 0)
})

test('lineConfig defaults to two recipients and parses overrides', () => {
  assert.deepEqual(lineConfig({}), {
    accessToken: undefined,
    groupId: undefined,
    recipientCount: 2,
    allowedSenders: [],
  })
  assert.deepEqual(
    lineConfig({ LINE_ALLOWED_SENDERS: 'U1, U2,,U1' }).allowedSenders,
    ['U1', 'U2'],
  )
  assert.equal(lineConfig({ LINE_GROUP_RECIPIENTS: '3' }).recipientCount, 3)
  assert.equal(lineConfig({ LINE_GROUP_RECIPIENTS: 'x' }).recipientCount, 2)
  assert.equal(lineConfig({ LINE_GROUP_RECIPIENTS: '0' }).recipientCount, 2)
  assert.equal(
    lineConfig({ LINE_CHANNEL_ACCESS_TOKEN: 'token', LINE_GROUP_ID: 'C1' }).groupId,
    'C1',
  )
})

function captureFetch(response: Response) {
  const calls: { url: string; init?: RequestInit }[] = []
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    return response
  }) as typeof fetch
  return { calls, fetchImpl }
}

test('pushLineMessages builds the Push API request with a retry key', async () => {
  const { calls, fetchImpl } = captureFetch(new Response('{}', { status: 200 }))
  const result = await pushLineMessages(
    'access-token',
    'Cgroup',
    [{ type: 'text', text: 'hello' }],
    'retry-key-1',
    fetchImpl,
  )
  assert.deepEqual(result, { ok: true, status: 200, duplicate: false })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.line.me/v2/bot/message/push')
  assert.equal(calls[0].init?.method, 'POST')
  const headers = calls[0].init?.headers as Record<string, string>
  assert.equal(headers.Authorization, 'Bearer access-token')
  assert.equal(headers['Content-Type'], 'application/json')
  assert.equal(headers['X-Line-Retry-Key'], 'retry-key-1')
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
    to: 'Cgroup',
    messages: [{ type: 'text', text: 'hello' }],
  })
})

test('pushLineMessages treats 409 with a retry key as an accepted duplicate', async () => {
  const { fetchImpl } = captureFetch(new Response('{}', { status: 409 }))
  const result = await pushLineMessages('t', 'C1', [{ type: 'text', text: 'x' }], 'k', fetchImpl)
  assert.deepEqual(result, { ok: true, status: 409, duplicate: true })
})

test('pushLineMessages reports HTTP and network failures', async () => {
  const http = captureFetch(new Response('{"message":"bad"}', { status: 400 }))
  const rejected = await pushLineMessages('t', 'C1', [{ type: 'text', text: 'x' }], 'k', http.fetchImpl)
  assert.equal(rejected.ok, false)
  if (!rejected.ok) {
    assert.equal(rejected.status, 400)
    assert.match(rejected.error, /bad/)
  }
  const offline = (async () => {
    throw new Error('socket closed')
  }) as typeof fetch
  const failed = await pushLineMessages('t', 'C1', [{ type: 'text', text: 'x' }], 'k', offline)
  assert.deepEqual(failed, { ok: false, status: null, error: 'socket closed' })
})

test('fetchLineMessageContent returns bytes and MIME type', async () => {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x00])
  const { calls, fetchImpl } = captureFetch(
    new Response(bytes, { status: 200, headers: { 'Content-Type': 'image/jpeg' } }),
  )
  const result = await fetchLineMessageContent('access-token', 'msg 1', fetchImpl)
  assert.equal(
    calls[0].url,
    'https://api-data.line.me/v2/bot/message/msg%201/content',
  )
  const headers = calls[0].init?.headers as Record<string, string>
  assert.equal(headers.Authorization, 'Bearer access-token')
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.mimeType, 'image/jpeg')
    assert.deepEqual(result.bytes, bytes)
  }
})

test('fetchLineMessageContent rejects oversized and missing content', async () => {
  const declared = captureFetch(
    new Response('x', {
      status: 200,
      headers: { 'Content-Type': 'image/png', 'Content-Length': String(maxLineImageBytes + 1) },
    }),
  )
  const tooLarge = await fetchLineMessageContent('t', 'm1', declared.fetchImpl)
  assert.equal(tooLarge.ok, false)
  if (!tooLarge.ok) assert.equal(tooLarge.tooLarge, true)

  const missing = captureFetch(new Response('{}', { status: 404 }))
  const notFound = await fetchLineMessageContent('t', 'm2', missing.fetchImpl)
  assert.equal(notFound.ok, false)
  if (!notFound.ok) assert.equal(notFound.status, 404)
})

test('bytesToBase64 matches Buffer encoding', () => {
  assert.equal(bytesToBase64(new Uint8Array()), '')
  const small = new TextEncoder().encode('hello')
  assert.equal(bytesToBase64(small), Buffer.from(small).toString('base64'))
  const large = new Uint8Array(100_001)
  for (let i = 0; i < large.length; i++) large[i] = i % 251
  assert.equal(bytesToBase64(large), Buffer.from(large).toString('base64'))
})
