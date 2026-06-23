import type { SupabaseClient } from '@supabase/supabase-js'
import { getSupabaseAdmin } from '../lib/supabase.js'
import type { ErpModuleRole } from '../middleware/organization.js'
import { ALL_PERMISSION_KEYS, isMemberGrantable, isValidPermissionKey } from './catalog.js'
import { getDefaultPermissions } from './defaults.js'

export async function loadUserPermissions(
  organizationId: string,
  userId: string,
): Promise<string[]> {
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('organization_user_permissions')
    .select('permission')
    .eq('organization_id', organizationId)
    .eq('user_id', userId)

  if (error) throw new Error(error.message)
  return (data ?? []).map((r) => r.permission as string)
}

export async function replaceUserPermissions(
  organizationId: string,
  userId: string,
  permissions: string[],
): Promise<void> {
  const supabase = getSupabaseAdmin()
  const unique = [...new Set(permissions)].filter(
    (k) => isValidPermissionKey(k) && isMemberGrantable(k),
  )

  const { error: delErr } = await supabase
    .from('organization_user_permissions')
    .delete()
    .eq('organization_id', organizationId)
    .eq('user_id', userId)

  if (delErr) throw new Error(delErr.message)
  if (unique.length === 0) return

  const rows = unique.map((permission) => ({
    organization_id: organizationId,
    user_id: userId,
    permission,
  }))

  const { error: insErr } = await supabase.from('organization_user_permissions').insert(rows)
  if (insErr) throw new Error(insErr.message)
}

export async function seedDefaultPermissions(
  organizationId: string,
  userId: string,
  moduleRole: ErpModuleRole,
  client?: SupabaseClient,
): Promise<string[]> {
  const defaults = getDefaultPermissions(moduleRole, ALL_PERMISSION_KEYS)
  const supabase = client ?? getSupabaseAdmin()

  const { error: delErr } = await supabase
    .from('organization_user_permissions')
    .delete()
    .eq('organization_id', organizationId)
    .eq('user_id', userId)

  if (delErr) throw new Error(delErr.message)

  if (defaults.length === 0) return defaults

  const rows = defaults.map((permission) => ({
    organization_id: organizationId,
    user_id: userId,
    permission,
  }))

  const { error: insErr } = await supabase.from('organization_user_permissions').insert(rows)
  if (insErr) throw new Error(insErr.message)

  return defaults
}

export async function getPrimaryModuleRole(
  organizationId: string,
  userId: string,
): Promise<ErpModuleRole> {
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('organization_user_roles')
    .select('role')
    .eq('organization_id', organizationId)
    .eq('user_id', userId)
    .limit(1)
    .maybeSingle()

  if (error) throw new Error(error.message)
  return (data?.role as ErpModuleRole) ?? 'sales'
}
