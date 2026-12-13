// LINE Messaging API client.
//
// Sending is Push to the configured group, plus Reply for receipt
// confirmations within the reply-token window. Flex messages will be
// added to the LineMessage union when card UI is needed.

export type LineTextMessage = { type: 'text'; text: string }
export type LineMessage = LineTextMessage

export type LineSendResult =
  | { ok: true; status: number; duplicate: boolean }
  | { ok: false; status: number | null; error: string }

export type LineContentResult =
  | { ok: true; bytes: Uint8Array; mimeType: string }
  | { ok: false; status: number | null; error: string; tooLarge?: boolean }

export type LineConfig = {
  accessToken?: string
  groupId?: string
  recipientCount: number
  // LINE userIds whose group messages may receive a receipt confirmation.
  allowedSenders: string[]
}

type FetchImpl = typeof fetch

export const maxLineImageBytes = 2 * 1024 * 1024

const pushUrl = 'https://api.line.me/v2/bot/message/push'
const replyUrl = 'https://api.line.me/v2/bot/message/reply'
const contentUrl = (messageId: string) =>
  'https://api-data.line.me/v2/bot/message/' + encodeURIComponent(messageId) + '/content'

export function lineConfig(env: {
  LINE_CHANNEL_ACCESS_TOKEN?: string
  LINE_GROUP_ID?: string
  LINE_GROUP_RECIPIENTS?: string
  LINE_ALLOWED_SENDERS?: string
}): LineConfig {
  const parsed = Number(env.LINE_GROUP_RECIPIENTS)
  return {
    accessToken: env.LINE_CHANNEL_ACCESS_TOKEN || undefined,
    groupId: env.LINE_GROUP_ID || undefined,
    // A group push counts once per member; the couple's group has two.
    recipientCount: Number.isInteger(parsed) && parsed > 0 ? parsed : 2,
    allowedSenders: [
      ...new Set(
        (env.LINE_ALLOWED_SENDERS ?? '')
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    ],
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : 'network error'
}

async function post(
  accessToken: string,
  url: string,
  payload: object,
  fetchImpl: FetchImpl,
  retryKey?: string,
): Promise<LineSendResult> {
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        'Content-Type': 'application/json',
        ...(retryKey ? { 'X-Line-Retry-Key': retryKey } : {}),
      },
      body: JSON.stringify(payload),
    })
  } catch (error) {
    return { ok: false, status: null, error: errorText(error) }
  }
  if (response.ok) {
    await response.body?.cancel().catch(() => {})
    return { ok: true, status: response.status, duplicate: false }
  }
  // With a retry key, 409 means LINE already accepted this exact send.
  if (response.status === 409 && retryKey) {
    await response.body?.cancel().catch(() => {})
    return { ok: true, status: response.status, duplicate: true }
  }
  const detail = await response.text().catch(() => '')
  return {
    ok: false,
    status: response.status,
    error: detail.slice(0, 512) || 'HTTP ' + response.status,
  }
}

export function pushLineMessages(
  accessToken: string,
  to: string,
  messages: LineMessage[],
  retryKey: string,
  fetchImpl: FetchImpl = fetch,
): Promise<LineSendResult> {
  return post(accessToken, pushUrl, { to, messages }, fetchImpl, retryKey)
}

export function replyLineMessages(
  accessToken: string,
  replyToken: string,
  messages: LineMessage[],
  fetchImpl: FetchImpl = fetch,
): Promise<LineSendResult> {
  return post(accessToken, replyUrl, { replyToken, messages }, fetchImpl)
}

export async function fetchLineMessageContent(
  accessToken: string,
  messageId: string,
  fetchImpl: FetchImpl = fetch,
): Promise<LineContentResult> {
  let response: Response
  try {
    response = await fetchImpl(contentUrl(messageId), {
      headers: { Authorization: 'Bearer ' + accessToken },
    })
  } catch (error) {
    return { ok: false, status: null, error: errorText(error) }
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    return {
      ok: false,
      status: response.status,
      error: detail.slice(0, 512) || 'HTTP ' + response.status,
    }
  }
  const mimeType =
    response.headers.get('content-type')?.split(';')[0].trim() || 'application/octet-stream'
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxLineImageBytes) {
    await response.body?.cancel().catch(() => {})
    return { ok: false, status: response.status, error: 'image exceeds 2MiB', tooLarge: true }
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.length > maxLineImageBytes)
    return { ok: false, status: response.status, error: 'image exceeds 2MiB', tooLarge: true }
  return { ok: true, bytes, mimeType }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let start = 0; start < bytes.length; start += chunk)
    binary += String.fromCharCode(...bytes.subarray(start, start + chunk))
  return btoa(binary)
}
