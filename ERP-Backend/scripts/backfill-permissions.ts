/**
 * One-time backfill: seed organization_user_permissions for existing org members.
 * Run: npx tsx scripts/backfill-permissions.ts
 */
import { getSupabaseAdmin } from '../src/lib/supabase.js'
import type { ErpModuleRole } from '../src/middleware/organization.js'
import { seedDefaultPermissions } from '../src/permissions/storage.js'

async function main() {
  const supabase = getSupabaseAdmin()

  const { data: members, error } = await supabase
    .from('organization_users')
    .select('organization_id, user_id, membership_role')
    .eq('membership_role', 'member')

  if (error) throw error

  let seeded = 0
  let skipped = 0

  for (const m of members ?? []) {
    const { count } = await supabase
      .from('organization_user_permissions')
      .select('permission', { count: 'exact', head: true })
      .eq('organization_id', m.organization_id)
      .eq('user_id', m.user_id)

    if ((count ?? 0) > 0) {
      skipped++
      continue
    }

    const { data: roleRow } = await supabase
      .from('organization_user_roles')
      .select('role')
      .eq('organization_id', m.organization_id)
      .eq('user_id', m.user_id)
      .limit(1)
      .maybeSingle()

    const role = (roleRow?.role as ErpModuleRole) ?? 'sales'
    await seedDefaultPermissions(m.organization_id as string, m.user_id as string, role, supabase)
    seeded++
  }

  console.log(`Backfill complete: seeded=${seeded}, skipped=${skipped}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
