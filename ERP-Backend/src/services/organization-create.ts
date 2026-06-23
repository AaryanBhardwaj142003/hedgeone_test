import { randomBytes } from 'node:crypto'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { withOrgId } from '../lib/org-scope.js'
import { seedItemMastersForOrganization } from '../lib/item-masters.js'
import { ensureOnboardingForOrganization, updateOnboardingWizard } from './onboarding.js'

export type CreateOrganizationInput = {
  name: string
  slug?: string
  gstin?: string | null
  industry?: string | null
  businessType?: string | null
  fiscalYearStartMonth?: number | null
  baseCurrency?: string
  timezone?: string
  address?: {
    line1?: string
    line2?: string
    city?: string
    state?: string
    postalCode?: string
    country?: string
  }
}

function baseSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return slug || 'org'
}

async function uniqueSlug(name: string, preferred?: string): Promise<string> {
  const supabase = getSupabaseAdmin()
  let candidate = (preferred ?? baseSlug(name)).slice(0, 64)

  for (let attempt = 0; attempt < 8; attempt++) {
    const { data } = await supabase.from('organizations').select('id').eq('slug', candidate).maybeSingle()
    if (!data) return candidate
    candidate = `${baseSlug(name)}-${randomBytes(3).toString('hex')}`.slice(0, 64)
  }

  return `${baseSlug(name)}-${Date.now().toString(36)}`.slice(0, 64)
}

export async function createOrganizationForUser(
  userId: string,
  input: CreateOrganizationInput,
): Promise<{ organization: { id: string; name: string; slug: string } }> {
  const supabase = getSupabaseAdmin()
  const slug = await uniqueSlug(input.name, input.slug)

  const { data: org, error: orgErr } = await supabase
    .from('organizations')
    .insert({
      name: input.name.trim(),
      slug,
      gstin: input.gstin?.trim() || null,
      industry: input.industry?.trim() || null,
      business_type: input.businessType?.trim() || null,
      fiscal_year_start_month: input.fiscalYearStartMonth ?? 4,
      base_currency: input.baseCurrency?.trim() || 'INR',
      timezone: input.timezone?.trim() || 'Asia/Kolkata',
      address: input.address ?? {},
    })
    .select('id, name, slug')
    .single()

  if (orgErr || !org) {
    throw new Error(orgErr?.message ?? 'Failed to create organization')
  }

  const { error: memErr } = await supabase.from('organization_users').insert({
    organization_id: org.id,
    user_id: userId,
    membership_role: 'owner',
  })
  if (memErr) throw new Error(memErr.message)

  const { error: roleErr } = await supabase.from('organization_user_roles').insert({
    organization_id: org.id,
    user_id: userId,
    role: 'erp_admin',
  })
  if (roleErr) throw new Error(roleErr.message)

  const addressLine = [
    input.address?.line1,
    input.address?.line2,
    input.address?.city,
    input.address?.state,
    input.address?.postalCode,
    input.address?.country,
  ]
    .filter(Boolean)
    .join(', ')

  const { error: profileErr } = await supabase.from('invoice_settings_profiles').insert(
    withOrgId(org.id, {
      setting_type: 'company',
      alias: 'Primary',
      is_default: true,
      data: {
        name: input.name.trim(),
        address: addressLine,
        gstin: input.gstin?.trim() ?? '',
        email: '',
        tel: '',
      },
      created_by: userId,
      updated_by: userId,
    }),
  )
  if (profileErr) throw new Error(profileErr.message)

  await seedItemMastersForOrganization(supabase, org.id)
  await ensureOnboardingForOrganization(org.id)
  await updateOnboardingWizard(org.id, { wizardCompleted: true, wizardStep: 3 })

  return { organization: org }
}
