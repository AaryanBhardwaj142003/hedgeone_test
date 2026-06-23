import { Router } from 'express'
import { z } from 'zod'
import { buildSalesInvoiceHtml } from '../lib/sales-invoice-html.js'
import { dispatchSalesInvoiceNumber, nextSequence, stockEntryNumber } from '../lib/numbers.js'
import { htmlToPdfBuffer } from '../lib/render-proforma-pdf.js'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const dispatchSalesInvoicesRouter = Router()

const createSchema = z.object({
  dispatch_order_id: z.string().uuid(),
  lines: z
    .array(
      z.object({
        dispatch_order_line_id: z.string().uuid(),
        unit_price: z.coerce.number().nonnegative(),
      }),
    )
    .min(1),
  terms_profile_id: z.string().uuid(),
  bank_profile_id: z.string().uuid(),
  company_profile_id: z.string().uuid(),
})

const cancelSchema = z.object({
  reason: z.string().trim().min(3, 'Cancellation reason is required'),
})

const regenerateSchema = z.object({
  terms_profile_id: z.string().uuid(),
  bank_profile_id: z.string().uuid(),
  company_profile_id: z.string().uuid(),
  lines: z
    .array(
      z.object({
        item_id: z.string().uuid(),
        quantity: z.coerce.number().positive(),
        unit_price: z.coerce.number().nonnegative(),
      }),
    )
    .min(1),
})

dispatchSalesInvoicesRouter.get('/', requireRole('admin', 'accountant', 'sales', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  let q = supabase
    .from('dispatch_sales_invoices')
    .select('*, sales_orders(order_number, po_number), dispatch_orders(do_number, customer_name), dispatch_sales_invoice_lines(*)').eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (typeof req.query.sales_order_id === 'string' && req.query.sales_order_id) {
    q = q.eq('sales_order_id', req.query.sales_order_id)
  }
  if (typeof req.query.dispatch_order_id === 'string' && req.query.dispatch_order_id) {
    q = q.eq('dispatch_order_id', req.query.dispatch_order_id)
  }
  const { data, error } = await q
  if (error) return res.status(500).json({ error: error.message })
  res.json({ data: data ?? [] })
})

