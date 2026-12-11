// Push quota rules for the LINE free plan: 200 messages a month, counted
// per recipient, with an alert at 160. The month boundary is the Japan
// calendar month. This module is pure logic; persistence lives in
// line-quota-store.ts.

export const linePushBudget = 200
export const linePushAlertThreshold = 160

export type LineQuotaUsage = {
  month: string
  used: number
  budget: number
  alertThreshold: number
  remaining: number
}

export type LinePushEvaluation = {
  allowed: boolean
  used: number
  after: number
  remaining: number
  alertCrossed: boolean
}

export function tokyoMonthKey(now: number): string {
  // Japan stays on UTC+9 year-round, so a fixed offset is exact.
  const jst = new Date(now + 9 * 60 * 60 * 1000)
  return jst.getUTCFullYear() + '-' + String(jst.getUTCMonth() + 1).padStart(2, '0')
}

export function quotaUsage(month: string, used: number): LineQuotaUsage {
  return {
    month,
    used,
    budget: linePushBudget,
    alertThreshold: linePushAlertThreshold,
    remaining: Math.max(0, linePushBudget - used),
  }
}

export function evaluatePush(used: number, recipientCount: number): LinePushEvaluation {
  const allowed = used + recipientCount <= linePushBudget
  const after = allowed ? used + recipientCount : used
  return {
    allowed,
    used,
    after,
    remaining: Math.max(0, linePushBudget - after),
    alertCrossed:
      allowed && used < linePushAlertThreshold && after >= linePushAlertThreshold,
  }
}
