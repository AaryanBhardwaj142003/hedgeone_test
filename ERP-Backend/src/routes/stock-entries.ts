import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { nextSequence, stockEntryNumber } from '../lib/numbers.js'
import { reverseStockEntryEffects, type ReversalLine } from '../services/stockEntryReversal.js'
import { consumeReservationForIssue } from '../services/workOrderDispatch.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const stockEntriesRouter = Router()

const lineSchema = z.object({
  item_id: z.string().uuid(),
  quantity: z.number().positive(),
  direction: z.enum(['in', 'out']),
})

const fromMeSchema = z.object({
  material_entry_id: z.string().uuid(),
  lines: z.array(lineSchema).min(1),
  store_employee_name: z.string().min(1),
  notes: z.string().optional(),
})

stockEntriesRouter.get('/', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const wo = req.query.work_order_id as string | undefined
  let q = supabase
    .from('stock_entries')
    .select('*, material_issue_requests(request_number), stock_entry_lines(*, items(*))').eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (wo) q = q.eq('work_order_id', wo)
  const { data, error } = await q
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

stockEntriesRouter.get('/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const id = req.params.id
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Stock entry not found' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('stock_entries')
    .select('*, material_issue_requests(request_number), stock_entry_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', id)
    .maybeSingle()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Stock entry not found' })
    return
  }
  res.json({ data })
})

/** Post stock movements from an approved material entry (issue FG, receive RM, etc.). */
stockEntriesRouter.post('/from-material-entry', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = fromMeSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data: me, error: meErr } = await supabase
    .from('material_entries')
    .select('*, work_orders(*)').eq('organization_id', orgId)
    .eq('id', parsed.data.material_entry_id)
    .single()

  if (meErr || !me) {
    res.status(404).json({ error: 'Material entry not found' })
    return
  }

  if (me.status !== 'approved') {
    res.status(400).json({ error: 'Material entry must be approved before stock posting' })
    return
  }

  const wo = me.work_orders as { id: string; sequence_base: string }
  const sequenceBase = (me.sequence_base as string) || wo.sequence_base
  const sub = await nextSequence(supabase, orgId, `se:${sequenceBase}`)
  const seNumber = stockEntryNumber(sequenceBase, sub)

  let purpose: 'issue_raw_material' | 'receipt_fg' | 'wastage_movement' = 'issue_raw_material'
  if (me.entry_kind === 'fg_submit') purpose = 'receipt_fg'
  if (me.entry_kind === 'wastage_submit') purpose = 'wastage_movement'

  const { data: se, error: seErr } = await supabase
    .from('stock_entries')
    .insert(withOrgId(orgId, {
      se_number: seNumber,
      work_order_id: me.work_order_id,
      material_entry_id: me.id,
      purpose,
      sequence_base: sequenceBase,
      sub_index: sub,
      store_employee_name: parsed.data.store_employee_name,
      notes: parsed.data.notes ?? null,
      created_by: req.appUser.id,
    }))
    .select()
    .single()

  if (seErr) {
    res.status(500).json({ error: seErr.message })
    return
  }

  const { error: liErr } = await supabase.from('stock_entry_lines').insert(
    parsed.data.lines.map((l) =>
      withOrgId(orgId, {
        stock_entry_id: se.id,
        item_id: l.item_id,
        quantity: l.quantity,
        direction: l.direction,
      }),
    ),
  )

  if (liErr) {
    res.status(500).json({ error: liErr.message })
    return
  }

  if (me.entry_kind === 'issue_request') {
    const woId = me.work_order_id as string
    for (const l of parsed.data.lines) {
      if (l.direction !== 'out') continue
      try {
        await consumeReservationForIssue(supabase, orgId, woId, l.item_id, l.quantity)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        res.status(500).json({ error: `Reservation update failed: ${msg}` })
        return
      }
    }
    await supabase.from('material_entries').update({ status: 'fulfilled' }).eq('organization_id', orgId).eq('id', me.id)
  }

  if (me.entry_kind === 'wastage_submit') {
    await supabase.from('material_entries').update({ status: 'fulfilled' }).eq('organization_id', orgId).eq('id', me.id)
  }

  if (me.entry_kind === 'fg_submit') {
    for (const l of parsed.data.lines) {
      if (l.direction === 'in') {
        const { data: wol } = await supabase
          .from('work_order_lines')
          .select('id, qty_produced').eq('organization_id', orgId)
          .eq('work_order_id', me.work_order_id)
          .eq('item_id', l.item_id)
          .maybeSingle()

        if (wol) {
          await supabase
            .from('work_order_lines').update({ qty_produced: Number(wol.qty_produced) + l.quantity }).eq('organization_id', orgId).eq('id', wol.id)
        }
      }
    }
    await supabase.from('material_entries').update({ status: 'fulfilled' }).eq('organization_id', orgId).eq('id', me.id)
  }

  const { data: full } = await supabase
    .from('stock_entries')
    .select('*, stock_entry_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', se.id)
    .single()

  res.status(201).json({ data: full })
})

