import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { dispatchOrderNumber, nextSequence, stockEntryNumber } from '../lib/numbers.js'
import { resolveProformaCompany } from '../lib/default-invoice-profiles.js'
import { buildProformaInvoiceHtml } from '../lib/proforma-html.js'
import { buildSalesInvoiceHtml } from '../lib/sales-invoice-html.js'
import { htmlToPdfBuffer } from '../lib/render-proforma-pdf.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const dispatchRouter = Router()

const ALLOWED_SO_STATUSES = new Set([
  'approved',
  'pending_work_order',
  'work_order_open',
  'in_progress',
  'partially_shipped',
])

const createDispatchOrderSchema = z.object({
  sales_order_id: z.string().uuid(),
  lines: z
    .array(
      z.object({
        item_id: z.string().uuid(),
        qty_to_dispatch: z.coerce.number().positive(),
        unit_price: z.coerce.number().nonnegative(),
      }),
    )
    .min(1),
})

const generateSalesInvoiceSchema = z.object({
  lines: z
    .array(
      z.object({
        dispatch_order_line_id: z.string().uuid(),
        unit_price: z.coerce.number().nonnegative(),
      }),
    )
    .min(1),
})

async function buildDispatchSalesOrderDetail(salesOrderId: string, orgId: string) {
  const supabase = getSupabaseAdmin()
  const { data: so, error: soErr } = await supabase
    .from('sales_orders')
    .select('*, customers(id, name), sales_order_lines(*)').eq('organization_id', orgId)
    .eq('id', salesOrderId)
    .maybeSingle()
  if (soErr || !so) return { error: soErr?.message ?? 'Sales order not found', data: null }

  const soStatus = String(so.status ?? '')
  if (!ALLOWED_SO_STATUSES.has(soStatus)) {
    return { error: `Sales order status ${soStatus} is not dispatch-eligible`, data: null }
  }

  const salesOrderLines = (so.sales_order_lines as Array<Record<string, unknown>> | null) ?? []
  const itemIds = [...new Set(salesOrderLines.map((l) => String(l.item_id ?? '')).filter(Boolean))]

  const { data: itemRows } = itemIds.length
    ? await supabase.from('items').select('id, sku, name').eq('organization_id', orgId).in('id', itemIds)
    : { data: [] as Array<{ id: string; sku: string | null; name: string | null }> }
  const itemMap = new Map((itemRows ?? []).map((it) => [it.id, it]))

  const { data: workOrders } = await supabase
    .from('work_orders')
    .select('id').eq('organization_id', orgId)
    .eq('sales_order_id', salesOrderId)

  const woIds = [...new Set((workOrders ?? []).map((w) => String(w.id ?? '')).filter(Boolean))]
  const { data: woLines } = woIds.length
    ? await supabase.from('work_order_lines').select('item_id, qty_shipped').eq('organization_id', orgId).in('work_order_id', woIds)
    : { data: [] as Array<{ item_id: string; qty_shipped: number | null }> }
  const shippedByItem = new Map<string, number>()
  for (const wl of woLines ?? []) {
    const k = String(wl.item_id)
    shippedByItem.set(k, (shippedByItem.get(k) ?? 0) + Number(wl.qty_shipped ?? 0))
  }

  const { data: balances } = itemIds.length
    ? await supabase.from('inventory_balances').select('item_id, qty_on_hand').eq('organization_id', orgId).in('item_id', itemIds)
    : { data: [] as Array<{ item_id: string; qty_on_hand: number | null }> }
  const stockByItem = new Map((balances ?? []).map((b) => [String(b.item_id), Number(b.qty_on_hand ?? 0)]))

  const lines = salesOrderLines.map((l) => {
    const itemId = String(l.item_id)
    const shipped = shippedByItem.get(itemId) ?? 0
    const ordered = Number(l.quantity ?? 0)
    const remaining = Math.max(0, ordered - shipped)
    const item = itemMap.get(itemId)
    return {
      sales_order_line_id: String(l.id),
      item_id: itemId,
      item_sku: item?.sku ?? null,
      item_name: item?.name ?? null,
      qty_ordered: ordered,
      qty_shipped: shipped,
      qty_remaining: remaining,
      qty_in_stock: stockByItem.get(itemId) ?? 0,
      unit_price: Number(l.unit_price ?? 0),
    }
  })

  return {
    error: null,
    data: {
      sales_order: {
        id: so.id,
        order_number: so.order_number,
        sequence_base: so.sequence_base,
        status: so.status,
        order_date: so.order_date,
        notes: so.notes,
        customer: so.customers ?? null,
      },
      lines,
    },
  }
}

