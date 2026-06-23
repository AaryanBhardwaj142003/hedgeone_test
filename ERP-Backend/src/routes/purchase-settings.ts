import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const purchaseSettingsRouter = Router()

const profileTypeSchema = z.enum(['delivery', 'billing'])

const createSchema = z.object({
  alias: z.string().trim().min(1, 'Alias is required'),
  terms_text: z.string().trim().min(1, 'Terms text is required'),
  is_default: z.boolean().optional().default(false),
})

const updateSchema = z.object({
  alias: z.string().trim().min(1, 'Alias is required'),
  terms_text: z.string().trim().min(1, 'Terms text is required'),
})

const defaultSchema = z.object({
  is_default: z.literal(true),
})

const createAddressSchema = z.object({
  profile_type: profileTypeSchema,
  alias: z.string().trim().min(1, 'Alias is required'),
  address_text: z.string().trim().min(1, 'Address is required'),
  is_default: z.boolean().optional().default(false),
})

const updateAddressSchema = z.object({
  alias: z.string().trim().min(1, 'Alias is required'),
  address_text: z.string().trim().min(1, 'Address is required'),
})

purchaseSettingsRouter.get('/terms', requireRole('admin', 'sales', 'store'), async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('purchase_terms_profiles')
    .select('*').eq('organization_id', orgId)
    .order('is_default', { ascending: false })
    .order('created_at', { ascending: false })

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }

  res.json({ data: data ?? [] })
})

purchaseSettingsRouter.post('/terms', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const parsed = createSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  if (parsed.data.is_default) {
    const { error: clearErr } = await supabase
      .from('purchase_terms_profiles').update({ is_default: false, updated_by: req.appUser.id, updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('is_default', true)
    if (clearErr) {
      res.status(500).json({ error: clearErr.message })
      return
    }
  }

  const { data, error } = await supabase
    .from('purchase_terms_profiles')
    .insert(withOrgId(orgId, {
      alias: parsed.data.alias,
      terms_text: parsed.data.terms_text,
      is_default: parsed.data.is_default,
      created_by: req.appUser.id,
      updated_by: req.appUser.id,
    }))
    .select('*')
    .single()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.status(201).json({ data })
})

purchaseSettingsRouter.put('/terms/:id', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const parsed = updateSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('purchase_terms_profiles').update({
      alias: parsed.data.alias,
      terms_text: parsed.data.terms_text,
      updated_by: req.appUser.id,
      updated_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', req.params.id)
    .select('*')
    .maybeSingle()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Terms profile not found' })
    return
  }
  res.json({ data })
})

purchaseSettingsRouter.post('/terms/:id/default', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = defaultSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const nowIso = new Date().toISOString()
  const { error: clearErr } = await supabase
    .from('purchase_terms_profiles').update({ is_default: false, updated_by: req.appUser.id, updated_at: nowIso }).eq('organization_id', orgId).eq('is_default', true)
  if (clearErr) {
    res.status(500).json({ error: clearErr.message })
    return
  }

  const { data, error } = await supabase
    .from('purchase_terms_profiles').update({ is_default: true, updated_by: req.appUser.id, updated_at: nowIso }).eq('organization_id', orgId).eq('id', req.params.id)
    .select('*')
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Terms profile not found' })
    return
  }
  res.json({ data })
})

purchaseSettingsRouter.delete('/terms/:id', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { error } = await supabase.from('purchase_terms_profiles').delete().eq('organization_id', orgId).eq('id', req.params.id)
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.status(204).send()
})

purchaseSettingsRouter.get('/addresses', requireRole('admin', 'sales', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsedType = profileTypeSchema.safeParse(req.query.type)
  if (!parsedType.success) {
    res.status(400).json({ error: 'Query param "type" must be "delivery" or "billing"' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('purchase_address_profiles')
    .select('*').eq('organization_id', orgId)
    .eq('profile_type', parsedType.data)
    .order('is_default', { ascending: false })
    .order('created_at', { ascending: false })
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data: data ?? [] })
})

purchaseSettingsRouter.post('/addresses', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = createAddressSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  const supabase = getSupabaseAdmin()
  if (parsed.data.is_default) {
    const { error: clearErr } = await supabase
      .from('purchase_address_profiles').update({ is_default: false, updated_by: req.appUser.id, updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('profile_type', parsed.data.profile_type)
      .eq('is_default', true)
    if (clearErr) {
      res.status(500).json({ error: clearErr.message })
      return
    }
  }
  const { data, error } = await supabase
    .from('purchase_address_profiles')
    .insert(withOrgId(orgId, {
      profile_type: parsed.data.profile_type,
      alias: parsed.data.alias,
      address_text: parsed.data.address_text,
      is_default: parsed.data.is_default,
      created_by: req.appUser.id,
      updated_by: req.appUser.id,
    }))
    .select('*')
    .single()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.status(201).json({ data })
})

purchaseSettingsRouter.put('/addresses/:id', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = updateAddressSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('purchase_address_profiles').update({
      alias: parsed.data.alias,
      address_text: parsed.data.address_text,
      updated_by: req.appUser.id,
      updated_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', req.params.id)
    .select('*')
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Address profile not found' })
    return
  }
  res.json({ data })
})

purchaseSettingsRouter.post('/addresses/:id/default', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = defaultSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: existing, error: existingErr } = await supabase
    .from('purchase_address_profiles')
    .select('id, profile_type').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (existingErr) {
    res.status(500).json({ error: existingErr.message })
    return
  }
  if (!existing) {
    res.status(404).json({ error: 'Address profile not found' })
    return
  }
  const nowIso = new Date().toISOString()
  const { error: clearErr } = await supabase
    .from('purchase_address_profiles').update({ is_default: false, updated_by: req.appUser.id, updated_at: nowIso }).eq('organization_id', orgId).eq('profile_type', existing.profile_type)
    .eq('is_default', true)
  if (clearErr) {
    res.status(500).json({ error: clearErr.message })
    return
  }
  const { data, error } = await supabase
    .from('purchase_address_profiles').update({ is_default: true, updated_by: req.appUser.id, updated_at: nowIso }).eq('organization_id', orgId).eq('id', req.params.id)
    .select('*')
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Address profile not found' })
    return
  }
  res.json({ data })
})

purchaseSettingsRouter.delete('/addresses/:id', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { error } = await supabase.from('purchase_address_profiles').delete().eq('organization_id', orgId).eq('id', req.params.id)
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.status(204).send()
})
