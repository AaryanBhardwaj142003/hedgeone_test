import { Router } from 'express'
import { z } from 'zod'
import multer from 'multer'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { allocateSupplierCode, syncSupplierSequence } from '../lib/numbers.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const suppliersRouter = Router()
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } })

async function withSignedGstCertificate<T extends Record<string, unknown>>(supplier: T | null): Promise<T | null> {
  if (!supplier) return null
  const certificatePath = typeof supplier.gst_certificate_url === 'string' ? supplier.gst_certificate_url : null
  if (!certificatePath) return supplier
  const supabase = getSupabaseAdmin()
  const { data } = await supabase.storage.from('supplier-documents').createSignedUrl(certificatePath, 60 * 15)
  return {
    ...supplier,
    gst_certificate_signed_url: data?.signedUrl ?? null,
  }
}

suppliersRouter.get('/', async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('suppliers')
    .select('*, supplier_contacts(*), supplier_items(item_id, items(id, sku, name))').eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

suppliersRouter.get('/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('suppliers')
    .select('*, supplier_contacts(*), supplier_items(item_id, items(id, sku, name))').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Supplier not found' })
    return
  }
  res.json({ data: await withSignedGstCertificate(data as Record<string, unknown>) })
})

const supplierContactSchema = z.object({
  name: z.string().min(1),
  designation: z.string().min(1),
  phone: z.string().optional().nullable(),
  email: z.string().email().optional().nullable(),
})

const supplierSchema = z.object({
  name: z.string().min(1),
  address: z.string().min(1),
  supplier_type: z.enum(['domestic', 'international']),
  gst_number: z.string().optional().nullable(),
  gst_name: z.string().optional().nullable(),
  gst_address: z.string().optional().nullable(),
  gst_certificate_url: z.string().optional().nullable(),
  pan: z.string().optional().nullable(),
  supplier_country: z.string().optional().nullable(),
  tax_identification_number: z.string().optional().nullable(),
  bank_name_on_account: z.string().optional().nullable(),
  bank_name: z.string().optional().nullable(),
  bank_branch: z.string().optional().nullable(),
  bank_account_number: z.string().optional().nullable(),
  ifsc_code: z.string().optional().nullable(),
  contacts: z.array(supplierContactSchema).min(1),
  item_ids: z.array(z.string().uuid()).optional(),
})

function normalizeOptional(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_')
}

async function uploadGstCertificate(supplierId: string, file: Express.Multer.File): Promise<string> {
  const supabase = getSupabaseAdmin()
  const path = `${supplierId}/gst-${Date.now()}-${sanitizeFileName(file.originalname)}`
  const { error } = await supabase.storage.from('supplier-documents').upload(path, file.buffer, {
    contentType: file.mimetype,
    upsert: false,
  })
  if (error) throw new Error(error.message)
  return path
}

function parseArrayField<T>(value: unknown, fallback: T[]): T[] {
  if (Array.isArray(value)) return value as T[]
  if (typeof value !== 'string') return fallback
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? (parsed as T[]) : fallback
  } catch {
    return fallback
  }
}

function parsedSupplierInput(req: OrgAuthedRequest) {
  const contacts = parseArrayField<Record<string, unknown>>(req.body.contacts, [])
  const itemIds = parseArrayField<string>(req.body.item_ids, [])
  return supplierSchema.safeParse({
    ...req.body,
    contacts,
    item_ids: itemIds,
  })
}

suppliersRouter.post('/', requireRole('admin'), upload.single('gst_certificate'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = parsedSupplierInput(req)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  if (parsed.data.supplier_type === 'domestic' && !normalizeOptional(parsed.data.gst_number)) {
    res.status(400).json({ error: 'gst_number is required for domestic suppliers' })
    return
  }
  if (parsed.data.supplier_type === 'international' && !normalizeOptional(parsed.data.supplier_country)) {
    res.status(400).json({ error: 'supplier_country is required for international suppliers' })
    return
  }

  const payload = parsed.data
  const supabase = getSupabaseAdmin()
  const supplierId = crypto.randomUUID()
  await syncSupplierSequence(supabase, orgId)
  const code = await allocateSupplierCode(supabase, orgId)
  let gstCertificatePath: string | null = normalizeOptional(payload.gst_certificate_url)
  if (req.file) {
    try {
      gstCertificatePath = await uploadGstCertificate(supplierId, req.file)
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to upload GST certificate' })
      return
    }
  }
  const row = {
    id: supplierId,
    supplier_code: code,
    name: payload.name.trim(),
    address: payload.address.trim(),
    supplier_type: payload.supplier_type,
    gst_number: normalizeOptional(payload.gst_number),
    gst_name: normalizeOptional(payload.gst_name),
    gst_address: normalizeOptional(payload.gst_address),
    gst_certificate_url: gstCertificatePath,
    pan: normalizeOptional(payload.pan),
    supplier_country: normalizeOptional(payload.supplier_country),
    tax_identification_number: normalizeOptional(payload.tax_identification_number),
    bank_name_on_account: normalizeOptional(payload.bank_name_on_account),
    bank_name: normalizeOptional(payload.bank_name),
    bank_branch: normalizeOptional(payload.bank_branch),
    bank_account_number: normalizeOptional(payload.bank_account_number),
    ifsc_code: normalizeOptional(payload.ifsc_code),
    billing_address: payload.address.trim(),
    country: normalizeOptional(payload.supplier_country),
    contact_person: payload.contacts[0]?.name?.trim() ?? null,
  }

  const { data: supplier, error } = await supabase.from('suppliers').insert(withOrgId(orgId, row)).select().single()
  if (error || !supplier) {
    res.status(500).json({ error: error?.message ?? 'Failed to create supplier' })
    return
  }

  const contacts = payload.contacts.map((contact, idx) => ({
    supplier_id: supplier.id,
    name: contact.name.trim(),
    designation: contact.designation.trim(),
    phone: normalizeOptional(contact.phone),
    email: normalizeOptional(contact.email),
    is_primary: idx === 0,
  }))
  const { error: contactErr } = await supabase.from('supplier_contacts').insert(
    contacts.map((c) => withOrgId(orgId, c)),
  )
  if (contactErr) {
    res.status(500).json({ error: contactErr.message })
    return
  }

  if (payload.item_ids && payload.item_ids.length > 0) {
    const { error: itemErr } = await supabase.from('supplier_items').insert(
      payload.item_ids.map((itemId) =>
        withOrgId(orgId, {
          supplier_id: supplier.id,
          item_id: itemId,
        }),
      ),
    )
    if (itemErr) {
      res.status(500).json({ error: itemErr.message })
      return
    }
  }

  const { data: full, error: fullErr } = await supabase
    .from('suppliers')
    .select('*, supplier_contacts(*), supplier_items(item_id, items(id, sku, name))').eq('organization_id', orgId)
    .eq('id', supplier.id)
    .single()
  if (fullErr) {
    res.status(500).json({ error: fullErr.message })
    return
  }

  res.status(201).json({ data: await withSignedGstCertificate(full as Record<string, unknown>) })
})

