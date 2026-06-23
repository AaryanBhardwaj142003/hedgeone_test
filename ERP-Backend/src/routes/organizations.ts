import { Router } from 'express'
import { z } from 'zod'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgAdmin } from '../middleware/organization.js'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { createOrganizationForUser } from '../services/organization-create.js'

export const organizationsRouter = Router()

organizationsRouter.get('/', async (req: OrgAuthedRequest, res) => {
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data: memberships, error } = await supabase
    .from('organization_users')
    .select('membership_role, organizations(id, name, slug, status, subscription_plan)')
    .eq('user_id', req.appUser.id)

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }

  const organizations = (memberships ?? []).flatMap((m) => {
    const raw = m.organizations as
      | { id: string; name: string; slug: string; status: string; subscription_plan: string }
      | Array<{ id: string; name: string; slug: string; status: string; subscription_plan: string }>
      | null
    const org = Array.isArray(raw) ? raw[0] : raw
    if (!org) return []
    return [
      {
        ...org,
        membershipRole: m.membership_role,
      },
    ]
  })

  res.json({ organizations })
})

const addressSchema = z.object({
  line1: z.string().optional(),
  line2: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  postalCode: z.string().optional(),
  country: z.string().optional(),
})

const createOrgSchema = z.object({
  name: z.string().min(1).max(200),
  slug: z.string().min(1).max(64).optional(),
  gstin: z.string().max(15).optional().nullable(),
  industry: z.string().max(120).optional().nullable(),
  businessType: z.string().max(120).optional().nullable(),
  fiscalYearStartMonth: z.number().int().min(1).max(12).optional().nullable(),
  baseCurrency: z.string().max(8).optional(),
  timezone: z.string().max(64).optional(),
  address: addressSchema.optional(),
})

organizationsRouter.post('/', async (req: OrgAuthedRequest, res) => {
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const parsed = createOrgSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const { count, error: countErr } = await supabase
    .from('organization_users')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', req.appUser.id)

  if (countErr) {
    res.status(500).json({ error: countErr.message })
    return
  }

  if ((count ?? 0) > 0) {
    res.status(409).json({ error: 'You already belong to an organization. Contact support to create another.' })
    return
  }

  try {
    const result = await createOrganizationForUser(req.appUser.id, parsed.data)
    res.status(201).json(result)
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to create organization'
    res.status(500).json({ error: message })
  }
})

organizationsRouter.post('/:id/switch', async (req: OrgAuthedRequest, res) => {
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const orgId = req.params.id
  const supabase = getSupabaseAdmin()
  const { data: membership, error } = await supabase
    .from('organization_users')
    .select('organization_id')
    .eq('organization_id', orgId)
    .eq('user_id', req.appUser.id)
    .maybeSingle()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }

  if (!membership && !req.isPlatformAdmin) {
    res.status(403).json({ error: 'Not a member of this organization' })
    return
  }

  res.json({ organizationId: orgId })
})

const inviteSchema = z.object({
  email: z.string().email(),
  membership_role: z.enum(['owner', 'admin', 'member']).default('member'),
  module_roles: z
    .array(z.enum(['erp_admin', 'accountant', 'store', 'production', 'sales']))
    .default(['sales']),
})

organizationsRouter.post('/:id/invitations', requireOrgAdmin, async (req: OrgAuthedRequest, res) => {
  const parsed = inviteSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  res.status(501).json({ error: 'Invitations not implemented' })
})
