import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { refreshSalesOrderPaymentStatus } from '../services/salesOrderCompletion.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const paymentsRouter = Router()

const GE_CAP = 50_000

paymentsRouter.get('/', requireRole('admin', 'accountant'), async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('payment_entries')
    .select('*').eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

const customerSchema = z.object({
  sales_invoice_id: z.string().uuid(),
  amount: z.number().positive(),
  payment_method: z.string().optional(),
  reference_number: z.string().optional(),
  notes: z.string().optional(),
})

paymentsRouter.post('/customer', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = customerSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data: inv, error: invErr } = await supabase
    .from('sales_invoices')
    .select('id, sales_order_id').eq('organization_id', orgId)
    .eq('id', parsed.data.sales_invoice_id)
    .single()

  if (invErr || !inv) {
    res.status(404).json({ error: 'Sales invoice not found' })
    return
  }

  const { data: pay, error: payErr } = await supabase
    .from('payment_entries')
    .insert(withOrgId(orgId, {
      target: 'sales_invoice',
      sales_invoice_id: inv.id,
      amount: parsed.data.amount,
      payment_method: parsed.data.payment_method ?? null,
      reference_number: parsed.data.reference_number ?? null,
      notes: parsed.data.notes ?? null,
      recorded_by: req.appUser.id,
    }))
    .select()
    .single()

  if (payErr) {
    res.status(500).json({ error: payErr.message })
    return
  }

  await refreshSalesOrderPaymentStatus(supabase, orgId, inv.sales_order_id as string)

  res.status(201).json({ data: pay })
})

const supplierSchema = z.object({
  purchase_receipt_id: z.string().uuid(),
  amount: z.number().positive(),
  payment_method: z.string().optional(),
  reference_number: z.string().optional(),
  notes: z.string().optional(),
})

paymentsRouter.post('/supplier', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = supplierSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data: pr, error: prErr } = await supabase
    .from('purchase_receipts')
    .select('id').eq('organization_id', orgId)
    .eq('id', parsed.data.purchase_receipt_id)
    .single()

  if (prErr || !pr) {
    res.status(404).json({ error: 'Purchase receipt not found' })
    return
  }

  const { data: pay, error: payErr } = await supabase
    .from('payment_entries')
    .insert(withOrgId(orgId, {
      target: 'purchase_receipt',
      purchase_receipt_id: pr.id,
      amount: parsed.data.amount,
      payment_method: parsed.data.payment_method ?? null,
      reference_number: parsed.data.reference_number ?? null,
      notes: parsed.data.notes ?? null,
      recorded_by: req.appUser.id,
    }))
    .select()
    .single()

  if (payErr) {
    res.status(500).json({ error: payErr.message })
    return
  }

  res.status(201).json({ data: pay })
})

const gePaySchema = z.object({
  general_entry_id: z.string().uuid(),
  amount: z.number().positive(),
  payment_method: z.string().optional(),
  reference_number: z.string().optional(),
  notes: z.string().optional(),
})

paymentsRouter.post('/general', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = gePaySchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  if (parsed.data.amount > GE_CAP) {
    res.status(400).json({ error: `Payment against general entry cannot exceed ₹${GE_CAP.toLocaleString('en-IN')}` })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data: ge, error: geErr } = await supabase
    .from('general_entries')
    .select('id').eq('organization_id', orgId)
    .eq('id', parsed.data.general_entry_id)
    .single()

  if (geErr || !ge) {
    res.status(404).json({ error: 'General entry not found' })
    return
  }

  const { data: pay, error: payErr } = await supabase
    .from('payment_entries')
    .insert(withOrgId(orgId, {
      target: 'general_entry',
      general_entry_id: ge.id,
      amount: parsed.data.amount,
      payment_method: parsed.data.payment_method ?? null,
      reference_number: parsed.data.reference_number ?? null,
      notes: parsed.data.notes ?? null,
      recorded_by: req.appUser.id,
    }))
    .select()
    .single()

  if (payErr) {
    res.status(500).json({ error: payErr.message })
    return
  }

  res.status(201).json({ data: pay })
})