dispatchSalesInvoicesRouter.post('/', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) return res.status(401).json({ error: 'Unauthorized' })
  const parsed = createSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })

  const supabase = getSupabaseAdmin()
  const { data: dispatchOrder, error: dErr } = await supabase
    .from('dispatch_orders')
    .select('*, dispatch_order_lines(*), customers(*), sales_orders(sequence_base)').eq('organization_id', orgId)
    .eq('id', parsed.data.dispatch_order_id)
    .maybeSingle()
  if (dErr) return res.status(500).json({ error: dErr.message })
  if (!dispatchOrder) return res.status(404).json({ error: 'Dispatch order not found' })

  const salesOrderId = String(dispatchOrder.sales_order_id)
  const dispatchOrderId = String(dispatchOrder.id)
  const { data: activeExisting, error: exErr } = await supabase
    .from('dispatch_sales_invoices')
    .select('id, invoice_number').eq('organization_id', orgId)
    .eq('sales_order_id', salesOrderId)
    .eq('dispatch_order_id', dispatchOrderId)
    .eq('status', 'active')
    .maybeSingle()
  if (exErr) return res.status(500).json({ error: exErr.message })
  if (activeExisting) {
    return res.status(409).json({
      error: `Active invoice already exists for this Sales Order + Dispatch Order (${activeExisting.invoice_number})`,
    })
  }

  const profileIds = [parsed.data.terms_profile_id, parsed.data.bank_profile_id, parsed.data.company_profile_id]
  const { data: profiles, error: pErr } = await supabase
    .from('invoice_settings_profiles')
    .select('*').eq('organization_id', orgId)
    .in('id', profileIds)
  if (pErr) return res.status(500).json({ error: pErr.message })
  const profileMap = new Map((profiles ?? []).map((p) => [String(p.id), p]))
  const termsProfile = profileMap.get(parsed.data.terms_profile_id)
  const bankProfile = profileMap.get(parsed.data.bank_profile_id)
  const companyProfile = profileMap.get(parsed.data.company_profile_id)
  if (!termsProfile || !bankProfile || !companyProfile) {
    return res.status(400).json({ error: 'One or more selected settings profiles were not found' })
  }
  if (termsProfile.setting_type !== 'terms' || bankProfile.setting_type !== 'bank' || companyProfile.setting_type !== 'company') {
    return res.status(400).json({ error: 'Selected settings profiles do not match required types' })
  }

  const selectedPriceByLine = new Map(parsed.data.lines.map((l) => [l.dispatch_order_line_id, l.unit_price]))
  const rawLines = (dispatchOrder.dispatch_order_lines as Array<Record<string, unknown>> | null) ?? []
  const selectedLines = rawLines.filter((line) => selectedPriceByLine.has(String(line.id)))
  if (!selectedLines.length) return res.status(400).json({ error: 'No matching dispatch lines selected' })

  const soNumber = String(dispatchOrder.sales_order_number ?? '')
  const sequenceBase = soNumber.startsWith('SL-') ? soNumber.slice(3) : String(dispatchOrder.sequence_base ?? '')
  if (!sequenceBase) return res.status(400).json({ error: 'Sales order sequence base not found for invoice numbering' })
  const sub = await nextSequence(supabase, orgId, `jll-inv:${sequenceBase}`)
  const invoiceNumber = dispatchSalesInvoiceNumber(sequenceBase, sub)

  const itemIds = [...new Set(selectedLines.map((line) => String(line.item_id ?? '')).filter(Boolean))]
  const { data: itemRows, error: itemErr } = itemIds.length
    ? await supabase.from('items').select('id, hsn, uom').eq('organization_id', orgId).in('id', itemIds)
    : { data: [], error: null }
  if (itemErr) return res.status(500).json({ error: itemErr.message })
  const itemMap = new Map((itemRows ?? []).map((it) => [String(it.id), it]))

  const linesForInsert = selectedLines.map((line) => {
    const lineId = String(line.id)
    const price = Number(selectedPriceByLine.get(lineId) ?? line.unit_price ?? 0)
    const qty = Number(line.qty_to_dispatch ?? 0)
    const item = itemMap.get(String(line.item_id ?? ''))
    return {
      dispatch_order_line_id: lineId,
      item_id: String(line.item_id),
      item_sku: String(line.item_sku ?? ''),
      item_name: String(line.item_name ?? ''),
      hsn: (item?.hsn as string | null) ?? null,
      uom: (item?.uom as string | null) ?? null,
      quantity: qty,
      mrp: price,
      unit_price: price,
      line_total: Math.round(qty * price * 100) / 100,
    }
  })
  const totalAmount = linesForInsert.reduce((s, l) => s + Number(l.line_total || 0), 0)

  const companyData = (companyProfile.data as Record<string, unknown>) ?? {}
  const bankData = (bankProfile.data as Record<string, unknown>) ?? {}
  const termsData = (termsProfile.data as Record<string, unknown>) ?? {}

  const generatedByName =
    `${req.appUser.firstName ?? ''} ${req.appUser.lastName ?? ''}`.trim() || req.appUser.email

  const { data: header, error: hErr } = await supabase
    .from('dispatch_sales_invoices')
    .insert(withOrgId(orgId, {
      invoice_number: invoiceNumber,
      sales_order_id: salesOrderId,
      dispatch_order_id: dispatchOrderId,
      customer_id: dispatchOrder.customer_id ?? null,
      status: 'active',
      terms_profile_id: termsProfile.id,
      bank_profile_id: bankProfile.id,
      company_profile_id: companyProfile.id,
      terms_text: String(termsData.text ?? ''),
      bank_data: bankData,
      company_data: companyData,
      total_amount: totalAmount,
      created_by: req.appUser.id,
      generated_by_name: generatedByName,
      updated_at: new Date().toISOString(),
    }))
    .select('*')
    .single()
  if (hErr || !header) return res.status(500).json({ error: hErr?.message ?? 'Failed to create sales invoice' })

  const { error: lineErr } = await supabase.from('dispatch_sales_invoice_lines').insert(
    linesForInsert.map((line) =>
      withOrgId(orgId, {
        dispatch_sales_invoice_id: header.id,
        ...line,
      }),
    ),
  )
  if (lineErr) return res.status(500).json({ error: lineErr.message })

  const dispatchOrderStatus = String(dispatchOrder.status ?? '')
  if (dispatchOrderStatus === 'sent') {
    const sequenceBase = String(dispatchOrder.sequence_base ?? dispatchOrder.sales_orders?.sequence_base ?? '').trim()
    if (!sequenceBase) {
      return res.status(400).json({ error: 'Dispatch order sequence base not found; cannot post stock movement' })
    }
    const sub = await nextSequence(supabase, orgId, `se:${sequenceBase}`)
    const seNumber = stockEntryNumber(sequenceBase, sub)
    const { data: se, error: seErr } = await supabase
      .from('stock_entries')
      .insert(withOrgId(orgId, {
        se_number: seNumber,
        work_order_id: null,
        dispatch_sales_invoice_id: header.id,
        purpose: 'dispatch_sales',
        sequence_base: sequenceBase,
        sub_index: sub,
        store_employee_name: generatedByName,
        notes: `Replacement dispatch stock debit for invoice ${invoiceNumber}`,
        created_by: req.appUser.id,
      }))
      .select('id')
      .single()
    if (seErr || !se) return res.status(500).json({ error: seErr?.message ?? 'Failed to create stock entry' })

    const { error: seLinesErr } = await supabase.from('stock_entry_lines').insert(
      linesForInsert.map((line) =>
        withOrgId(orgId, {
          stock_entry_id: se.id,
          item_id: line.item_id,
          quantity: Number(line.quantity ?? 0),
          direction: 'out' as const,
        }),
      ),
    )
    if (seLinesErr) return res.status(500).json({ error: seLinesErr.message })

    await supabase
      .from('dispatch_sales_invoices').update({ stock_issue_entry_id: se.id, updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', header.id)
  } else {
    await supabase
      .from('dispatch_orders').update({ status: 'awaiting_approval', updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', dispatchOrderId)
  }

  res.status(201).json({ data: { id: header.id, invoice_number: invoiceNumber } })
})

dispatchSalesInvoicesRouter.get('/:id', requireRole('admin', 'accountant', 'sales', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('dispatch_sales_invoices')
    .select('*, sales_orders(order_number, po_number), dispatch_sales_invoice_lines(*), dispatch_orders(*, customers(*))').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) return res.status(500).json({ error: error.message })
  if (!data) return res.status(404).json({ error: 'Sales invoice not found' })
  res.json({ data })
})

dispatchSalesInvoicesRouter.get('/:id/pdf', requireRole('admin', 'accountant', 'sales', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data: inv, error } = await supabase
    .from('dispatch_sales_invoices')
    .select('*, dispatch_orders(*, customers(*)), dispatch_sales_invoice_lines(*)').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) return res.status(500).json({ error: error.message })
  if (!inv) return res.status(404).json({ error: 'Sales invoice not found' })

  const dispatchOrder = inv.dispatch_orders as Record<string, unknown> | null
  const customer = (dispatchOrder?.customers as Record<string, unknown> | null) ?? null
  const lines = (inv.dispatch_sales_invoice_lines as Array<Record<string, unknown>> | null) ?? []
  const docDate = inv.created_at ? new Date(String(inv.created_at)) : new Date()
  const companyData = (inv.company_data as Record<string, unknown> | null) ?? {}
  const bankData = (inv.bank_data as Record<string, unknown> | null) ?? {}

  try {
    const html = buildSalesInvoiceHtml({
      invoiceNumber: String(inv.invoice_number),
      documentDate: docDate,
      customerName: String(customer?.name ?? dispatchOrder?.customer_name ?? '—'),
      billingAddress: (customer?.billing_address as string | null) ?? null,
      shippingAddress: (customer?.shipping_address as string | null) ?? null,
      gstNumber: (customer?.gst_number as string | null) ?? null,
      panNumber: (customer?.pan_number as string | null) ?? null,
      phone: (customer?.phone as string | null) ?? null,
      poNo: null,
      poDate: null,
      placeOfSupply: (customer?.state as string | null) ?? null,
      termsText: String(inv.terms_text ?? ''),
      companyData: {
        name: (companyData.name as string | null) ?? null,
        address: (companyData.address as string | null) ?? null,
        gstin: (companyData.gstin as string | null) ?? null,
        pan: (companyData.pan as string | null) ?? null,
        cin: (companyData.cin as string | null) ?? null,
        tel: (companyData.tel as string | null) ?? null,
        email: (companyData.email as string | null) ?? null,
      },
      bankData: {
        account_name: (bankData.account_name as string | null) ?? null,
        bank_branch: (bankData.bank_branch as string | null) ?? null,
        account_number: (bankData.account_number as string | null) ?? null,
        ifsc_code: (bankData.ifsc_code as string | null) ?? null,
      },
      lines: lines.map((line) => ({
        sku: String(line.item_sku ?? ''),
        name: String(line.item_name ?? ''),
        hsn: (line.hsn as string | null) ?? null,
        uom: (line.uom as string | null) ?? null,
        quantity: Number(line.quantity ?? 0),
        mrp: Number(line.mrp ?? 0),
        unitPrice: Number(line.unit_price ?? 0),
        lineTotal: Number(line.line_total ?? 0),
      })),
    })
    const pdf = await htmlToPdfBuffer(html)
    const safeName = String(inv.invoice_number).replace(/[^\w.-]+/g, '_')
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.pdf"`)
    res.send(pdf)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    res.status(500).json({ error: 'PDF generation failed', details: msg })
  }
})

