import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { buildDebitNoteHtml } from '../lib/debit-note-html.js'
import { htmlToPdfBuffer } from '../lib/render-proforma-pdf.js'
import { debitNoteNumber, financialYearLabel, formatOrderBase, nextSequence, stockEntryNumber } from '../lib/numbers.js'
import { inrRupeesToWords } from '../lib/inr-words.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const debitNotesRouter = Router()

const HALF_GST_RATE = 0.025

const debitNoteSelect =
  '*, suppliers(*, supplier_contacts(phone)), purchase_orders(id, po_number), created_by_user:users!debit_notes_created_by_fkey(id, first_name, last_name, email), debit_note_lines(*, items(id, sku, name, hsn, uom)), debit_note_purchase_receipts(purchase_receipt_id, purchase_receipts(id, pr_number)), debit_note_purchase_invoices(purchase_invoice_id, purchase_invoices(id, pi_number))'

const createLineSchema = z.object({
  item_id: z.string().uuid().optional().nullable(),
  sku: z.string().optional().nullable(),
  item_name: z.string().trim().min(1),
  quantity: z.number().positive(),
  unit_price: z.number().nonnegative(),
  return_item: z.boolean().optional().default(false),
})

const createDebitNoteSchema = z.object({
  purchase_order_id: z.string().uuid().optional().nullable(),
  purchase_receipt_ids: z.array(z.string().uuid()).optional().default([]),
  purchase_invoice_ids: z.array(z.string().uuid()).optional().default([]),
  supplier_id: z.string().uuid(),
  debit_note_date: z.string().optional(),
  original_invoice_number: z.string().optional().nullable(),
  original_invoice_date: z.string().optional().nullable(),
  transport: z.string().optional().nullable(),
  vehicle_no: z.string().optional().nullable(),
  carton_count: z.string().optional().nullable(),
  eway_bill_number: z.string().optional().nullable(),
  lines: z.array(createLineSchema).min(1),
})

function deriveStateCode(gstNumber: string | null | undefined): string | null {
  const value = gstNumber?.trim() ?? ''
  if (value.length >= 2) return value.slice(0, 2)
  return null
}

async function loadDefaultCompanyData(supabase: ReturnType<typeof getSupabaseAdmin>, orgId: string) {
  const { data } = await supabase
    .from('invoice_settings_profiles')
    .select('data').eq('organization_id', orgId)
    .eq('setting_type', 'company')
    .eq('is_default', true)
    .maybeSingle()
  return (data?.data as Record<string, unknown> | null) ?? null
}

async function buildDebitNoteDocument(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  orgId: string,
  debitNoteId: string,
): Promise<string> {
  const { data, error } = await supabase.from('debit_notes').select(debitNoteSelect).eq('organization_id', orgId).eq('id', debitNoteId).maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) throw new Error('Debit note not found')

  const supplier = data.suppliers as {
    name?: string | null
    gst_address?: string | null
    address?: string | null
    gst_number?: string | null
    supplier_country?: string | null
    supplier_contacts?: Array<{ phone?: string | null }> | null
  } | null
  const companyData = await loadDefaultCompanyData(supabase, orgId)
  const lines = ((data.debit_note_lines ?? []) as Array<{
    item_name?: string | null
    quantity?: number | string | null
    uom?: string | null
    unit_price?: number | string | null
    line_total?: number | string | null
    hsn?: string | null
    sort_index?: number | null
    items?: { uom?: string | null } | null
  }>).sort((a, b) => Number(a.sort_index ?? 0) - Number(b.sort_index ?? 0))

  return buildDebitNoteHtml({
    dnNumber: String(data.dn_number ?? ''),
    debitNoteDate: new Date(String(data.debit_note_date ?? new Date().toISOString().slice(0, 10))),
    supplierName: supplier?.name ?? '—',
    supplierAddress: supplier?.gst_address ?? supplier?.address ?? null,
    supplierGstin: supplier?.gst_number ?? null,
    supplierState: supplier?.supplier_country ?? null,
    supplierStateCode: deriveStateCode(supplier?.gst_number),
    supplierMobile: supplier?.supplier_contacts?.[0]?.phone ?? null,
    originalInvoiceNumber: (data.original_invoice_number as string | null) ?? null,
    originalInvoiceDate: data.original_invoice_date ? String(data.original_invoice_date) : null,
    transport: (data.transport as string | null) ?? null,
    vehicleNo: (data.vehicle_no as string | null) ?? null,
    cartonCount: (data.carton_count as string | null) ?? null,
    ewayBillNumber: (data.eway_bill_number as string | null) ?? null,
    companyData: companyData
      ? {
          name: String(companyData.name ?? ''),
          address: String(companyData.address ?? ''),
          gstin: String(companyData.gstin ?? ''),
          pan: String(companyData.pan ?? ''),
          cin: String(companyData.cin ?? ''),
          tel: companyData.tel ? String(companyData.tel) : null,
          email: companyData.email ? String(companyData.email) : null,
        }
      : null,
    lines: lines.map((line) => ({
      itemName: String(line.item_name ?? '—'),
      quantity: Number(line.quantity ?? 0),
      uom: line.uom ?? line.items?.uom ?? 'Pcs.',
      unitPrice: Number(line.unit_price ?? 0),
      lineTotal: Number(line.line_total ?? 0),
      hsn: line.hsn ?? null,
    })),
    subtotal: Number(data.subtotal ?? 0),
    cgstAmount: Number(data.cgst_amount ?? 0),
    sgstAmount: Number(data.sgst_amount ?? 0),
    grandTotal: Number(data.grand_total ?? 0),
    roundedTotal: Number(data.rounded_total ?? 0),
    totalQty: Number(data.total_qty ?? 0),
    amountInWords: String(data.amount_in_words ?? ''),
  })
}

