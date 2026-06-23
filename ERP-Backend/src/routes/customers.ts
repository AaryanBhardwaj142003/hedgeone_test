import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireRole } from '../middleware/auth.js'

export const customersRouter = Router()

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const customerTypeSchema = z.enum(['oem', 'oe', 'distributor', 'export', 'ecommerce', 'retail'])
const ecommercePlatformSchema = z.enum(['amazon', 'flipkart', 'direct'])

const customerCreateSchema = z
  .object({
    customer_type: customerTypeSchema,
    name: z.string().min(1),
    billing_address: z.string().min(1),
    shipping_address: z.string().min(1),
    gst_number: z.string().optional().nullable(),
    ecommerce_platform: ecommercePlatformSchema.optional().nullable(),
    contact_person: z.string().optional().nullable(),
    phone: z.string().optional().nullable(),
    email: z.union([z.string().email(), z.literal('')]).optional().nullable(),
    payment_terms: z.string().optional().nullable(),
  })
  .superRefine((data, ctx) => {
    if (data.customer_type === 'distributor' && !data.gst_number?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['gst_number'],
        message: 'GST number is required for Distributor customers',
      })
    }
    if (data.customer_type === 'ecommerce' && !data.ecommerce_platform) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ecommerce_platform'],
        message: 'E-commerce platform is required for Ecommerce customers',
      })
    }
  })

type CustomerCreate = z.infer<typeof customerCreateSchema>

function normalizeOptional(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function mapCustomerInsert(input: CustomerCreate): Record<string, unknown> {
  return {
    name: input.name.trim(),
    customer_type: input.customer_type,
    ecommerce_platform: input.customer_type === 'ecommerce' ? input.ecommerce_platform : null,
    gst_number: normalizeOptional(input.gst_number),
    billing_address: input.billing_address.trim(),
    shipping_address: input.shipping_address.trim(),
    contact_person: normalizeOptional(input.contact_person),
    phone: normalizeOptional(input.phone),
    email: normalizeOptional(input.email ?? undefined),
    payment_terms: normalizeOptional(input.payment_terms),
  }
}

customersRouter.get('/', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : ''
  const limitRaw = Number(req.query.limit)
  const limit =
    Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 500) : 500

  let q = supabase
    .from('customers')
    .select(
      'id, name, email, phone, gst_number, customer_type, contact_person, payment_terms, ecommerce_platform, billing_address, created_at',
    )
    .eq('organization_id', orgId)
    .order('name', { ascending: true })
    .limit(limit)

  if (search.length > 0) {
    const esc = search.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
    const pattern = `%${esc}%`
    q = q.or(
      `name.ilike.${pattern},email.ilike.${pattern},phone.ilike.${pattern},gst_number.ilike.${pattern},contact_person.ilike.${pattern}`,
    )
  }

  const { data, error } = await q
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

customersRouter.get('/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const id = req.params.id
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Customer not found' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('customers')
    .select(
      'id, name, email, phone, gst_number, customer_type, contact_person, payment_terms, ecommerce_platform, billing_address, shipping_address, created_at',
    )
    .eq('organization_id', orgId)
    .eq('id', id)
    .maybeSingle()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Customer not found' })
    return
  }
  res.json({ data })
})

customersRouter.post('/', requireRole('admin', 'sales'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = customerCreateSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  const row = withOrgId(orgId, mapCustomerInsert(parsed.data))
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase.from('customers').insert(row).select().single()
  if (error) {
    if (error.code === '23505' && /gst_number/i.test(error.message ?? '')) {
      res.status(409).json({ error: 'GSTIN already exists for another customer' })
      return
    }
    res.status(500).json({ error: error.message })
    return
  }
  res.status(201).json({ data })
})