dispatchSalesInvoicesRouter.post('/:id/cancel', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) return res.status(401).json({ error: 'Unauthorized' })
  const parsed = cancelSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })
  const supabase = getSupabaseAdmin()
  const { data: inv, error } = await supabase
    .from('dispatch_sales_invoices')
    .select('id, status, invoice_number, dispatch_order_id, sales_order_id, stock_issue_entry_id').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) return res.status(500).json({ error: error.message })
  if (!inv) return res.status(404).json({ error: 'Sales invoice not found' })
  if (inv.status === 'cancelled') return res.status(400).json({ error: 'Sales invoice already cancelled' })

  const { data: dispatchOrder, error: doErr } = await supabase
    .from('dispatch_orders')
    .select('id, status, sequence_base, do_number').eq('organization_id', orgId)
    .eq('id', inv.dispatch_order_id)
    .maybeSingle()
  if (doErr) return res.status(500).json({ error: doErr.message })
  if (!dispatchOrder) return res.status(404).json({ error: 'Dispatch order not found for this invoice' })

  const cancelledByName =
    `${req.appUser.firstName ?? ''} ${req.appUser.lastName ?? ''}`.trim() || req.appUser.email
  const cancelledAt = new Date().toISOString()
  let cancellationStockEntryId: string | null = null

  if (dispatchOrder.status === 'sent') {
    const sequenceBase = String(dispatchOrder.sequence_base ?? '').trim()
    if (!sequenceBase) return res.status(400).json({ error: 'Dispatch order sequence base not found' })
    const { data: lines, error: linesErr } = await supabase
      .from('dispatch_sales_invoice_lines')
      .select('item_id, quantity').eq('organization_id', orgId)
      .eq('dispatch_sales_invoice_id', inv.id)
    if (linesErr) return res.status(500).json({ error: linesErr.message })

    const sub = await nextSequence(supabase, orgId, `se:${sequenceBase}`)
    const seNumber = stockEntryNumber(sequenceBase, sub)
    const { data: se, error: seErr } = await supabase
      .from('stock_entries')
      .insert(withOrgId(orgId, {
        se_number: seNumber,
        work_order_id: null,
        dispatch_sales_invoice_id: inv.id,
        purpose: 'dispatch_sales',
        sequence_base: sequenceBase,
        sub_index: sub,
        store_employee_name: cancelledByName,
        notes: `Invoice cancellation stock reversal for ${inv.invoice_number}`,
        created_by: req.appUser.id,
      }))
      .select('id')
      .single()
    if (seErr || !se) return res.status(500).json({ error: seErr?.message ?? 'Failed to create stock reversal entry' })

    const { error: seLinesErr } = await supabase.from('stock_entry_lines').insert(
      (lines ?? []).map((line) =>
        withOrgId(orgId, {
          stock_entry_id: se.id,
          item_id: String(line.item_id),
          quantity: Number(line.quantity ?? 0),
          direction: 'in' as const,
        }),
      ),
    )
    if (seLinesErr) return res.status(500).json({ error: seLinesErr.message })
    cancellationStockEntryId = String(se.id)
  }

  const { data: updated, error: upErr } = await supabase
    .from('dispatch_sales_invoices').update({
      status: 'cancelled',
      cancelled_at: cancelledAt,
      cancelled_by: req.appUser.id,
      cancelled_by_name: cancelledByName,
      cancellation_reason: parsed.data.reason,
      cancellation_stock_entry_id: cancellationStockEntryId,
      updated_at: cancelledAt,
    }).eq('organization_id', orgId).eq('id', inv.id)
    .select('*')
    .single()
  if (upErr) return res.status(500).json({ error: upErr.message })

  const { data: active } = await supabase
    .from('dispatch_sales_invoices')
    .select('id').eq('organization_id', orgId)
    .eq('sales_order_id', inv.sales_order_id)
    .eq('dispatch_order_id', inv.dispatch_order_id)
    .eq('status', 'active')
    .maybeSingle()
  if (!active && dispatchOrder.status !== 'sent') {
    await supabase
      .from('dispatch_orders').update({ status: 'awaiting_invoice', updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', inv.dispatch_order_id)
  }

  res.json({ data: updated })
})