suppliersRouter.put('/:id', requireRole('admin'), upload.single('gst_certificate'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = parsedSupplierInput(req)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  if (parsed.data.supplier_type === 'domestic' && !normalizeOptional(parsed.data.gst_number)) {
    res.status(400).json({ error: 'gst_number is required for domestic suppliers' })
    return
  }
  if (parsed.data.supplier_type === 'international' && !normalizeOptional(parsed.data.supplier_country)) {
    res.status(400).json({ error: 'supplier_country is required for international suppliers' })
    return
  }

  const payload = parsed.data
  const supabase = getSupabaseAdmin()
  let gstCertificatePath: string | null = normalizeOptional(payload.gst_certificate_url)
  if (req.file) {
    try {
      gstCertificatePath = await uploadGstCertificate(req.params.id, req.file)
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to upload GST certificate' })
      return
    }
  }
  const row = {
    name: payload.name.trim(),
    address: payload.address.trim(),
    supplier_type: payload.supplier_type,
    gst_number: normalizeOptional(payload.gst_number),
    gst_name: normalizeOptional(payload.gst_name),
    gst_address: normalizeOptional(payload.gst_address),
    gst_certificate_url: gstCertificatePath,
    pan: normalizeOptional(payload.pan),
    supplier_country: normalizeOptional(payload.supplier_country),
    tax_identification_number: normalizeOptional(payload.tax_identification_number),
    bank_name_on_account: normalizeOptional(payload.bank_name_on_account),
    bank_name: normalizeOptional(payload.bank_name),
    bank_branch: normalizeOptional(payload.bank_branch),
    bank_account_number: normalizeOptional(payload.bank_account_number),
    ifsc_code: normalizeOptional(payload.ifsc_code),
    billing_address: payload.address.trim(),
    country: normalizeOptional(payload.supplier_country),
    contact_person: payload.contacts[0]?.name?.trim() ?? null,
    updated_at: new Date().toISOString(),
  }

  const { data: supplier, error } = await supabase
    .from('suppliers').update(row).eq('organization_id', orgId).eq('id', req.params.id)
    .select()
    .maybeSingle()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!supplier) {
    res.status(404).json({ error: 'Supplier not found' })
    return
  }

  const { error: deleteContactsErr } = await supabase
    .from('supplier_contacts')
    .delete()
    .eq('organization_id', orgId)
    .eq('supplier_id', supplier.id)
  if (deleteContactsErr) {
    res.status(500).json({ error: deleteContactsErr.message })
    return
  }

  const contacts = payload.contacts.map((contact, idx) => ({
    supplier_id: supplier.id,
    name: contact.name.trim(),
    designation: contact.designation.trim(),
    phone: normalizeOptional(contact.phone),
    email: normalizeOptional(contact.email),
    is_primary: idx === 0,
  }))
  const { error: contactErr } = await supabase.from('supplier_contacts').insert(
    contacts.map((c) => withOrgId(orgId, c)),
  )
  if (contactErr) {
    res.status(500).json({ error: contactErr.message })
    return
  }

  const { error: deleteItemsErr } = await supabase.from('supplier_items').delete().eq('organization_id', orgId).eq('supplier_id', supplier.id)
  if (deleteItemsErr) {
    res.status(500).json({ error: deleteItemsErr.message })
    return
  }

  if (payload.item_ids && payload.item_ids.length > 0) {
    const { error: itemErr } = await supabase.from('supplier_items').insert(
      payload.item_ids.map((itemId) =>
        withOrgId(orgId, {
          supplier_id: supplier.id,
          item_id: itemId,
        }),
      ),
    )
    if (itemErr) {
      res.status(500).json({ error: itemErr.message })
      return
    }
  }

  const { data: full, error: fullErr } = await supabase
    .from('suppliers')
    .select('*, supplier_contacts(*), supplier_items(item_id, items(id, sku, name))').eq('organization_id', orgId)
    .eq('id', supplier.id)
    .single()
  if (fullErr) {
    res.status(500).json({ error: fullErr.message })
    return
  }

  res.json({ data: await withSignedGstCertificate(full as Record<string, unknown>) })
})
