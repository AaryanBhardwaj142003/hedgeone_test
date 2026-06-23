import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { nextSequence, salesInvoiceNumber } from '../lib/numbers.js'
import { isErpAdmin, requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const salesInvoicesRouter = Router()

const createSchema = z.object({
  work_order_id: z.string().uuid(),
  due_date: z.string().optional(),
  notes: z.string().optional(),
  lines: z
    .array(
      z.object({
        item_id: z.string().uuid(),
        quantity: z.number().positive(),
        unit_price: z.number().optional(),
      }),
    )
    .min(1),
})

salesInvoicesRouter.get('/', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const st = req.query.status as string | undefined
  let q = supabase
    .from('sales_invoices')
    .select('*, customers(*), work_orders(*), sales_invoice_lines(*, items(*))').eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (st) q = q.eq('status', st)
  const { data, error } = await q
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

salesInvoicesRouter.post('/', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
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
  const { data: wo, error: woErr } = await supabase
    .from('work_orders')
    .select('*, sales_orders(*)').eq('organization_id', orgId)
    .eq('id', parsed.data.work_order_id)
    .single()

  if (woErr || !wo) {
    res.status(404).json({ error: 'Work order not found' })
    return
  }

  const so = wo.sales_orders as { id: string; customer_id: string; sequence_base: string }
  const sequenceBase = wo.sequence_base as string

  const sub = await nextSequence(supabase, orgId, `inv:${sequenceBase}`)
  const invoiceNumber = salesInvoiceNumber(sequenceBase, sub)

  const lines = parsed.data.lines.map((l) => {
    const lt = l.unit_price !== undefined ? l.quantity * l.unit_price : null
    return {
      item_id: l.item_id,
      quantity: l.quantity,
      unit_price: l.unit_price ?? null,
      line_total: lt,
    }
  })
  const total = lines.reduce((s, l) => s + (l.line_total ?? 0), 0)

  const admin = isErpAdmin(req)
  const accountantName = [req.appUser.firstName, req.appUser.lastName].filter(Boolean).join(' ') || req.appUser.email

  const status = admin ? 'approved' : 'pending_approval'

  const { data: inv, error: invErr } = await supabase
    .from('sales_invoices')
    .insert(
      withOrgId(orgId, {
        invoice_number: invoiceNumber,
        sales_order_id: so.id,
        work_order_id: wo.id,
        customer_id: so.customer_id,
        sequence_base: sequenceBase,
        sub_index: sub,
        due_date: parsed.data.due_date ?? null,
        notes: parsed.data.notes ?? null,
        total_amount: total,
        accountant_name: accountantName,
        created_by: req.appUser.id,
        status,
        approved_by: admin ? req.appUser.id : null,
        approved_at: admin ? new Date().toISOString() : null,
      }),
    )
    .select()
    .single()

  if (invErr) {
    res.status(500).json({ error: invErr.message })
    return
  }

  const { error: liErr } = await supabase.from('sales_invoice_lines').insert(
    lines.map((l) =>
      withOrgId(orgId, {
        ...l,
        sales_invoice_id: inv.id,
      }),
    ),
  )

  if (liErr) {
    res.status(500).json({ error: liErr.message })
    return
  }

  const { data: full } = await supabase
    .from('sales_invoices')
    .select('*, customers(*), work_orders(*), sales_invoice_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', inv.id)
    .single()

  res.status(201).json({ data: full })
})

salesInvoicesRouter.post('/:id/approve', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: inv, error: gErr } = await supabase.from('sales_invoices').select('*').eq('organization_id', orgId).eq('id', req.params.id).single()

  if (gErr || !inv) {
    res.status(404).json({ error: 'Invoice not found' })
    return
  }

  if (inv.status !== 'pending_approval') {
    res.status(400).json({ error: 'Invoice is not pending approval' })
    return
  }

  const { data: updated, error: uErr } = await supabase
    .from('sales_invoices').update({
      status: 'approved',
      approved_by: req.appUser.id,
      approved_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', inv.id)
    .select()
    .single()

  if (uErr) {
    res.status(500).json({ error: uErr.message })
    return
  }

  res.json({ data: updated })
})