async function createDebitNoteStockEntry(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  orgId: string,
  debitNote: { id: string; dn_number?: string | null },
  lines: Array<{ item_id: string; quantity: number }>,
  actor: NonNullable<OrgAuthedRequest['appUser']>,
): Promise<string | null> {
  if (lines.length === 0) return null

  const year = new Date().getFullYear()
  const root = await nextSequence(supabase, orgId, `se:dn:${year}`)
  const sequenceBase = formatOrderBase(year, root)
  const sub = await nextSequence(supabase, orgId, `se:${sequenceBase}`)
  const actorName = `${actor.firstName ?? ''} ${actor.lastName ?? ''}`.trim() || actor.email

  const { data: stockEntry, error: stockEntryErr } = await supabase
    .from('stock_entries')
    .insert(withOrgId(orgId, {
      se_number: stockEntryNumber(sequenceBase, sub),
      debit_note_id: debitNote.id,
      purpose: 'debit_note_return',
      sequence_base: sequenceBase,
      sub_index: sub,
      store_employee_name: actorName,
      notes: `Return against debit note ${debitNote.dn_number ?? debitNote.id}`,
      created_by: actor.id,
    }))
    .select('id')
    .single()
  if (stockEntryErr || !stockEntry) {
    throw new Error(stockEntryErr?.message ?? 'Failed to create debit note stock entry')
  }

  const { error: stockLinesErr } = await supabase.from('stock_entry_lines').insert(
    lines.map((line) =>
      withOrgId(orgId, {
        stock_entry_id: stockEntry.id,
        item_id: line.item_id,
        quantity: line.quantity,
        direction: 'out' as const,
      }),
    ),
  )
  if (stockLinesErr) {
    await supabase.from('stock_entries').delete().eq('organization_id', orgId).eq('id', stockEntry.id)
    throw new Error(stockLinesErr.message)
  }

  return String(stockEntry.id)
}