const fromSiSchema = z.object({
  sales_invoice_id: z.string().uuid(),
  lines: z.array(
    z.object({
      item_id: z.string().uuid(),
      quantity: z.number().positive(),
    }),
  ),
  store_employee_name: z.string().min(1),
  notes: z.string().optional(),
})

stockEntriesRouter.post('/from-sales-invoice', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = fromSiSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data: inv, error: invErr } = await supabase
    .from('sales_invoices')
    .select('*, work_orders(*)').eq('organization_id', orgId)
    .eq('id', parsed.data.sales_invoice_id)
    .single()

  if (invErr || !inv) {
    res.status(404).json({ error: 'Sales invoice not found' })
    return
  }

  if (inv.status !== 'approved') {
    res.status(400).json({ error: 'Sales invoice must be approved before dispatch' })
    return
  }

  const wo = inv.work_orders as { id: string; sequence_base: string }
  const sequenceBase = inv.sequence_base as string
  const sub = await nextSequence(supabase, orgId, `se:${sequenceBase}`)
  const seNumber = stockEntryNumber(sequenceBase, sub)

  const { data: se, error: seErr } = await supabase
    .from('stock_entries')
    .insert(withOrgId(orgId, {
      se_number: seNumber,
      work_order_id: wo.id,
      sales_invoice_id: inv.id,
      purpose: 'dispatch_sales',
      sequence_base: sequenceBase,
      sub_index: sub,
      store_employee_name: parsed.data.store_employee_name,
      notes: parsed.data.notes ?? null,
      created_by: req.appUser.id,
    }))
    .select()
    .single()

  if (seErr) {
    res.status(500).json({ error: seErr.message })
    return
  }

  const { error: liErr } = await supabase.from('stock_entry_lines').insert(
    parsed.data.lines.map((l) =>
      withOrgId(orgId, {
        stock_entry_id: se.id,
        item_id: l.item_id,
        quantity: l.quantity,
        direction: 'out' as const,
      }),
    ),
  )

  if (liErr) {
    res.status(500).json({ error: liErr.message })
    return
  }

  for (const l of parsed.data.lines) {
    const { data: wol } = await supabase
      .from('work_order_lines')
      .select('id, qty_shipped').eq('organization_id', orgId)
      .eq('work_order_id', wo.id)
      .eq('item_id', l.item_id)
      .maybeSingle()

    if (wol) {
      await supabase
        .from('work_order_lines').update({ qty_shipped: Number(wol.qty_shipped) + l.quantity }).eq('organization_id', orgId).eq('id', wol.id)
    }
  }

  const soId = inv.sales_order_id as string
  await supabase.from('sales_orders').update({ status: 'partially_shipped' }).eq('organization_id', orgId).eq('id', soId)

  const { data: full } = await supabase
    .from('stock_entries')
    .select('*, stock_entry_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', se.id)
    .single()

  res.status(201).json({ data: full })
})

const fromPrSchema = z.object({
  purchase_receipt_id: z.string().uuid(),
  lines: z.array(
    z.object({
      item_id: z.string().uuid(),
      quantity: z.number().positive(),
    }),
  ),
  store_employee_name: z.string().min(1),
  notes: z.string().optional(),
})

