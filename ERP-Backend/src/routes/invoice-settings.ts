import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { resolveProformaCompany } from '../lib/default-invoice-profiles.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const invoiceSettingsRouter = Router()

const typeSchema = z.enum(['terms', 'bank', 'company'])

const termsDataSchema = z.object({
  text: z.string().trim().min(1, 'Terms text is required'),
})

const bankDataSchema = z.object({
  account_name: z.string().trim().min(1, 'Name on account is required'),
  bank_branch: z.string().trim().min(1, 'Bank and branch is required'),
  account_number: z.string().trim().min(1, 'Account number is required'),
  ifsc_code: z.string().trim().min(1, 'IFSC code is required'),
})

const companyDataSchema = z.object({
  name: z.string().trim().min(1, 'Company name is required'),
  address: z.string().trim().min(1, 'Address is required'),
  gstin: z.string().trim().min(1, 'GSTIN is required'),
  pan: z.string().trim().min(1, 'PAN is required'),
  cin: z.string().trim().min(1, 'CIN is required'),
  tel: z.string().trim().optional().nullable(),
  email: z.string().trim().email('Email must be valid').optional().nullable(),
})

const createSchema = z.object({
  setting_type: typeSchema,
  alias: z.string().trim().min(1, 'Alias is required'),
  is_default: z.boolean().optional().default(false),
  data: z.unknown(),
})

const updateSchema = z.object({
  alias: z.string().trim().min(1, 'Alias is required'),
  data: z.unknown(),
})

const defaultSchema = z.object({
  is_default: z.literal(true),
})

function validateData(settingType: z.infer<typeof typeSchema>, raw: unknown) {
  if (settingType === 'terms') return termsDataSchema.safeParse(raw)
  if (settingType === 'bank') return bankDataSchema.safeParse(raw)
  return companyDataSchema.safeParse(raw)
}

/** Proforma seller block for any authenticated user (sales preview, PDF parity). */
invoiceSettingsRouter.get('/default/company', async (_req: OrgAuthedRequest, res) => {
  try {
    const company = await resolveProformaCompany()
    res.json({ data: company })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    res.status(404).json({ error: msg })
  }
})

invoiceSettingsRouter.get('/', requireRole('admin', 'accountant'), async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('invoice_settings_profiles')
    .select('*').eq('organization_id', orgId)
    .order('setting_type', { ascending: true })
    .order('is_default', { ascending: false })
    .order('created_at', { ascending: false })

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data: data ?? [] })
})

invoiceSettingsRouter.post('/', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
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

  const dataParsed = validateData(parsed.data.setting_type, parsed.data.data)
  if (!dataParsed.success) {
    res.status(400).json({ error: dataParsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  if (parsed.data.is_default) {
    const { error: clearErr } = await supabase
      .from('invoice_settings_profiles').update({ is_default: false, updated_by: req.appUser.id, updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('setting_type', parsed.data.setting_type)
      .eq('is_default', true)
    if (clearErr) {
      res.status(500).json({ error: clearErr.message })
      return
    }
  }

  const { data, error } = await supabase
    .from('invoice_settings_profiles')
    .insert(withOrgId(orgId, {
      setting_type: parsed.data.setting_type,
      alias: parsed.data.alias,
      is_default: parsed.data.is_default,
      data: dataParsed.data,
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

invoiceSettingsRouter.put('/:id', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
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
  const { data: existing, error: existingErr } = await supabase
    .from('invoice_settings_profiles')
    .select('*').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()

  if (existingErr) {
    res.status(500).json({ error: existingErr.message })
    return
  }
  if (!existing) {
    res.status(404).json({ error: 'Settings object not found' })
    return
  }

  const settingType = String(existing.setting_type) as z.infer<typeof typeSchema>
  const dataParsed = validateData(settingType, parsed.data.data)
  if (!dataParsed.success) {
    res.status(400).json({ error: dataParsed.error.flatten() })
    return
  }

  const { data, error } = await supabase
    .from('invoice_settings_profiles').update({
      alias: parsed.data.alias,
      data: dataParsed.data,
      updated_by: req.appUser.id,
      updated_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', req.params.id)
    .select('*')
    .single()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

invoiceSettingsRouter.post('/:id/default', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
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
    .from('invoice_settings_profiles')
    .select('id, setting_type').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (existingErr) {
    res.status(500).json({ error: existingErr.message })
    return
  }
  if (!existing) {
    res.status(404).json({ error: 'Settings object not found' })
    return
  }

  const nowIso = new Date().toISOString()
  const { error: clearErr } = await supabase
    .from('invoice_settings_profiles').update({ is_default: false, updated_by: req.appUser.id, updated_at: nowIso }).eq('organization_id', orgId).eq('setting_type', existing.setting_type)
    .eq('is_default', true)
  if (clearErr) {
    res.status(500).json({ error: clearErr.message })
    return
  }

  const { data, error } = await supabase
    .from('invoice_settings_profiles').update({ is_default: true, updated_by: req.appUser.id, updated_at: nowIso }).eq('organization_id', orgId).eq('id', req.params.id)
    .select('*')
    .single()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }

  res.json({ data })
})

invoiceSettingsRouter.delete('/:id', requireRole('admin', 'accountant'), async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { error } = await supabase.from('invoice_settings_profiles').delete().eq('organization_id', orgId).eq('id', _req.params.id)
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.status(204).send()
})