debitNotesRouter.get('/', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  let query = supabase.from('debit_notes').select(debitNoteSelect).eq('organization_id', orgId).order('created_at', { ascending: false })

  const purchaseOrderId = typeof req.query.purchase_order_id === 'string' ? req.query.purchase_order_id : null
  const purchaseReceiptId = typeof req.query.purchase_receipt_id === 'string' ? req.query.purchase_receipt_id : null
  const purchaseInvoiceId = typeof req.query.purchase_invoice_id === 'string' ? req.query.purchase_invoice_id : null

  if (purchaseOrderId) query = query.eq('purchase_order_id', purchaseOrderId)
  if (purchaseReceiptId) {
    const { data: links, error: linksErr } = await supabase
      .from('debit_note_purchase_receipts')
      .select('debit_note_id').eq('organization_id', orgId)
      .eq('purchase_receipt_id', purchaseReceiptId)
    if (linksErr) {
      res.status(500).json({ error: linksErr.message })
      return
    }
    const ids = (links ?? []).map((row) => String(row.debit_note_id))
    query = ids.length > 0 ? query.in('id', ids) : query.eq('id', '00000000-0000-0000-0000-000000000000')
  }
  if (purchaseInvoiceId) {
    const { data: links, error: linksErr } = await supabase
      .from('debit_note_purchase_invoices')
      .select('debit_note_id').eq('organization_id', orgId)
      .eq('purchase_invoice_id', purchaseInvoiceId)
    if (linksErr) {
      res.status(500).json({ error: linksErr.message })
      return
    }
    const ids = (links ?? []).map((row) => String(row.debit_note_id))
    query = ids.length > 0 ? query.in('id', ids) : query.eq('id', '00000000-0000-0000-0000-000000000000')
  }

  const { data, error } = await query
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

debitNotesRouter.get('/:id', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase.from('debit_notes').select(debitNoteSelect).eq('organization_id', orgId).eq('id', req.params.id).maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Debit note not found' })
    return
  }
  res.json({ data })
})

debitNotesRouter.get('/:id/preview', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  try {
    const supabase = getSupabaseAdmin()
    const html = await buildDebitNoteDocument(supabase, orgId, req.params.id)
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.send(html)
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to render debit note preview' })
  }
})

debitNotesRouter.get('/:id/pdf', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  try {
    const supabase = getSupabaseAdmin()
    const html = await buildDebitNoteDocument(supabase, orgId, req.params.id)
    const pdf = await htmlToPdfBuffer(html)
    const { data } = await supabase.from('debit_notes').select('dn_number').eq('organization_id', orgId).eq('id', req.params.id).maybeSingle()
    const safeName = String(data?.dn_number ?? req.params.id).replace(/[^a-zA-Z0-9._-]/g, '_')
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `inline; filename="${safeName}.pdf"`)
    res.send(pdf)
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to render debit note PDF' })
  }
})

