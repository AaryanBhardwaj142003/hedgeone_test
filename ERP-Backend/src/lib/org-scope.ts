import type { SupabaseClient } from '@supabase/supabase-js'

export const ORG_HEADER = 'x-organization-id'

export function orgIdFromHeader(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header
  if (!raw?.trim()) return null
  return raw.trim()
}

/** Attach organization_id to insert payloads. */
export function withOrgId<T extends Record<string, unknown>>(
  organizationId: string,
  row: T,
): T & { organization_id: string } {
  return { ...row, organization_id: organizationId }
}

export type OrgScopedQuery = ReturnType<SupabaseClient['from']>

/** Resolved organization id for data queries (throws if missing). */
export function requireOrgId(req: { organization?: { id: string } }): string {
  const id = req.organization?.id
  if (!id) throw new Error('Organization context required')
  return id
}