dispatchSalesInvoicesRouter.post('/:id/regenerate', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) return res.status(401).json({ error: 'Unauthorized' })
  const parsed = regenerateSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })
  const supabase = getSupabaseAdmin()
  const { data: cancelledInvoice, error: invErr } = await supabase
    .from('dispatch_sales_invoices')
    .select('*').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (invErr) return res.status(500).json({ error: invErr.message })
  if (!cancelledInvoice) return res.status(404).json({ error: 'Sales invoice not found' })
  if (cancelledInvoice.status !== 'cancelled') {
    return res.status(400).json({ error: 'Only cancelled invoices can be regenerated' })
  }

  const { data: previousRegenerated, error: prevErr } = await supabase
    .from('dispatch_sales_invoices')
    .select('id, invoice_number').eq('organization_id', orgId)
    .eq('regenerated_from_invoice_id', cancelledInvoice.id)
    .maybeSingle()
  if (prevErr) return res.status(500).json({ error: prevErr.message })
  if (previousRegenerated) {
    return res.status(409).json({
      error: `A replacement invoice is already generated from this cancelled invoice (${previousRegenerated.invoice_number}). Cancel that invoice to generate another one.`,
    })
  }

  const { data: dispatchOrder, error: doErr } = await supabase
    .from('dispatch_orders')
    .select('id, sales_order_id, status, sequence_base').eq('organization_id', orgId)
    .eq('id', cancelledInvoice.dispatch_order_id)
    .maybeSingle()
  if (doErr) return res.status(500).json({ error: doErr.message })
  if (!dispatchOrder) return res.status(404).json({ error: 'Dispatch order not found' })

  const { data: activeExisting, error: activeErr } = await supabase
    .from('dispatch_sales_invoices')
    .select('id, invoice_number').eq('organization_id', orgId)
    .eq('sales_order_id', cancelledInvoice.sales_order_id)
    .eq('dispatch_order_id', cancelledInvoice.dispatch_order_id)
    .eq('status', 'active')
    .maybeSingle()
  if (activeErr) return res.status(500).json({ error: activeErr.message })
  if (activeExisting) {
    return res.status(409).json({ error: `Active invoice already exists (${activeExisting.invoice_number})` })
  }

  const profileIds = [parsed.data.terms_profile_id, parsed.data.bank_profile_id, parsed.data.company_profile_id]
  const { data: profiles, error: pErr } = await supabase
    .from('invoice_settings_profiles')
    .select('*').eq('organization_id', orgId)
    .in('id', profileIds)
  if (pErr) return res.status(500).json({ error: pErr.message })
  const profileMap = new Map((profiles ?? []).map((p) => [String(p.id), p]))
  const termsProfile = profileMap.get(parsed.data.terms_profile_id)
  const bankProfile = profileMap.get(parsed.data.bank_profile_id)
  const companyProfile = profileMap.get(parsed.data.company_profile_id)
  if (!termsProfile || !bankProfile || !companyProfile) {
    return res.status(400).json({ error: 'One or more selected settings profiles were not found' })
  }
  if (termsProfile.setting_type !== 'terms' || bankProfile.setting_type !== 'bank' || companyProfile.setting_type !== 'company') {
    return res.status(400).json({ error: 'Selected settings profiles do not match required types' })
  }

  const { data: salesOrderLines, error: soLineErr } = await supabase
    .from('sales_order_lines')
    .select('id, item_id, quantity, unit_price').eq('organization_id', orgId)
    .eq('sales_order_id', cancelledInvoice.sales_order_id)
  if (soLineErr) return res.status(500).json({ error: soLineErr.message })
  const allowedQtyByItem = new Map<string, number>()
  for (const line of salesOrderLines ?? []) {
    const itemId = String(line.item_id)
    allowedQtyByItem.set(itemId, (allowedQtyByItem.get(itemId) ?? 0) + Number(line.quantity ?? 0))
  }

  const uniqueItemIds = [...new Set(parsed.data.lines.map((line) => line.item_id))]
  const { data: itemRows, error: itemErr } = uniqueItemIds.length
    ? await supabase.from('items').select('id, sku, name, hsn, uom').eq('organization_id', orgId).in('id', uniqueItemIds)
    : { data: [], error: null }
  if (itemErr) return res.status(500).json({ error: itemErr.message })
  const itemMap = new Map((itemRows ?? []).map((it) => [String(it.id), it]))

  const { data: balances, error: balErr } = uniqueItemIds.length
    ? await supabase.from('inventory_balances').select('item_id, qty_on_hand').eq('organization_id', orgId).in('item_id', uniqueItemIds)
    : { data: [], error: null }
  if (balErr) return res.status(500).json({ error: balErr.message })
  const stockByItem = new Map((balances ?? []).map((b) => [String(b.item_id), Number(b.qty_on_hand ?? 0)]))

  for (const line of parsed.data.lines) {
    const allowedQty = allowedQtyByItem.get(line.item_id) ?? 0
    if (!(allowedQty > 0)) {
      return res.status(400).json({ error: `Item ${line.item_id} does not belong to this sales order` })
    }
    if (line.quantity > allowedQty + 0.0005) {
      return res.status(400).json({ error: `Qty to ship exceeds sales order qty for item ${line.item_id}` })
    }
    const inStock = stockByItem.get(line.item_id) ?? 0
    if (line.quantity > inStock + 0.0005) {
      return res.status(400).json({ error: `Qty to ship exceeds stock for item ${line.item_id}` })
    }
    if (!itemMap.has(line.item_id)) {
      return res.status(400).json({ error: `Item ${line.item_id} was not found` })
    }
  }

  const lineInsert = parsed.data.lines.map((line) => {
    const item = itemMap.get(line.item_id)!
    return {
      dispatch_sales_invoice_id: '',
      dispatch_order_line_id: null,
      item_id: line.item_id,
      item_sku: (item.sku as string | null) ?? null,
      item_name: (item.name as string | null) ?? null,
      hsn: (item.hsn as string | null) ?? null,
      uom: (item.uom as string | null) ?? null,
      quantity: line.quantity,
      mrp: line.unit_price,
      unit_price: line.unit_price,
      line_total: Math.round(line.quantity * line.unit_price * 100) / 100,
    }
  })
  const totalAmount = lineInsert.reduce((sum, l) => sum + Number(l.line_total ?? 0), 0)

  const soNumber = String(dispatchOrder.sequence_base ?? '').trim()
  if (!soNumber) return res.status(400).json({ error: 'Dispatch order sequence base not found for invoice numbering' })
  const sub = await nextSequence(supabase, orgId, `jll-inv:${soNumber}`)
  const invoiceNumber = dispatchSalesInvoiceNumber(soNumber, sub)
  const generatedByName =
    `${req.appUser.firstName ?? ''} ${req.appUser.lastName ?? ''}`.trim() || req.appUser.email

  const { data: newInv, error: newInvErr } = await supabase
    .from('dispatch_sales_invoices')
    .insert(withOrgId(orgId, {
      invoice_number: invoiceNumber,
      sales_order_id: cancelledInvoice.sales_order_id,
      dispatch_order_id: cancelledInvoice.dispatch_order_id,
      customer_id: cancelledInvoice.customer_id ?? null,
      status: 'active',
      terms_profile_id: termsProfile.id,
      bank_profile_id: bankProfile.id,
      company_profile_id: companyProfile.id,
      terms_text: String(((termsProfile.data as Record<string, unknown>) ?? {}).text ?? ''),
      bank_data: (bankProfile.data as Record<string, unknown>) ?? {},
      company_data: (companyProfile.data as Record<string, unknown>) ?? {},
      total_amount: totalAmount,
      created_by: req.appUser.id,
      generated_by_name: generatedByName,
      regenerated_from_invoice_id: cancelledInvoice.id,
      updated_at: new Date().toISOString(),
    }))
    .select('*')
    .single()
  if (newInvErr || !newInv) return res.status(500).json({ error: newInvErr?.message ?? 'Failed to regenerate invoice' })

  const { error: lineErr } = await supabase.from('dispatch_sales_invoice_lines').insert(
    lineInsert.map((line) =>
      withOrgId(orgId, {
        ...line,
        dispatch_sales_invoice_id: newInv.id,
      }),
    ),
  )
  if (lineErr) return res.status(500).json({ error: lineErr.message })

  if (dispatchOrder.status === 'sent') {
    const sequenceBase = String(dispatchOrder.sequence_base ?? '').trim()
    if (!sequenceBase) return res.status(400).json({ error: 'Dispatch order sequence base not found' })
    const seSub = await nextSequence(supabase, orgId, `se:${sequenceBase}`)
    const seNumber = stockEntryNumber(sequenceBase, seSub)
    const { data: se, error: seErr } = await supabase
      .from('stock_entries')
      .insert(withOrgId(orgId, {
        se_number: seNumber,
        work_order_id: null,
        dispatch_sales_invoice_id: newInv.id,
        purpose: 'dispatch_sales',
        sequence_base: sequenceBase,
        sub_index: seSub,
        store_employee_name: generatedByName,
        notes: `Regenerated invoice stock debit for ${invoiceNumber}`,
        created_by: req.appUser.id,
      }))
      .select('id')
      .single()
    if (seErr || !se) return res.status(500).json({ error: seErr?.message ?? 'Failed to create stock entry' })

    const { error: seLineErr } = await supabase.from('stock_entry_lines').insert(
      lineInsert.map((line) =>
        withOrgId(orgId, {
          stock_entry_id: se.id,
          item_id: line.item_id,
          quantity: Number(line.quantity ?? 0),
          direction: 'out' as const,
        }),
      ),
    )
    if (seLineErr) return res.status(500).json({ error: seLineErr.message })

    await supabase
      .from('dispatch_sales_invoices').update({ stock_issue_entry_id: se.id, updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', newInv.id)
  } else {
    await supabase
      .from('dispatch_orders').update({ status: 'awaiting_approval', updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', dispatchOrder.id)
  }

  res.status(201).json({ data: { id: newInv.id, invoice_number: newInv.invoice_number } })
})
