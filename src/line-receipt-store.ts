// Pending LINE receipt requests, in the existing Durable Object's SQLite
// storage. One row per forwarded allowlisted group message that may get
// a receipt confirmation. The state transition pending -> sending is the
// guard that keeps one request from ever sending twice, including across
// Durable Object restarts.

export type PendingState =
  | 'pending'
  | 'sending'
  | 'sent_reply'
  | 'sent_push'
  | 'failed'
  | 'expired'

export type PendingRow = {
  id: string
  lineMessageId: string | null
  replyToken: string | null
  webhookAt: number
  senderId: string
  groupId: string
  postedMessageId: string | null
  state: PendingState
  receiptText: string | null
  createdAt: number
  expiresAt: number
  finishedAt: number | null
  error: string | null
}

const historyLifetimeMs = 7 * 24 * 60 * 60_000

export class LineReceiptStore {
  private readonly sql: SqlStorage

  constructor(storage: DurableObjectStorage) {
    this.sql = storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS line_pending_requests (
        id TEXT NOT NULL PRIMARY KEY,
        lineMessageId TEXT,
        replyToken TEXT,
        webhookAt INTEGER NOT NULL,
        senderId TEXT NOT NULL,
        groupId TEXT NOT NULL,
        postedMessageId TEXT,
        state TEXT NOT NULL,
        receiptText TEXT,
        createdAt INTEGER NOT NULL,
        expiresAt INTEGER NOT NULL,
        finishedAt INTEGER,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS line_pending_state
        ON line_pending_requests(state, expiresAt);
    `)
  }

  create(entry: {
    id: string
    lineMessageId?: string
    replyToken?: string
    webhookAt: number
    senderId: string
    groupId: string
    createdAt: number
    expiresAt: number
  }) {
    this.sql.exec(
      'DELETE FROM line_pending_requests WHERE createdAt <= ? AND state NOT IN (?, ?)',
      entry.createdAt - historyLifetimeMs,
      'pending',
      'sending',
    )
    this.sql.exec(
      `INSERT INTO line_pending_requests
         (id, lineMessageId, replyToken, webhookAt, senderId, groupId, state, createdAt, expiresAt)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      entry.id,
      entry.lineMessageId ?? null,
      entry.replyToken ?? null,
      entry.webhookAt,
      entry.senderId,
      entry.groupId,
      entry.createdAt,
      entry.expiresAt,
    )
  }

  setPostedMessageId(id: string, postedMessageId: string) {
    this.sql.exec(
      'UPDATE line_pending_requests SET postedMessageId = ? WHERE id = ? AND postedMessageId IS NULL',
      postedMessageId,
      id,
    )
  }

  get(id: string): PendingRow | null {
    return (
      this.sql
        .exec<PendingRow>('SELECT * FROM line_pending_requests WHERE id = ?', id)
        .toArray()[0] ?? null
    )
  }

  // Atomically claims the single send for this request. Returns the row
  // when this caller won; null when another path already claimed it.
  claimForSend(id: string, receiptText: string): PendingRow | null {
    const now = Date.now()
    const claimed = this.sql
      .exec<{ id: string }>(
        `UPDATE line_pending_requests
         SET state = 'sending', receiptText = ?
         WHERE id = ? AND state = 'pending' AND expiresAt > ?
         RETURNING id`,
        receiptText,
        id,
        now,
      )
      .toArray()[0]
    return claimed ? this.get(id) : null
  }

  finish(
    id: string,
    state: Exclude<PendingState, 'pending' | 'sending'>,
    error?: string,
  ) {
    this.sql.exec(
      `UPDATE line_pending_requests
       SET state = ?, finishedAt = ?, error = ?, replyToken = NULL
       WHERE id = ?`,
      state,
      Date.now(),
      error?.slice(0, 512) ?? null,
      id,
    )
  }

  // Expires the given requests if they are still pending (for example
  // when the receipt session ends). Already-claimed sends are untouched.
  expirePending(ids: string[], now = Date.now()) {
    if (!ids.length) return
    this.sql.exec(
      `UPDATE line_pending_requests
       SET state = 'expired', finishedAt = ?, replyToken = NULL
       WHERE state = 'pending' AND id IN (SELECT value FROM json_each(?))`,
      now,
      JSON.stringify(ids),
    )
  }

  // Marks still-pending requests past their expiry; returns their IDs.
  expireStale(now = Date.now()): string[] {
    return this.sql
      .exec<{ id: string }>(
        `UPDATE line_pending_requests
         SET state = 'expired', finishedAt = ?, replyToken = NULL
         WHERE state = 'pending' AND expiresAt <= ?
         RETURNING id`,
        now,
        now,
      )
      .toArray()
      .map((row) => row.id)
  }
}