dispatchRouter.get('/sales-orders/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const detail = await buildDispatchSalesOrderDetail(req.params.id, orgId)
  if (!detail.data) {
    res.status(404).json({ error: detail.error ?? 'Sales order not found' })
    return
  }
  res.json({ data: detail.data })
})

dispatchRouter.post('/orders', requireRole('admin', 'sales', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = createDispatchOrderSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const detail = await buildDispatchSalesOrderDetail(parsed.data.sales_order_id, orgId)
  if (!detail.data) {
    res.status(404).json({ error: detail.error ?? 'Sales order not found' })
    return
  }

  const lineByItem = new Map(detail.data.lines.map((l) => [l.item_id, l]))
  for (const l of parsed.data.lines) {
    const base = lineByItem.get(l.item_id)
    if (!base) {
      res.status(400).json({ error: `Item ${l.item_id} is not part of this sales order` })
      return
    }
    if (!(l.qty_to_dispatch > 0)) {
      res.status(400).json({ error: 'Qty to dispatch must be greater than 0' })
      return
    }
    if (l.qty_to_dispatch > base.qty_remaining + 0.0005) {
      res.status(400).json({ error: `Qty to dispatch exceeds remaining qty for item ${l.item_id}` })
      return
    }
    if (l.qty_to_dispatch > base.qty_in_stock + 0.0005) {
      res.status(400).json({ error: `Qty to dispatch exceeds stock for item ${l.item_id}` })
      return
    }
  }

  const supabase = getSupabaseAdmin()
  const generatedByName =
    `${req.appUser.firstName ?? ''} ${req.appUser.lastName ?? ''}`.trim() || req.appUser.email
  const so = detail.data.sales_order
  const sequenceBase = String(so.sequence_base ?? '').trim()
  if (!sequenceBase) {
    res.status(400).json({ error: 'Sales order is missing sequence_base; cannot assign dispatch order number.' })
    return
  }
  const sub = await nextSequence(supabase, orgId, `do:${sequenceBase}`)
  const doNumber = dispatchOrderNumber(sequenceBase, sub)

  const { data: header, error: hErr } = await supabase
    .from('dispatch_orders')
    .insert(
      withOrgId(orgId, {
        do_number: doNumber,
        sequence_base: sequenceBase,
        sub_index: sub,
        sales_order_id: so.id,
        sales_order_number: so.order_number,
        sales_order_status: so.status,
        customer_id: (so.customer as { id?: string | null } | null)?.id ?? null,
        customer_name: (so.customer as { name?: string | null } | null)?.name ?? null,
        order_date: so.order_date ?? null,
        status: 'awaiting_invoice',
        generated_by: req.appUser.id,
        generated_by_name: generatedByName,
      }),
    )
    .select('*')
    .single()
  if (hErr || !header) {
    res.status(500).json({ error: hErr?.message ?? 'Failed to create dispatch order' })
    return
  }

  const insertLines = parsed.data.lines.map((l) => {
    const base = lineByItem.get(l.item_id)!
    return {
      dispatch_order_id: header.id,
      sales_order_line_id: base.sales_order_line_id,
      item_id: l.item_id,
      item_sku: base.item_sku,
      item_name: base.item_name,
      qty_ordered: base.qty_ordered,
      qty_shipped: base.qty_shipped,
      qty_in_stock: base.qty_in_stock,
      qty_to_dispatch: l.qty_to_dispatch,
      unit_price: l.unit_price,
    }
  })
  const { error: lErr } = await supabase.from('dispatch_order_lines').insert(
    insertLines.map((l) => withOrgId(orgId, l)),
  )
  if (lErr) {
    await supabase.from('dispatch_orders').delete().eq('organization_id', orgId).eq('id', header.id)
    res.status(500).json({ error: lErr.message })
    return
  }

  res.status(201).json({ data: { id: header.id } })
})

dispatchRouter.get('/orders', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const status = typeof req.query.status === 'string' ? req.query.status : undefined
  let q = supabase
    .from('dispatch_orders')
    .select('*, dispatch_order_lines(*), sales_orders(id, order_number, status)').eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (status) q = q.eq('status', status)
  const { data, error } = await q
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data: data ?? [] })
})

dispatchRouter.get('/orders/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('dispatch_orders')
    .select('*, dispatch_order_lines(*), sales_orders(*), customers(*)').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Dispatch order not found' })
    return
  }
  res.json({ data })
})

