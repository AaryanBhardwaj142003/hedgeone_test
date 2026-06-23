import type { AppRole } from '../middleware/auth.js'

export type AuditEntry = {
  userId: string
  role: AppRole
  tool: string
  params: Record<string, unknown>
  timestamp: string
  ok: boolean
  error?: string
}

const auditLog: AuditEntry[] = []
const MAX_AUDIT = 5000

export function logToolCall(entry: Omit<AuditEntry, 'timestamp'>): void {
  auditLog.push({ ...entry, timestamp: new Date().toISOString() })
  if (auditLog.length > MAX_AUDIT) auditLog.splice(0, auditLog.length - MAX_AUDIT)
  if (process.env.NODE_ENV === 'development') {
    console.info('[assistant]', entry.tool, entry.ok ? 'ok' : entry.error)
  }
}

export function getRecentAudit(limit = 100): AuditEntry[] {
  return auditLog.slice(-limit)
}