stockEntriesRouter.post('/from-purchase-receipt', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = fromPrSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data: pr, error: prErr } = await supabase
    .from('purchase_receipts')
    .select('*').eq('organization_id', orgId)
    .eq('id', parsed.data.purchase_receipt_id)
    .single()

  if (prErr || !pr) {
    res.status(404).json({ error: 'Purchase receipt not found' })
    return
  }

  if (pr.status !== 'approved') {
    res.status(400).json({ error: 'Purchase receipt must be approved before receipt' })
    return
  }

  const year = new Date().getFullYear()
  const root = await nextSequence(supabase, orgId, `se_root:${year}`)
  const sequenceBase = `${year}-${String(root).padStart(5, '0')}`
  const sub = await nextSequence(supabase, orgId, `se:${sequenceBase}`)
  const seNumber = stockEntryNumber(sequenceBase, sub)

  const { data: se, error: seErr } = await supabase
    .from('stock_entries')
    .insert(withOrgId(orgId, {
      se_number: seNumber,
      purchase_receipt_id: pr.id,
      purpose: 'receipt_purchase',
      sequence_base: sequenceBase,
      sub_index: sub,
      store_employee_name: parsed.data.store_employee_name,
      notes: parsed.data.notes ?? null,
      created_by: req.appUser.id,
    }))
    .select()
    .single()

  if (seErr) {
    res.status(500).json({ error: seErr.message })
    return
  }

  const { error: liErr } = await supabase.from('stock_entry_lines').insert(
    parsed.data.lines.map((l) =>
      withOrgId(orgId, {
        stock_entry_id: se.id,
        item_id: l.item_id,
        quantity: l.quantity,
        direction: 'in' as const,
      }),
    ),
  )

  if (liErr) {
    res.status(500).json({ error: liErr.message })
    return
  }

  const { data: full } = await supabase
    .from('stock_entries')
    .select('*, stock_entry_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', se.id)
    .single()

  res.status(201).json({ data: full })
})

/** Manual adjustment: posts in/out lines; trigger updates inventory_balances + stock_ledger. */
const adjustmentSchema = z.object({
  lines: z.array(lineSchema).min(1),
  notes: z.string().optional(),
})

function actorDisplayName(appUser: NonNullable<OrgAuthedRequest['appUser']>): string {
  return `${appUser.firstName ?? ''} ${appUser.lastName ?? ''}`.trim() || appUser.email
}

stockEntriesRouter.post('/adjustment', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = adjustmentSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const year = new Date().getFullYear()
  const root = await nextSequence(supabase, orgId, `se_root:${year}`)
  const sequenceBase = `${year}-${String(root).padStart(5, '0')}`
  const sub = await nextSequence(supabase, orgId, `se:${sequenceBase}`)
  const seNumber = stockEntryNumber(sequenceBase, sub)

  const { data: se, error: seErr } = await supabase
    .from('stock_entries')
    .insert(withOrgId(orgId, {
      se_number: seNumber,
      purpose: 'adjustment',
      sequence_base: sequenceBase,
      sub_index: sub,
      store_employee_name: actorDisplayName(req.appUser),
      notes: parsed.data.notes ?? null,
      created_by: req.appUser.id,
    }))
    .select()
    .single()

  if (seErr) {
    res.status(500).json({ error: seErr.message })
    return
  }

  const { error: liErr } = await supabase.from('stock_entry_lines').insert(
    parsed.data.lines.map((l) =>
      withOrgId(orgId, {
        stock_entry_id: se.id,
        item_id: l.item_id,
        quantity: l.quantity,
        direction: l.direction,
      }),
    ),
  )

  if (liErr) {
    res.status(500).json({ error: liErr.message })
    return
  }

  const { data: full } = await supabase
    .from('stock_entries')
    .select('*, stock_entry_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', se.id)
    .single()

  res.status(201).json({ data: full })
})

/** Admin soft-delete: reverse stock effects, keep row with deleted_at set. */
stockEntriesRouter.delete('/:id', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const id = req.params.id
  if (!UUID_RE.test(id)) {
    res.status(404).json({ error: 'Stock entry not found' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: entry, error: fetchErr } = await supabase
    .from('stock_entries')
    .select('*, stock_entry_lines(*)').eq('organization_id', orgId)
    .eq('id', id)
    .maybeSingle()

  if (fetchErr) {
    res.status(500).json({ error: fetchErr.message })
    return
  }
  if (!entry) {
    res.status(404).json({ error: 'Stock entry not found' })
    return
  }
  if (entry.deleted_at) {
    res.status(400).json({ error: 'This stock entry is already deleted' })
    return
  }

  try {
    await reverseStockEntryEffects(supabase, orgId, {
      id: entry.id as string,
      purpose: entry.purpose as string,
      work_order_id: (entry.work_order_id as string | null) ?? null,
      material_entry_id: (entry.material_entry_id as string | null) ?? null,
      stock_entry_lines: (entry.stock_entry_lines as ReversalLine[] | null) ?? null,
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Reversal failed'
    res.status(409).json({ error: msg })
    return
  }

  const now = new Date().toISOString()
  const { data: updated, error: upErr } = await supabase
    .from('stock_entries').update({ deleted_at: now }).eq('organization_id', orgId).eq('id', id)
    .select('*, stock_entry_lines(*, items(*))')
    .single()

  if (upErr) {
    res.status(500).json({ error: upErr.message })
    return
  }

  res.json({ data: updated })
})
