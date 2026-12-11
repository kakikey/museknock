import { quotaUsage, tokyoMonthKey, type LineQuotaUsage } from './line-quota.ts'

export type LinePushState = 'sending' | 'sent' | 'failed' | 'unknown'

// Send log and monthly counter for LINE pushes, in the existing Durable
// Object's SQLite storage. A row is inserted as 'sending' before the API
// call, so concurrent sends see each other's reservations. 'sent',
// 'unknown' and still-'sending' rows count toward the budget; only a
// definite rejection ('failed') frees the reservation.
export class LineQuotaStore {
  private readonly sql: SqlStorage

  constructor(storage: DurableObjectStorage) {
    this.sql = storage.sql
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS line_push_log (
        id TEXT NOT NULL PRIMARY KEY,
        month TEXT NOT NULL,
        kind TEXT NOT NULL,
        recipients INTEGER NOT NULL,
        state TEXT NOT NULL,
        retryKey TEXT NOT NULL,
        error TEXT,
        createdAt INTEGER NOT NULL,
        finishedAt INTEGER
      );
      CREATE INDEX IF NOT EXISTS line_push_month ON line_push_log(month, state);
    `)
  }

  usage(now = Date.now()): LineQuotaUsage {
    this.settleStale(now)
    const month = tokyoMonthKey(now)
    const { used } = this.sql
      .exec<{ used: number }>(
        `SELECT COALESCE(SUM(recipients), 0) AS used FROM line_push_log
         WHERE month = ? AND state IN ('sending', 'sent', 'unknown')`,
        month,
      )
      .one()
    return quotaUsage(month, used)
  }

  beginSend(entry: {
    id: string
    month: string
    kind: string
    recipients: number
    retryKey: string
    createdAt: number
  }) {
    this.sql.exec(
      `INSERT INTO line_push_log(id, month, kind, recipients, state, retryKey, createdAt)
       VALUES (?, ?, ?, ?, 'sending', ?, ?)`,
      entry.id,
      entry.month,
      entry.kind,
      entry.recipients,
      entry.retryKey,
      entry.createdAt,
    )
  }

  finishSend(id: string, state: Exclude<LinePushState, 'sending'>, error?: string) {
    this.sql.exec(
      'UPDATE line_push_log SET state = ?, error = ?, finishedAt = ? WHERE id = ?',
      state,
      error ?? null,
      Date.now(),
      id,
    )
  }

  // A send interrupted mid-flight stays 'sending'; after ten minutes its
  // outcome is unknowable, so record it as 'unknown' (still counted).
  private settleStale(now: number) {
    this.sql.exec(
      `UPDATE line_push_log SET state = 'unknown', finishedAt = ?
       WHERE state = 'sending' AND createdAt <= ?`,
      now,
      now - 10 * 60_000,
    )
  }
}