dispatchRouter.get('/orders/:id/sales-invoice-precheck', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data: dispatchOrder, error } = await supabase
    .from('dispatch_orders')
    .select('id, sales_order_id').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!dispatchOrder) {
    res.status(404).json({ error: 'Dispatch order not found' })
    return
  }
  const { data: active, error: activeErr } = await supabase
    .from('dispatch_sales_invoices')
    .select('id, invoice_number').eq('organization_id', orgId)
    .eq('sales_order_id', dispatchOrder.sales_order_id)
    .eq('dispatch_order_id', dispatchOrder.id)
    .eq('status', 'active')
    .maybeSingle()
  if (activeErr) {
    res.status(500).json({ error: activeErr.message })
    return
  }
  res.json({
    data: {
      can_generate: !active,
      existing_invoice: active ?? null,
    },
  })
})

dispatchRouter.get('/orders/:id/proforma-pdf', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data: dispatchOrder, error } = await supabase
    .from('dispatch_orders')
    .select('*, dispatch_order_lines(*), customers(*)').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!dispatchOrder) {
    res.status(404).json({ error: 'Dispatch order not found' })
    return
  }

  const q = req.query
  let documentDate = new Date()
  let validUntil = new Date()
  if (typeof q.documentDate === 'string' && q.documentDate) {
    const d = new Date(q.documentDate)
    if (!Number.isNaN(d.getTime())) documentDate = d
  }
  if (typeof q.validUntil === 'string' && q.validUntil) {
    const d = new Date(q.validUntil)
    if (!Number.isNaN(d.getTime())) validUntil = d
  } else {
    validUntil = new Date(documentDate)
    validUntil.setDate(validUntil.getDate() + 15)
  }

  const customer = dispatchOrder.customers as {
    name?: string
    billing_address?: string | null
    gst_number?: string | null
    phone?: string | null
  } | null
  const linesRaw = (dispatchOrder.dispatch_order_lines as Array<Record<string, unknown>> | null) ?? []
  const proformaLines = linesRaw.map((line) => ({
    sku: (line.item_sku as string | null) ?? '—',
    name: (line.item_name as string | null) ?? '—',
    hsn: null,
    uom: null,
    quantity: Number(line.qty_to_dispatch ?? 0),
    unit_price: Number(line.unit_price ?? 0),
    line_total: Number(line.qty_to_dispatch ?? 0) * Number(line.unit_price ?? 0),
  }))

  try {
    const company = await resolveProformaCompany(supabase)
    const html = buildProformaInvoiceHtml({
      salesOrderNumber: (dispatchOrder.do_number as string | null) ?? (dispatchOrder.id as string),
      documentDate,
      validUntil,
      customerName: customer?.name ?? (dispatchOrder.customer_name as string | null) ?? '—',
      billingAddress: customer?.billing_address ?? null,
      gstNumber: customer?.gst_number ?? null,
      phone: customer?.phone ?? null,
      lines: proformaLines,
      company,
    })
    const pdf = await htmlToPdfBuffer(html)
    const safeName = String((dispatchOrder.do_number as string | null) ?? dispatchOrder.id).replace(/[^\w.-]+/g, '_')
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="PI-${safeName}.pdf"`)
    res.send(pdf)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    res.status(500).json({
      error: 'PDF generation failed',
      details: msg,
      hint:
        'Install Chromium dependencies for Puppeteer, or set PUPPETEER_EXECUTABLE_PATH to a Chrome binary.',
    })
  }
})

dispatchRouter.post('/orders/:id/approve', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data: dispatchOrder, error } = await supabase
    .from('dispatch_orders')
    .select('id, status').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!dispatchOrder) {
    res.status(404).json({ error: 'Dispatch order not found' })
    return
  }
  if (dispatchOrder.status !== 'awaiting_approval') {
    res.status(400).json({ error: 'Only dispatch orders awaiting approval can be approved' })
    return
  }

  const { data: updated, error: upErr } = await supabase
    .from('dispatch_orders').update({ status: 'waiting_to_dispatch', updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', dispatchOrder.id)
    .select('*')
    .single()
  if (upErr) {
    res.status(500).json({ error: upErr.message })
    return
  }

  res.json({ data: updated })
})

dispatchRouter.post('/orders/:id/reject', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: dispatchOrder, error } = await supabase
    .from('dispatch_orders')
    .select('id, status, sales_order_id').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!dispatchOrder) {
    res.status(404).json({ error: 'Dispatch order not found' })
    return
  }
  if (dispatchOrder.status !== 'awaiting_approval') {
    res.status(400).json({ error: 'Only dispatch orders awaiting approval can be rejected' })
    return
  }

  await supabase
    .from('dispatch_sales_invoices').update({ status: 'cancelled', updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('dispatch_order_id', dispatchOrder.id)
    .eq('sales_order_id', dispatchOrder.sales_order_id)
    .eq('status', 'active')

  const { data: updated, error: upErr } = await supabase
    .from('dispatch_orders').update({
      status: 'rejected_by_admin',
      rejected_by_name:
        `${req.appUser.firstName ?? ''} ${req.appUser.lastName ?? ''}`.trim() || req.appUser.email,
      updated_at: new Date().toISOString(),
    })
    .eq('id', dispatchOrder.id)
    .select('*')
    .single()
  if (upErr) {
    res.status(500).json({ error: upErr.message })
    return
  }

  res.json({ data: updated })
})

dispatchRouter.post('/orders/:id/dispatch', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: dispatchOrder, error } = await supabase
    .from('dispatch_orders')
    .select('*, dispatch_order_lines(*)').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!dispatchOrder) {
    res.status(404).json({ error: 'Dispatch order not found' })
    return
  }
  if (dispatchOrder.status !== 'waiting_to_dispatch') {
    res.status(400).json({ error: 'Only orders in waiting_to_dispatch can be dispatched' })
    return
  }

  const { data: activeInvoice, error: invErr } = await supabase
    .from('dispatch_sales_invoices')
    .select('id, invoice_number').eq('organization_id', orgId)
    .eq('dispatch_order_id', dispatchOrder.id)
    .eq('sales_order_id', dispatchOrder.sales_order_id)
    .eq('status', 'active')
    .maybeSingle()
  if (invErr) {
    res.status(500).json({ error: invErr.message })
    return
  }
  if (!activeInvoice) {
    res.status(409).json({ error: 'No active sales invoice found. Generate and approve a sales invoice before dispatch.' })
    return
  }

  const sequenceBase = String(dispatchOrder.sequence_base ?? '').trim()
  if (!sequenceBase) {
    res.status(400).json({ error: 'Dispatch order sequence base not found' })
    return
  }
  const sub = await nextSequence(supabase, orgId, `se:${sequenceBase}`)
  const seNumber = stockEntryNumber(sequenceBase, sub)
  const lines = (dispatchOrder.dispatch_order_lines as Array<Record<string, unknown>> | null) ?? []
  if (!lines.length) {
    res.status(400).json({ error: 'No dispatch lines found' })
    return
  }

  const { data: workOrders } = await supabase
    .from('work_orders')
    .select('id, sales_order_line_id').eq('organization_id', orgId)
    .eq('sales_order_id', dispatchOrder.sales_order_id)
    .order('created_at', { ascending: true })
  const firstWorkOrderId = (workOrders?.[0]?.id as string | undefined) ?? null

  const { data: se, error: seErr } = await supabase
    .from('stock_entries')
    .insert(
      withOrgId(orgId, {
        se_number: seNumber,
        work_order_id: firstWorkOrderId,
        dispatch_sales_invoice_id: activeInvoice.id,
        purpose: 'dispatch_sales',
        sequence_base: sequenceBase,
        sub_index: sub,
        store_employee_name:
          `${req.appUser.firstName ?? ''} ${req.appUser.lastName ?? ''}`.trim() || req.appUser.email,
        notes: `Dispatch order ${dispatchOrder.do_number ?? dispatchOrder.id} sent`,
        created_by: req.appUser.id,
      }),
    )
    .select('*')
    .single()
  if (seErr || !se) {
    res.status(500).json({ error: seErr?.message ?? 'Failed to create stock entry' })
    return
  }

  const { error: liErr } = await supabase.from('stock_entry_lines').insert(
    lines.map((l) =>
      withOrgId(orgId, {
        stock_entry_id: se.id,
        item_id: String(l.item_id),
        quantity: Number(l.qty_to_dispatch ?? 0),
        direction: 'out' as const,
      }),
    ),
  )
  if (liErr) {
    res.status(500).json({ error: liErr.message })
    return
  }

  await supabase
    .from('dispatch_sales_invoices').update({ stock_issue_entry_id: se.id, updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', activeInvoice.id)

  for (const l of lines) {
    let qtyToAllocate = Number(l.qty_to_dispatch ?? 0)
    if (!(qtyToAllocate > 0)) continue
    const itemId = String(l.item_id)
    const soLineId = String(l.sales_order_line_id ?? '')
    if (!soLineId) continue

    const matchingWorkOrders = (workOrders ?? []).filter((w) => String(w.sales_order_line_id ?? '') === soLineId)
    const workOrderIds = [...new Set(matchingWorkOrders.map((w) => String(w.id ?? '')).filter(Boolean))]
    if (!workOrderIds.length) continue

    const { data: woLines, error: woLinesErr } = await supabase
      .from('work_order_lines')
      .select('id, qty_shipped').eq('organization_id', orgId)
      .in('work_order_id', workOrderIds)
      .eq('item_id', itemId)
    if (woLinesErr) {
      res.status(500).json({ error: woLinesErr.message })
      return
    }

    for (const wl of woLines ?? []) {
      if (!(qtyToAllocate > 0)) break
      const nextQtyShipped = Number(wl.qty_shipped ?? 0) + qtyToAllocate
      const { error: upWlErr } = await supabase
        .from('work_order_lines').update({ qty_shipped: nextQtyShipped }).eq('organization_id', orgId).eq('id', wl.id)
      if (upWlErr) {
        res.status(500).json({ error: upWlErr.message })
        return
      }
      qtyToAllocate = 0
    }
  }

  const { data: updated, error: upErr } = await supabase
    .from('dispatch_orders').update({ status: 'sent', updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', dispatchOrder.id)
    .select('*')
    .single()
  if (upErr) {
    res.status(500).json({ error: upErr.message })
    return
  }

  res.json({ data: { dispatch_order: updated, stock_entry_id: se.id } })
})

dispatchRouter.post('/orders/:id/sales-invoice-pdf', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const parsed = generateSalesInvoiceSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data: dispatchOrder, error } = await supabase
    .from('dispatch_orders')
    .select('*, dispatch_order_lines(*), customers(*)').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!dispatchOrder) {
    res.status(404).json({ error: 'Dispatch order not found' })
    return
  }

  const pickedByLineId = new Map(parsed.data.lines.map((line) => [line.dispatch_order_line_id, line.unit_price]))
  const rawLines = (dispatchOrder.dispatch_order_lines as Array<Record<string, unknown>> | null) ?? []
  const selectedLines = rawLines.filter((line) => pickedByLineId.has(String(line.id)))
  if (!selectedLines.length) {
    res.status(400).json({ error: 'No matching dispatch lines selected' })
    return
  }

  const itemIds = [...new Set(selectedLines.map((line) => String(line.item_id ?? '')).filter(Boolean))]
  const { data: itemRows, error: itemErr } = itemIds.length
    ? await supabase.from('items').select('id, hsn, uom').eq('organization_id', orgId).in('id', itemIds)
    : { data: [], error: null }
  if (itemErr) {
    res.status(500).json({ error: itemErr.message })
    return
  }
  const itemMap = new Map((itemRows ?? []).map((it) => [String(it.id), it]))

  const customer = dispatchOrder.customers as {
    name?: string | null
    billing_address?: string | null
    shipping_address?: string | null
    gst_number?: string | null
    pan_number?: string | null
    phone?: string | null
    state?: string | null
  } | null

  const docDate = dispatchOrder.created_at ? new Date(String(dispatchOrder.created_at)) : new Date()
  const lines = selectedLines.map((line) => {
    const lineId = String(line.id)
    const editedPrice = Number(pickedByLineId.get(lineId) ?? line.unit_price ?? 0)
    const qty = Number(line.qty_to_dispatch ?? 0)
    const item = itemMap.get(String(line.item_id ?? ''))
    return {
      sku: String(line.item_sku ?? '—'),
      name: String(line.item_name ?? '—'),
      hsn: (item?.hsn as string | null) ?? null,
      uom: (item?.uom as string | null) ?? null,
      quantity: qty,
      mrp: editedPrice,
      unitPrice: editedPrice,
      lineTotal: Math.round(qty * editedPrice * 100) / 100,
    }
  })

  try {
    const html = buildSalesInvoiceHtml({
      invoiceNumber: String(dispatchOrder.do_number ?? dispatchOrder.id),
      documentDate: docDate,
      customerName: customer?.name ?? String(dispatchOrder.customer_name ?? '—'),
      billingAddress: customer?.billing_address ?? null,
      shippingAddress: customer?.shipping_address ?? null,
      gstNumber: customer?.gst_number ?? null,
      panNumber: customer?.pan_number ?? null,
      phone: customer?.phone ?? null,
      poNo: null,
      poDate: null,
      placeOfSupply: customer?.state ?? null,
      lines,
    })
    const pdf = await htmlToPdfBuffer(html)
    const safeName = String(dispatchOrder.do_number ?? dispatchOrder.id).replace(/[^\w.-]+/g, '_')
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="INV-${safeName}.pdf"`)
    res.send(pdf)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    res.status(500).json({
      error: 'PDF generation failed',
      details: msg,
      hint:
        'Install Chromium dependencies for Puppeteer, or set PUPPETEER_EXECUTABLE_PATH to a Chrome binary.',
    })
  }
})