debitNotesRouter.post('/', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const parsed = createDebitNoteSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const purchaseReceiptIds = [...new Set(parsed.data.purchase_receipt_ids)]
  const purchaseInvoiceIds = [...new Set(parsed.data.purchase_invoice_ids)]
  if (!parsed.data.purchase_order_id && purchaseReceiptIds.length === 0 && purchaseInvoiceIds.length === 0) {
    res.status(400).json({ error: 'Choose at least one purchase order, purchase receipt, or purchase invoice' })
    return
  }

  const debitNoteDate = parsed.data.debit_note_date ? new Date(parsed.data.debit_note_date) : new Date()
  if (Number.isNaN(debitNoteDate.getTime())) {
    res.status(400).json({ error: 'Debit note date is invalid' })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data: supplier, error: supplierErr } = await supabase.from('suppliers').select('id').eq('organization_id', orgId).eq('id', parsed.data.supplier_id).maybeSingle()
  if (supplierErr) {
    res.status(500).json({ error: supplierErr.message })
    return
  }
  if (!supplier) {
    res.status(404).json({ error: 'Supplier not found' })
    return
  }

  if (parsed.data.purchase_order_id) {
    const { data: purchaseOrder, error: purchaseOrderErr } = await supabase
      .from('purchase_orders')
      .select('id, supplier_id').eq('organization_id', orgId)
      .eq('id', parsed.data.purchase_order_id)
      .maybeSingle()
    if (purchaseOrderErr) {
      res.status(500).json({ error: purchaseOrderErr.message })
      return
    }
    if (!purchaseOrder) {
      res.status(404).json({ error: 'Purchase order not found' })
      return
    }
    if (String(purchaseOrder.supplier_id ?? '') !== parsed.data.supplier_id) {
      res.status(400).json({ error: 'Supplier must match the selected purchase order' })
      return
    }
  }

  if (purchaseReceiptIds.length > 0) {
    const { data: receipts, error: receiptsErr } = await supabase
      .from('purchase_receipts')
      .select('id, supplier_id, purchase_order_id').eq('organization_id', orgId)
      .in('id', purchaseReceiptIds)
    if (receiptsErr) {
      res.status(500).json({ error: receiptsErr.message })
      return
    }
    if ((receipts ?? []).length !== purchaseReceiptIds.length) {
      res.status(400).json({ error: 'One or more purchase receipts were not found' })
      return
    }
    for (const receipt of receipts ?? []) {
      if (String(receipt.supplier_id ?? '') !== parsed.data.supplier_id) {
        res.status(400).json({ error: 'All selected purchase receipts must belong to the chosen supplier' })
        return
      }
      if (parsed.data.purchase_order_id && String(receipt.purchase_order_id ?? '') !== parsed.data.purchase_order_id) {
        res.status(400).json({ error: 'All selected purchase receipts must belong to the chosen purchase order' })
        return
      }
    }
  }

  if (purchaseInvoiceIds.length > 0) {
    const { data: invoices, error: invoicesErr } = await supabase
      .from('purchase_invoices')
      .select('id, supplier_id, purchase_order_id').eq('organization_id', orgId)
      .in('id', purchaseInvoiceIds)
    if (invoicesErr) {
      res.status(500).json({ error: invoicesErr.message })
      return
    }
    if ((invoices ?? []).length !== purchaseInvoiceIds.length) {
      res.status(400).json({ error: 'One or more purchase invoices were not found' })
      return
    }
    for (const invoice of invoices ?? []) {
      if (String(invoice.supplier_id ?? '') !== parsed.data.supplier_id) {
        res.status(400).json({ error: 'All selected purchase invoices must belong to the chosen supplier' })
        return
      }
      if (parsed.data.purchase_order_id && String(invoice.purchase_order_id ?? '') !== parsed.data.purchase_order_id) {
        res.status(400).json({ error: 'All selected purchase invoices must belong to the chosen purchase order' })
        return
      }
    }
  }

  const itemIds = parsed.data.lines.map((line) => line.item_id).filter(Boolean) as string[]
  const itemMap = new Map<string, { sku?: string | null; name?: string | null; hsn?: string | null; uom?: string | null }>()
  if (itemIds.length > 0) {
    const { data: items, error: itemsErr } = await supabase.from('items').select('id, sku, name, hsn, uom').eq('organization_id', orgId).in('id', itemIds)
    if (itemsErr) {
      res.status(500).json({ error: itemsErr.message })
      return
    }
    for (const item of items ?? []) {
      itemMap.set(String(item.id), item)
    }
  }

  const normalizedLines = parsed.data.lines.map((line, index) => {
    const item = line.item_id ? itemMap.get(line.item_id) : null
    const quantity = Number(line.quantity)
    const unitPrice = Number(line.unit_price)
    const lineTotal = Math.round(quantity * unitPrice * 100) / 100
    return {
      item_id: line.item_id ?? null,
      sku: line.sku?.trim() || item?.sku || null,
      item_name: line.item_name.trim(),
      quantity,
      uom: item?.uom ?? 'Pcs.',
      unit_price: unitPrice,
      line_total: lineTotal,
      hsn: item?.hsn ?? null,
      return_item: Boolean(line.return_item),
      sort_index: index,
    }
  })

  const subtotal = normalizedLines.reduce((sum, line) => sum + line.line_total, 0)
  const cgstAmount = Math.round(subtotal * HALF_GST_RATE * 100) / 100
  const sgstAmount = Math.round(subtotal * HALF_GST_RATE * 100) / 100
  const grandTotal = Math.round((subtotal + cgstAmount + sgstAmount) * 100) / 100
  const roundedTotal = Math.round(grandTotal)
  const totalQty = normalizedLines.reduce((sum, line) => sum + line.quantity, 0)

  const returnLines = normalizedLines.filter((line) => line.return_item && line.item_id)
  if (returnLines.length > 0) {
    const { data: balances, error: balancesErr } = await supabase
      .from('inventory_balances')
      .select('item_id, qty_on_hand').eq('organization_id', orgId)
      .in(
        'item_id',
        returnLines.map((line) => String(line.item_id)),
      )
    if (balancesErr) {
      res.status(500).json({ error: balancesErr.message })
      return
    }
    const stockByItem = new Map((balances ?? []).map((row) => [String(row.item_id), Number(row.qty_on_hand ?? 0)]))
    for (const line of returnLines) {
      const onHand = stockByItem.get(String(line.item_id)) ?? 0
      if (onHand < line.quantity) {
        res.status(400).json({ error: `Insufficient stock to return ${line.sku ?? line.item_name}` })
        return
      }
    }
  }

  const fy = financialYearLabel(debitNoteDate)
  const seq = await nextSequence(supabase, orgId, `debit_note:${fy}`)
  const dnNumber = debitNoteNumber(fy, seq)

  const { data: debitNote, error: debitNoteErr } = await supabase
    .from('debit_notes')
    .insert(withOrgId(orgId, {
      dn_number: dnNumber,
      debit_note_date: debitNoteDate.toISOString().slice(0, 10),
      supplier_id: parsed.data.supplier_id,
      purchase_order_id: parsed.data.purchase_order_id ?? null,
      original_invoice_number: parsed.data.original_invoice_number?.trim() || null,
      original_invoice_date: parsed.data.original_invoice_date ?? null,
      transport: parsed.data.transport?.trim() || null,
      vehicle_no: parsed.data.vehicle_no?.trim() || null,
      carton_count: parsed.data.carton_count?.trim() || null,
      eway_bill_number: parsed.data.eway_bill_number?.trim() || null,
      subtotal,
      cgst_amount: cgstAmount,
      sgst_amount: sgstAmount,
      grand_total: grandTotal,
      rounded_total: roundedTotal,
      total_qty: totalQty,
      amount_in_words: inrRupeesToWords(Math.abs(roundedTotal)),
      created_by: req.appUser.id,
    }))
    .select('id, dn_number')
    .single()
  if (debitNoteErr || !debitNote) {
    res.status(500).json({ error: debitNoteErr?.message ?? 'Failed to create debit note' })
    return
  }

  const { error: linesErr } = await supabase.from('debit_note_lines').insert(
    normalizedLines.map((line) =>
      withOrgId(orgId, {
        debit_note_id: debitNote.id,
        item_id: line.item_id,
        sku: line.sku,
        item_name: line.item_name,
        quantity: line.quantity,
        uom: line.uom,
        unit_price: line.unit_price,
        line_total: line.line_total,
        hsn: line.hsn,
        return_item: line.return_item,
        sort_index: line.sort_index,
      }),
    ),
  )
  if (linesErr) {
    await supabase.from('debit_notes').delete().eq('organization_id', orgId).eq('id', debitNote.id)
    res.status(500).json({ error: linesErr.message })
    return
  }

  if (purchaseReceiptIds.length > 0) {
    const { error: linkErr } = await supabase.from('debit_note_purchase_receipts').insert(
      purchaseReceiptIds.map((purchaseReceiptId) =>
        withOrgId(orgId, {
          debit_note_id: debitNote.id,
          purchase_receipt_id: purchaseReceiptId,
        }),
      ),
    )
    if (linkErr) {
      await supabase.from('debit_notes').delete().eq('organization_id', orgId).eq('id', debitNote.id)
      res.status(500).json({ error: linkErr.message })
      return
    }
  }

  if (purchaseInvoiceIds.length > 0) {
    const { error: linkErr } = await supabase.from('debit_note_purchase_invoices').insert(
      purchaseInvoiceIds.map((purchaseInvoiceId) =>
        withOrgId(orgId, {
          debit_note_id: debitNote.id,
          purchase_invoice_id: purchaseInvoiceId,
        }),
      ),
    )
    if (linkErr) {
      await supabase.from('debit_notes').delete().eq('organization_id', orgId).eq('id', debitNote.id)
      res.status(500).json({ error: linkErr.message })
      return
    }
  }

  if (returnLines.length > 0) {
    try {
      await createDebitNoteStockEntry(
        supabase,
        orgId,
        debitNote,
        returnLines.map((line) => ({ item_id: String(line.item_id), quantity: line.quantity })),
        req.appUser,
      )
    } catch (e) {
      await supabase.from('debit_notes').delete().eq('organization_id', orgId).eq('id', debitNote.id)
      res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to create stock entry for returned items' })
      return
    }
  }

  const { data: full, error: fullErr } = await supabase.from('debit_notes').select(debitNoteSelect).eq('organization_id', orgId).eq('id', debitNote.id).single()
  if (fullErr) {
    res.status(500).json({ error: fullErr.message })
    return
  }

  res.status(201).json({ data: full })
})
