import { Router } from 'express'
import { z } from 'zod'
import multer from 'multer'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { buildPurchaseOrderHtml } from '../lib/purchase-order-html.js'
import { htmlToPdfBuffer } from '../lib/render-proforma-pdf.js'
import {
  formatOrderBase,
  nextSequence,
  purchaseReceiptNumber,
  purchaseInvoiceNumber,
  paymentNumber,
  purchaseOrderNumber,
  stockEntryNumber,
} from '../lib/numbers.js'
import { isErpAdmin, requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const purchaseRouter = Router()
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } })

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_')
}

async function uploadReceiptDocument(
  receiptId: string,
  label: 'seller_sales_invoice' | 'payment_receipt',
  file: Express.Multer.File,
): Promise<string> {
  const supabase = getSupabaseAdmin()
  const path = `${receiptId}/${label}-${Date.now()}-${sanitizeFileName(file.originalname)}`
  const { error } = await supabase.storage.from('seller-sales-invoice-documents').upload(path, file.buffer, {
    contentType: file.mimetype,
    upsert: false,
  })
  if (error) throw new Error(error.message)
  return path
}

async function uploadPurchaseInvoicePaymentDocument(
  purchaseInvoiceId: string,
  file: Express.Multer.File,
): Promise<string> {
  const supabase = getSupabaseAdmin()
  const path = `purchase-invoice-payments/${purchaseInvoiceId}/${Date.now()}-${sanitizeFileName(file.originalname)}`
  const { error } = await supabase.storage.from('seller-sales-invoice-documents').upload(path, file.buffer, {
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

async function createPurchaseReceiptStockEntry(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  orgId: string,
  receipt: { id: string; pr_number?: string | null; seller_sales_invoice_number?: string | null },
  actor: NonNullable<OrgAuthedRequest['appUser']>,
): Promise<string> {
  const { data: existing, error: existingErr } = await supabase
    .from('stock_entries')
    .select('id').eq('organization_id', orgId)
    .eq('purchase_receipt_id', receipt.id)
    .is('deleted_at', null)
    .limit(1)
  if (existingErr) throw new Error(existingErr.message)
  if (existing?.[0]?.id) return String(existing[0].id)

  const { data: receiptLines, error: linesErr } = await supabase
    .from('purchase_receipt_lines')
    .select('item_id, quantity').eq('organization_id', orgId)
    .eq('purchase_receipt_id', receipt.id)
  if (linesErr) throw new Error(linesErr.message)

  const lines = ((receiptLines ?? []) as Array<{ item_id?: string | null; quantity?: number | string | null }>)
    .map((line) => ({
      item_id: String(line.item_id ?? ''),
      quantity: Number(line.quantity ?? 0),
    }))
    .filter((line) => line.item_id && line.quantity > 0)

  if (lines.length === 0) {
    throw new Error('Purchase receipt has no item quantities to receive into stock')
  }

  const year = new Date().getFullYear()
  const root = await nextSequence(supabase, orgId, `se:pr:${year}`)
  const sequenceBase = formatOrderBase(year, root)
  const sub = await nextSequence(supabase, orgId, `se:${sequenceBase}`)
  const actorName = `${actor.firstName ?? ''} ${actor.lastName ?? ''}`.trim() || actor.email
  const receiptNumber = receipt.seller_sales_invoice_number ?? receipt.pr_number ?? receipt.id

  const { data: stockEntry, error: stockEntryErr } = await supabase
    .from('stock_entries')
    .insert(withOrgId(orgId, {
      se_number: stockEntryNumber(sequenceBase, sub),
      purchase_receipt_id: receipt.id,
      purpose: 'receipt_purchase',
      sequence_base: sequenceBase,
      sub_index: sub,
      store_employee_name: actorName,
      notes: `Auto receipt against purchase receipt ${receiptNumber}`,
      created_by: actor.id,
    }))
    .select('id')
    .single()
  if (stockEntryErr || !stockEntry) {
    throw new Error(stockEntryErr?.message ?? 'Failed to create purchase receipt stock entry')
  }

  const { error: stockLinesErr } = await supabase.from('stock_entry_lines').insert(
    lines.map((line) =>
      withOrgId(orgId, {
        stock_entry_id: stockEntry.id,
        item_id: line.item_id,
        quantity: line.quantity,
        direction: 'in' as const,
      }),
    ),
  )
  if (stockLinesErr) {
    await supabase.from('stock_entries').delete().eq('organization_id', orgId).eq('id', stockEntry.id)
    throw new Error(stockLinesErr.message)
  }

  return String(stockEntry.id)
}

async function syncPurchaseReceiptStockEntry(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  orgId: string,
  receipt: { id: string; pr_number?: string | null; seller_sales_invoice_number?: string | null; status?: string | null },
  actor: NonNullable<OrgAuthedRequest['appUser']>,
): Promise<string | null> {
  if (receipt.status !== 'approved') return null

  const { data: receiptLines, error: linesErr } = await supabase
    .from('purchase_receipt_lines')
    .select('item_id, quantity').eq('organization_id', orgId)
    .eq('purchase_receipt_id', receipt.id)
  if (linesErr) throw new Error(linesErr.message)

  const lines = ((receiptLines ?? []) as Array<{ item_id?: string | null; quantity?: number | string | null }>)
    .map((line) => ({
      item_id: String(line.item_id ?? ''),
      quantity: Number(line.quantity ?? 0),
    }))
    .filter((line) => line.item_id && line.quantity > 0)

  if (lines.length === 0) {
    throw new Error('Purchase receipt has no item quantities to receive into stock')
  }

  const { data: existing, error: existingErr } = await supabase
    .from('stock_entries')
    .select('id').eq('organization_id', orgId)
    .eq('purchase_receipt_id', receipt.id)
    .is('deleted_at', null)
    .limit(1)
  if (existingErr) throw new Error(existingErr.message)

  if (!existing?.[0]?.id) {
    return createPurchaseReceiptStockEntry(supabase, orgId, receipt, actor)
  }

  const stockEntryId = String(existing[0].id)
  const { error: deleteErr } = await supabase.from('stock_entry_lines').delete().eq('organization_id', orgId).eq('stock_entry_id', stockEntryId)
  if (deleteErr) throw new Error(deleteErr.message)

  const { error: stockLinesErr } = await supabase.from('stock_entry_lines').insert(
    lines.map((line) =>
      withOrgId(orgId, {
        stock_entry_id: stockEntryId,
        item_id: line.item_id,
        quantity: line.quantity,
        direction: 'in' as const,
      }),
    ),
  )
  if (stockLinesErr) throw new Error(stockLinesErr.message)

  return stockEntryId
}

type PurchaseReceiptForProgress = {
  id?: string
  status?: string | null
  purchase_receipt_lines?: Array<{ item_id?: string | null; quantity?: number | string | null }> | null
}

function receiptQuantityByItem(
  receipts: PurchaseReceiptForProgress[] | null | undefined,
  options?: { excludeReceiptId?: string },
): Map<string, number> {
  const quantities = new Map<string, number>()
  for (const receipt of receipts ?? []) {
    if (receipt.status === 'cancelled') continue
    if (options?.excludeReceiptId && String(receipt.id ?? '') === options.excludeReceiptId) continue
    for (const line of receipt.purchase_receipt_lines ?? []) {
      const itemId = String(line.item_id ?? '')
      if (!itemId) continue
      quantities.set(itemId, (quantities.get(itemId) ?? 0) + Number(line.quantity ?? 0))
    }
  }
  return quantities
}

purchaseRouter.get('/orders', async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('purchase_orders')
    .select('*, suppliers(*), purchase_order_lines(*, items(*)), purchase_receipts(id, status, purchase_receipt_lines(item_id, quantity))').eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

const poLineSchema = z.object({
  item_id: z.string().uuid(),
  quantity: z.number().positive(),
  unit_price: z.number().optional(),
})

const createPoSchema = z.object({
  id: z.string().uuid().optional(),
  supplier_id: z.string().uuid(),
  expected_delivery_date: z.string().optional(),
  notes: z.string().optional(),
  terms_profile_id: z.string().uuid().optional().nullable(),
  terms_text: z.string().optional().nullable(),
  delivery_profile_id: z.string().uuid().optional().nullable(),
  delivery_address_text: z.string().optional().nullable(),
  billing_profile_id: z.string().uuid().optional().nullable(),
  billing_address_text: z.string().optional().nullable(),
  mode: z.enum(['draft', 'generate']).default('generate'),
  purchase_employee_name: z.string().min(1),
  lines: z.array(poLineSchema).min(1),
})

purchaseRouter.post('/orders', requireRole('admin', 'sales', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = createPoSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const lines = parsed.data.lines.map((l) => ({
    item_id: l.item_id,
    quantity: l.quantity,
    unit_price: l.unit_price ?? null,
    line_total: l.unit_price !== undefined ? l.quantity * l.unit_price : null,
  }))
  const total = lines.reduce((s, l) => s + (l.line_total ?? 0), 0)

  const status = parsed.data.mode === 'draft' ? 'draft' : 'generated'
  const nowIso = new Date().toISOString()
  const year = new Date().getFullYear()
  const poNumber = purchaseOrderNumber(year, await nextSequence(supabase, orgId, `po:${year}`))

  const commonPayload = {
    supplier_id: parsed.data.supplier_id,
    expected_delivery_date: parsed.data.expected_delivery_date ?? null,
    notes: parsed.data.notes ?? null,
    purchase_employee_name: parsed.data.purchase_employee_name,
    total_amount: total,
    status,
    terms_profile_id: parsed.data.terms_profile_id ?? null,
    terms_text: parsed.data.terms_text ?? null,
    delivery_profile_id: parsed.data.delivery_profile_id ?? null,
    delivery_address_text: parsed.data.delivery_address_text ?? null,
    billing_profile_id: parsed.data.billing_profile_id ?? null,
    billing_address_text: parsed.data.billing_address_text ?? null,
    updated_at: nowIso,
  }

  let po: { id: string } | null = null
  let poErr: { message: string } | null = null

  if (parsed.data.id) {
    const { data: existing, error: existingErr } = await supabase
      .from('purchase_orders')
      .select('id, status, po_number').eq('organization_id', orgId)
      .eq('id', parsed.data.id)
      .maybeSingle()
    if (existingErr) {
      res.status(500).json({ error: existingErr.message })
      return
    }
    if (!existing) {
      res.status(404).json({ error: 'Purchase order draft not found' })
      return
    }
    if (existing.status !== 'draft' && parsed.data.mode === 'draft') {
      res.status(400).json({ error: 'Only draft purchase orders can be updated as draft' })
      return
    }
    const { data, error } = await supabase
      .from('purchase_orders').update({
        ...commonPayload,
        po_number: existing.po_number ?? poNumber,
      }).eq('organization_id', orgId).eq('id', parsed.data.id)
      .select('id')
      .single()
    po = data
    poErr = error ? { message: error.message } : null
  } else {
    const { data, error } = await supabase
      .from('purchase_orders')
      .insert(withOrgId(orgId, {
        po_number: poNumber,
        ...commonPayload,
        created_by: req.appUser.id,
      }))
      .select('id')
      .single()
    po = data
    poErr = error ? { message: error.message } : null
  }

  if (poErr) {
    res.status(500).json({ error: poErr.message })
    return
  }
  if (!po) {
    res.status(500).json({ error: 'Failed to save purchase order' })
    return
  }

  const { error: clearLinesErr } = await supabase.from('purchase_order_lines').delete().eq('organization_id', orgId).eq('purchase_order_id', po.id)
  if (clearLinesErr) {
    res.status(500).json({ error: clearLinesErr.message })
    return
  }

  const { error: liErr } = await supabase.from('purchase_order_lines').insert(
    lines.map((l) =>
      withOrgId(orgId, {
        ...l,
        purchase_order_id: po.id,
      }),
    ),
  )

  if (liErr) {
    res.status(500).json({ error: liErr.message })
    return
  }

  const { data: full } = await supabase
    .from('purchase_orders')
    .select('*, suppliers(*), purchase_order_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', po.id)
    .single()

  res.status(201).json({ data: full })
})

purchaseRouter.get('/orders/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('purchase_orders')
    .select(
      `*, suppliers(*), purchase_order_lines(*, items(*)), purchase_receipts(*, purchase_receipt_lines(*, items(*)), purchase_receipt_discrepancies(*, items(id, sku, name)), purchase_invoice_receipts(purchase_invoices(id, pi_number)))`,
    ).eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Purchase order not found' })
    return
  }
  res.json({ data })
})

const purchaseInvoiceSelect =
  '*, suppliers(*), purchase_orders(id, po_number), created_by_user:users!purchase_invoices_created_by_fkey(id, first_name, last_name, email), purchase_invoice_lines(*, items(id, sku, name)), purchase_invoice_receipts(purchase_receipt_id, purchase_receipts(id, pr_number, seller_sales_invoice_number, status, total_amount, amount_paid, is_item_paid, payment_status, received_at, purchase_receipt_lines(*, items(*)), purchase_receipt_discrepancies(*, items(id, sku, name))))'

purchaseRouter.get('/invoices', async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('purchase_invoices')
    .select(purchaseInvoiceSelect).eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

purchaseRouter.get('/invoices/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('purchase_invoices')
    .select(purchaseInvoiceSelect).eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Purchase invoice not found' })
    return
  }
  res.json({ data })
})

const createPiLineSchema = z.object({
  purchase_receipt_id: z.string().uuid(),
  item_id: z.string().uuid(),
  quantity: z.number().positive(),
  unit_price: z.number().nonnegative(),
})

const createPiSchema = z.object({
  purchase_order_id: z.string().uuid(),
  purchase_receipt_ids: z.array(z.string().uuid()).min(1),
  lines: z.array(createPiLineSchema).min(1),
  notes: z.string().optional(),
})

purchaseRouter.post('/invoices', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const parsed = createPiSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const uniqueReceiptIds = [...new Set(parsed.data.purchase_receipt_ids)]
  if (uniqueReceiptIds.length !== parsed.data.purchase_receipt_ids.length) {
    res.status(400).json({ error: 'Purchase receipt selection must not contain duplicates' })
    return
  }

  const supabase = getSupabaseAdmin()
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

  const { data: receipts, error: receiptsErr } = await supabase
    .from('purchase_receipts')
    .select('id, purchase_order_id, status, total_amount, purchase_receipt_lines(item_id), purchase_invoice_receipts(purchase_invoice_id)').eq('organization_id', orgId)
    .in('id', uniqueReceiptIds)
  if (receiptsErr) {
    res.status(500).json({ error: receiptsErr.message })
    return
  }
  if ((receipts ?? []).length !== uniqueReceiptIds.length) {
    res.status(400).json({ error: 'One or more purchase receipts were not found' })
    return
  }

  for (const receipt of receipts ?? []) {
    if (String(receipt.purchase_order_id ?? '') !== parsed.data.purchase_order_id) {
      res.status(400).json({ error: 'All purchase receipts must belong to the selected purchase order' })
      return
    }
    if (receipt.status === 'cancelled') {
      res.status(400).json({ error: 'Cancelled purchase receipts cannot be added to a purchase invoice' })
      return
    }
    const linked = (receipt.purchase_invoice_receipts ?? []) as Array<{ purchase_invoice_id?: string | null }>
    if (linked.length > 0) {
      res.status(400).json({ error: 'One or more purchase receipts are already linked to a purchase invoice' })
      return
    }
  }

  const receiptItemIds = new Map<string, Set<string>>()
  for (const receipt of receipts ?? []) {
    const itemIds = new Set<string>()
    for (const line of (receipt.purchase_receipt_lines ?? []) as Array<{ item_id?: string | null }>) {
      const itemId = String(line.item_id ?? '')
      if (itemId) itemIds.add(itemId)
    }
    receiptItemIds.set(String(receipt.id), itemIds)
  }

  const invoiceLines = parsed.data.lines.map((line) => ({
    purchase_receipt_id: line.purchase_receipt_id,
    item_id: line.item_id,
    quantity: line.quantity,
    unit_price: line.unit_price,
    line_total: line.quantity * line.unit_price,
  }))
  const seenLineKeys = new Set<string>()
  for (const line of invoiceLines) {
    if (!uniqueReceiptIds.includes(line.purchase_receipt_id)) {
      res.status(400).json({ error: 'Invoice lines must belong to the selected purchase receipts' })
      return
    }
    const lineKey = `${line.purchase_receipt_id}:${line.item_id}`
    if (seenLineKeys.has(lineKey)) {
      res.status(400).json({ error: 'Invoice lines must not contain duplicate items for the same purchase receipt' })
      return
    }
    seenLineKeys.add(lineKey)
    const allowedItems = receiptItemIds.get(line.purchase_receipt_id)
    if (!allowedItems?.has(line.item_id)) {
      res.status(400).json({ error: 'Invoice lines must match items on the selected purchase receipts' })
      return
    }
  }

  const total = invoiceLines.reduce((sum, line) => sum + line.line_total, 0)
  const year = new Date().getFullYear()
  const seq = await nextSequence(supabase, orgId, `pi:${year}`)
  const piNumber = purchaseInvoiceNumber(year, seq)

  const { data: invoice, error: invoiceErr } = await supabase
    .from('purchase_invoices')
    .insert(withOrgId(orgId, {
      pi_number: piNumber,
      purchase_order_id: parsed.data.purchase_order_id,
      supplier_id: purchaseOrder.supplier_id,
      status: 'draft',
      total_amount: total,
      notes: parsed.data.notes?.trim() || null,
      created_by: req.appUser.id,
    }))
    .select('id')
    .single()
  if (invoiceErr || !invoice) {
    res.status(500).json({ error: invoiceErr?.message ?? 'Failed to create purchase invoice' })
    return
  }

  const { error: linkErr } = await supabase.from('purchase_invoice_receipts').insert(
    uniqueReceiptIds.map((purchaseReceiptId) =>
      withOrgId(orgId, {
        purchase_invoice_id: invoice.id,
        purchase_receipt_id: purchaseReceiptId,
      }),
    ),
  )
  if (linkErr) {
    await supabase.from('purchase_invoices').delete().eq('organization_id', orgId).eq('id', invoice.id)
    res.status(500).json({ error: linkErr.message })
    return
  }

  const { error: invoiceLinesErr } = await supabase.from('purchase_invoice_lines').insert(
    invoiceLines.map((line) =>
      withOrgId(orgId, {
        purchase_invoice_id: invoice.id,
        purchase_receipt_id: line.purchase_receipt_id,
        item_id: line.item_id,
        quantity: line.quantity,
        unit_price: line.unit_price,
        line_total: line.line_total,
      }),
    ),
  )
  if (invoiceLinesErr) {
    await supabase.from('purchase_invoices').delete().eq('organization_id', orgId).eq('id', invoice.id)
    res.status(500).json({ error: invoiceLinesErr.message })
    return
  }

  const { data: full, error: fullErr } = await supabase
    .from('purchase_invoices')
    .select(purchaseInvoiceSelect).eq('organization_id', orgId)
    .eq('id', invoice.id)
    .single()
  if (fullErr) {
    res.status(500).json({ error: fullErr.message })
    return
  }

  res.status(201).json({ data: full })
})

const recordPiPaymentSchema = z.object({
  amount: z.coerce.number().positive(),
  payment_date: z.string().min(1),
  deposited_name_on_account: z.string().trim().min(1),
  deposited_bank_name: z.string().trim().min(1),
  deposited_account_number: z.string().trim().min(1),
  deposited_ifsc_code: z.string().trim().min(1),
})

purchaseRouter.post(
  '/invoices/:id/record-payment',
  requireRole('admin', 'accountant'),
  upload.single('payment_receipt_file'),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    if (!req.appUser) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const parsed = recordPiPaymentSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() })
      return
    }

    const paymentDate = new Date(parsed.data.payment_date)
    if (Number.isNaN(paymentDate.getTime())) {
      res.status(400).json({ error: 'Payment date is invalid' })
      return
    }

    const supabase = getSupabaseAdmin()
    const { data: invoice, error: invoiceErr } = await supabase
      .from('purchase_invoices')
      .select('id, status, supplier_id, purchase_invoice_receipts(purchase_receipt_id)').eq('organization_id', orgId)
      .eq('id', req.params.id)
      .maybeSingle()
    if (invoiceErr) {
      res.status(500).json({ error: invoiceErr.message })
      return
    }
    if (!invoice) {
      res.status(404).json({ error: 'Purchase invoice not found' })
      return
    }
    if (invoice.status === 'paid') {
      res.status(400).json({ error: 'Purchase invoice is already paid' })
      return
    }
    if (invoice.status === 'cancelled') {
      res.status(400).json({ error: 'Cancelled purchase invoices cannot be paid' })
      return
    }

    const { data: existingPayment, error: existingPaymentErr } = await supabase
      .from('payment_entries')
      .select('id').eq('organization_id', orgId)
      .eq('purchase_invoice_id', invoice.id)
      .maybeSingle()
    if (existingPaymentErr) {
      res.status(500).json({ error: existingPaymentErr.message })
      return
    }
    if (existingPayment) {
      res.status(400).json({ error: 'A payment has already been recorded for this purchase invoice' })
      return
    }

    const receiptIds = ((invoice.purchase_invoice_receipts ?? []) as Array<{ purchase_receipt_id?: string | null }>)
      .map((row) => String(row.purchase_receipt_id ?? ''))
      .filter(Boolean)
    if (receiptIds.length === 0) {
      res.status(400).json({ error: 'Purchase invoice has no linked purchase receipts' })
      return
    }

    const paymentReceiptFile = req.file
    let paymentReceiptPath: string | null = null
    if (paymentReceiptFile) {
      try {
        paymentReceiptPath = await uploadPurchaseInvoicePaymentDocument(invoice.id, paymentReceiptFile)
      } catch (e) {
        res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to upload payment receipt file' })
        return
      }
    }

    const year = new Date().getFullYear()
    const seq = await nextSequence(supabase, orgId, `payment:${year}`)
    const payNumber = paymentNumber(year, seq)

    const { data: payment, error: paymentErr } = await supabase
      .from('payment_entries')
      .insert(withOrgId(orgId, {
        target: 'purchase_invoice',
        purchase_invoice_id: invoice.id,
        supplier_id: invoice.supplier_id,
        payment_entry_number: payNumber,
        amount: parsed.data.amount,
        payment_date: paymentDate.toISOString(),
        deposited_name_on_account: parsed.data.deposited_name_on_account,
        deposited_bank_name: parsed.data.deposited_bank_name,
        deposited_account_number: parsed.data.deposited_account_number,
        deposited_ifsc_code: parsed.data.deposited_ifsc_code,
        payment_receipt_file_path: paymentReceiptPath,
        payment_receipt_file_name: paymentReceiptFile?.originalname ?? null,
        recorded_by: req.appUser.id,
      }))
      .select()
      .single()
    if (paymentErr || !payment) {
      res.status(500).json({ error: paymentErr?.message ?? 'Failed to record payment' })
      return
    }

    const { error: invoiceUpdateErr } = await supabase
      .from('purchase_invoices').update({ status: 'paid', updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', invoice.id)
    if (invoiceUpdateErr) {
      res.status(500).json({ error: invoiceUpdateErr.message })
      return
    }

    const { data: receipts, error: receiptsErr } = await supabase
      .from('purchase_receipts')
      .select('id, total_amount').eq('organization_id', orgId)
      .in('id', receiptIds)
    if (receiptsErr) {
      res.status(500).json({ error: receiptsErr.message })
      return
    }

    for (const receipt of receipts ?? []) {
      const { error: receiptUpdateErr } = await supabase
        .from('purchase_receipts').update({
          status: 'paid',
          payment_status: 'PAID',
          is_item_paid: true,
          amount_paid: Number(receipt.total_amount ?? 0),
          updated_at: new Date().toISOString(),
        }).eq('organization_id', orgId).eq('id', receipt.id)
      if (receiptUpdateErr) {
        res.status(500).json({ error: receiptUpdateErr.message })
        return
      }
    }

    res.status(201).json({ data: payment })
  },
)

purchaseRouter.post(
  '/orders/:id/seller-sales-invoice',
  requireRole('admin', 'accountant', 'store', 'sales'),
  upload.single('seller_sales_invoice_file'),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    if (!req.appUser) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    const file = req.file
    if (!file) {
      res.status(400).json({ error: 'Seller sales invoice file is required' })
      return
    }

    const supabase = getSupabaseAdmin()
    const { data: po, error: poErr } = await supabase
      .from('purchase_orders')
      .select('id, po_number').eq('organization_id', orgId)
      .eq('id', req.params.id)
      .maybeSingle()
    if (poErr) {
      res.status(500).json({ error: poErr.message })
      return
    }
    if (!po) {
      res.status(404).json({ error: 'Purchase order not found' })
      return
    }

    const path = `${po.id}/${Date.now()}-${sanitizeFileName(file.originalname)}`
    const uploadRes = await supabase.storage.from('seller-sales-invoices').upload(path, file.buffer, {
      contentType: file.mimetype,
      upsert: false,
    })
    if (uploadRes.error) {
      res.status(500).json({ error: uploadRes.error.message })
      return
    }

    const { data, error } = await supabase
      .from('purchase_orders').update({
        seller_sales_invoice_file_path: path,
        seller_sales_invoice_file_name: file.originalname,
        seller_sales_invoice_uploaded_at: new Date().toISOString(),
        seller_sales_invoice_uploaded_by: req.appUser.id,
        updated_at: new Date().toISOString(),
      }).eq('organization_id', orgId).eq('id', po.id)
      .select('id, seller_sales_invoice_file_name, seller_sales_invoice_file_path')
      .single()
    if (error) {
      res.status(500).json({ error: error.message })
      return
    }
    res.status(201).json({ data })
  },
)

purchaseRouter.get('/orders/:id/seller-sales-invoice-url', requireRole('admin', 'accountant', 'store', 'sales'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data: po, error } = await supabase
    .from('purchase_orders')
    .select('id, po_number, seller_sales_invoice_file_path, seller_sales_invoice_file_name').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!po) {
    res.status(404).json({ error: 'Purchase order not found' })
    return
  }
  if (!po.seller_sales_invoice_file_path) {
    res.status(404).json({ error: 'Seller sales invoice not uploaded for this purchase order' })
    return
  }

  const signed = await supabase.storage
    .from('seller-sales-invoices')
    .createSignedUrl(String(po.seller_sales_invoice_file_path), 60 * 15)
  if (signed.error || !signed.data?.signedUrl) {
    res.status(500).json({ error: signed.error?.message ?? 'Failed to create seller sales invoice preview URL' })
    return
  }
  res.json({
    data: {
      po_number: po.po_number ?? null,
      file_name: po.seller_sales_invoice_file_name ?? null,
      signed_url: signed.data.signedUrl,
    },
  })
})

purchaseRouter.get('/orders/:id/pdf', requireRole('admin', 'sales', 'store', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('purchase_orders')
    .select('*, suppliers(*, supplier_contacts(*)), purchase_order_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Purchase order not found' })
    return
  }
  if (!data.po_number) {
    res.status(400).json({ error: 'Purchase order is draft and does not have PO number yet' })
    return
  }

  const supplier = (data.suppliers as {
    name?: string | null
    address?: string | null
    gst_number?: string | null
    phone?: string | null
    email?: string | null
    supplier_contacts?: Array<{
      name?: string | null
      phone?: string | null
      email?: string | null
      is_primary?: boolean
    }> | null
  } | null) ?? null
  const primaryContact = (supplier?.supplier_contacts ?? []).find((c) => c.is_primary) ?? (supplier?.supplier_contacts ?? [])[0]
  const lines = ((data.purchase_order_lines as Array<{
    quantity?: number | null
    unit_price?: number | null
    line_total?: number | null
    items?: { sku?: string | null; name?: string | null; hsn?: string | null; uom?: string | null } | null
  }> | null) ?? []).map((line) => ({
    sku: line.items?.sku ?? '-',
    name: line.items?.name ?? '-',
    hsn: line.items?.hsn ?? null,
    gstRate: 18,
    quantity: Number(line.quantity ?? 0),
    uom: line.items?.uom ?? 'Pcs',
    unitPrice: Number(line.unit_price ?? 0),
    lineTotal: Number(line.line_total ?? Number(line.quantity ?? 0) * Number(line.unit_price ?? 0)),
    receivedQty: 0,
  }))

  try {
    const html = buildPurchaseOrderHtml({
      poNumber: String(data.po_number),
      createdAt: String(data.created_at ?? new Date().toISOString()),
      expectedDeliveryDate: (data.expected_delivery_date as string | null) ?? null,
      supplierName: supplier?.name ?? '—',
      supplierAddress: supplier?.address ?? null,
      supplierGstin: supplier?.gst_number ?? null,
      supplierContactPerson: primaryContact?.name ?? null,
      supplierPhone: primaryContact?.phone ?? supplier?.phone ?? null,
      supplierEmail: primaryContact?.email ?? supplier?.email ?? null,
      termsText: (data.terms_text as string | null) ?? null,
      deliveryAddressText: (data.delivery_address_text as string | null) ?? null,
      billingAddressText: (data.billing_address_text as string | null) ?? null,
      lines,
    })
    const pdf = await htmlToPdfBuffer(html)
    const safeName = String(data.po_number).replace(/[^\w.-]+/g, '_')
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.pdf"`)
    res.send(pdf)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    res.status(500).json({ error: 'PDF generation failed', details: msg })
  }
})

const receiptDiscrepancySchema = z.object({
  issue_type: z.enum(['price_mismatch', 'qty_mismatch', 'item_mismatch', 'quality_issue', 'other']),
  item_id: z.string().uuid().optional().nullable(),
  sku: z.string().optional().nullable(),
  item_name: z.string().optional().nullable(),
  po_unit_price: z.coerce.number().nonnegative().optional().nullable(),
  seller_invoice_unit_price: z.coerce.number().nonnegative().optional().nullable(),
  po_quantity: z.coerce.number().nonnegative().optional().nullable(),
  seller_invoice_quantity: z.coerce.number().nonnegative().optional().nullable(),
  quantity_received: z.coerce.number().nonnegative().optional().nullable(),
  rejection_quantity: z.coerce.number().nonnegative().optional().nullable(),
  notes: z.string().optional().nullable(),
})

const receiptDiscrepancySelect = 'purchase_receipt_discrepancies(*, items(id, sku, name))'

purchaseRouter.get('/receipts', async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('purchase_receipts')
    .select(`*, suppliers(*), purchase_orders(id, po_number), purchase_receipt_lines(*, items(*)), ${receiptDiscrepancySelect}`).eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

purchaseRouter.get('/receipts/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('purchase_receipts')
    .select(`*, suppliers(*), purchase_orders(id, po_number), purchase_receipt_lines(*, items(*)), ${receiptDiscrepancySelect}`).eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Purchase receipt not found' })
    return
  }
  res.json({ data })
})

purchaseRouter.get('/receipts/:id/seller-sales-invoice-url', requireRole('admin', 'accountant', 'store', 'sales'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data: receipt, error } = await supabase
    .from('purchase_receipts')
    .select('id, pr_number, seller_sales_invoice_number, seller_sales_invoice_file_path, seller_sales_invoice_file_name').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!receipt) {
    res.status(404).json({ error: 'Purchase receipt not found' })
    return
  }
  if (!receipt.seller_sales_invoice_file_path) {
    res.status(404).json({ error: 'Seller sales invoice file not uploaded' })
    return
  }

  const signed = await supabase.storage
    .from('seller-sales-invoice-documents')
    .createSignedUrl(String(receipt.seller_sales_invoice_file_path), 60 * 15)
  if (signed.error || !signed.data?.signedUrl) {
    res.status(500).json({ error: signed.error?.message ?? 'Failed to create seller sales invoice preview URL' })
    return
  }
  res.json({
    data: {
      pr_number: receipt.pr_number ?? null,
      seller_sales_invoice_number: receipt.seller_sales_invoice_number ?? null,
      file_name: receipt.seller_sales_invoice_file_name ?? null,
      signed_url: signed.data.signedUrl,
    },
  })
})

const prLineSchema = z.object({
  item_id: z.string().uuid(),
  quantity: z.number().positive(),
  unit_price: z.number().optional(),
})

const createPrSchema = z.object({
  supplier_id: z.string().uuid(),
  purchase_order_id: z.string().uuid(),
  received_at: z.string().optional(),
  seller_sales_invoice_number: z.string().min(1),
  notes: z.string().optional(),
  uploaded_by_name: z.string().min(1),
  uploaded_at: z.string().optional(),
  total_receipt_amount: z.coerce.number().nonnegative(),
  freight_charges: z.coerce.number().nonnegative().optional().nullable(),
  freight_paid_by: z.string().optional().nullable(),
  is_item_paid: z.coerce.boolean().optional().default(false),
  amount_paid: z.coerce.number().nonnegative().optional().default(0),
  lines: z.array(prLineSchema).min(1),
  discrepancies: z.array(receiptDiscrepancySchema).optional().default([]),
})

purchaseRouter.post(
  '/receipts',
  requireRole('admin', 'accountant', 'store'),
  upload.fields([
    { name: 'seller_sales_invoice_file', maxCount: 1 },
    { name: 'payment_receipt_file', maxCount: 1 },
  ]),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const rawLines = parseArrayField<Record<string, unknown>>(req.body.lines, [])
  const rawDiscrepancies = parseArrayField<Record<string, unknown>>(req.body.discrepancies, [])
  const parsed = createPrSchema.safeParse({
    ...req.body,
    lines: rawLines,
    discrepancies: rawDiscrepancies,
  })
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>
  const sellerSalesInvoiceFile = files.seller_sales_invoice_file?.[0]
  const paymentReceiptFile = files.payment_receipt_file?.[0]
  if (!sellerSalesInvoiceFile) {
    res.status(400).json({ error: 'Seller sales invoice file is required' })
    return
  }

  const supabase = getSupabaseAdmin()
  const year = new Date().getFullYear()
  const seq = await nextSequence(supabase, orgId, `pr:${year}`)
  const prNumber = purchaseReceiptNumber(year, seq)

  const { data: purchaseOrder, error: purchaseOrderErr } = await supabase
    .from('purchase_orders')
    .select('id, supplier_id, status, purchase_order_lines(item_id, quantity, unit_price), purchase_receipts(id, status, purchase_receipt_lines(item_id, quantity))').eq('organization_id', orgId)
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

  const poLineByItem = new Map(
    ((purchaseOrder.purchase_order_lines ?? []) as Array<{
      item_id?: string | null
      quantity?: number | string | null
      unit_price?: number | string | null
    }>).map((line) => [
      String(line.item_id ?? ''),
      {
        quantity: Math.max(Number(line.quantity ?? 0) - (receiptQuantityByItem(purchaseOrder.purchase_receipts).get(String(line.item_id ?? '')) ?? 0), 0),
        unit_price: line.unit_price == null ? null : Number(line.unit_price),
      },
    ]),
  )

  const lines = parsed.data.lines.map((l) => ({
    item_id: l.item_id,
    quantity: l.quantity,
    unit_price: l.unit_price ?? null,
    line_total: l.unit_price !== undefined ? l.quantity * l.unit_price : null,
  }))
  const seenReceiptItems = new Set<string>()
  for (const line of lines) {
    if (seenReceiptItems.has(line.item_id)) {
      res.status(400).json({ error: 'Receipt items must not contain duplicates' })
      return
    }
    seenReceiptItems.add(line.item_id)
    const poLine = poLineByItem.get(line.item_id)
    if (!poLine) {
      res.status(400).json({ error: 'Receipt items must belong to the selected purchase order' })
      return
    }
    if (line.quantity > poLine.quantity) {
      res.status(400).json({ error: 'Receipt item quantity cannot exceed purchase order pending quantity' })
      return
    }
    line.unit_price = poLine.unit_price
    line.line_total = poLine.unit_price == null ? null : line.quantity * poLine.unit_price
  }
  const total = lines.reduce((s, l) => s + (l.line_total ?? 0), 0)
  const isItemPaid = Boolean(parsed.data.is_item_paid)
  const normalizedAmountPaid = isItemPaid ? Number(parsed.data.amount_paid ?? 0) : 0
  const paymentStatus =
    normalizedAmountPaid >= total && normalizedAmountPaid > 0
      ? 'PAID'
      : normalizedAmountPaid > 0
        ? 'PARTIAL PAID'
        : 'UNPAID'
  const approvedByAdmin = isErpAdmin(req)
  const status = approvedByAdmin ? 'approved' : 'pending_approval'

  const receiptId = crypto.randomUUID()
  let receiptFilePath: string
  try {
    receiptFilePath = await uploadReceiptDocument(receiptId, 'seller_sales_invoice', sellerSalesInvoiceFile)
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to upload seller sales invoice file' })
    return
  }
  let paymentReceiptPath: string | null = null
  if (paymentReceiptFile) {
    try {
      paymentReceiptPath = await uploadReceiptDocument(receiptId, 'payment_receipt', paymentReceiptFile)
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to upload payment receipt file' })
      return
    }
  }

  const { data: pr, error: prErr } = await supabase
    .from('purchase_receipts')
    .insert(withOrgId(orgId, {
      id: receiptId,
      pr_number: prNumber,
      supplier_id: parsed.data.supplier_id,
      purchase_order_id: parsed.data.purchase_order_id,
      due_date: null,
      received_at: parsed.data.received_at ?? new Date().toISOString().slice(0, 10),
      seller_sales_invoice_number: parsed.data.seller_sales_invoice_number,
      notes: parsed.data.notes ?? null,
      total_amount: total,
      status,
      created_by: req.appUser.id,
      approved_by: approvedByAdmin ? req.appUser.id : null,
      approved_at: approvedByAdmin ? new Date().toISOString() : null,
      uploaded_by_name: parsed.data.uploaded_by_name,
      uploaded_at: parsed.data.uploaded_at ?? new Date().toISOString(),
      freight_charges: parsed.data.freight_charges ?? null,
      freight_paid_by: parsed.data.freight_paid_by ?? null,
      amount_paid: normalizedAmountPaid,
      is_item_paid: isItemPaid,
      payment_status: paymentStatus,
      seller_sales_invoice_file_path: receiptFilePath,
      seller_sales_invoice_file_name: sellerSalesInvoiceFile.originalname,
      payment_receipt_file_path: paymentReceiptPath,
      payment_receipt_file_name: paymentReceiptFile?.originalname ?? null,
    }))
    .select()
    .single()

  if (prErr) {
    res.status(500).json({ error: prErr.message })
    return
  }

  const { error: liErr } = await supabase.from('purchase_receipt_lines').insert(
    lines.map((l) =>
      withOrgId(orgId, {
        ...l,
        purchase_receipt_id: pr.id,
      }),
    ),
  )

  if (liErr) {
    res.status(500).json({ error: liErr.message })
    return
  }

  const discrepancies = parsed.data.discrepancies ?? []
  if (discrepancies.length > 0) {
    const { error: discrepancyErr } = await supabase.from('purchase_receipt_discrepancies').insert(
      discrepancies.map((row) =>
        withOrgId(orgId, {
          purchase_receipt_id: pr.id,
          issue_type: row.issue_type,
          item_id: row.item_id ?? null,
          sku: row.sku?.trim() || null,
          item_name: row.item_name?.trim() || null,
          po_unit_price: row.po_unit_price ?? null,
          seller_invoice_unit_price: row.seller_invoice_unit_price ?? null,
          po_quantity: row.po_quantity ?? null,
          seller_invoice_quantity: row.seller_invoice_quantity ?? null,
          quantity_received: row.quantity_received ?? null,
          rejection_quantity: row.rejection_quantity ?? null,
          notes: row.notes?.trim() || null,
        }),
      ),
    )
    if (discrepancyErr) {
      res.status(500).json({ error: discrepancyErr.message })
      return
    }
  }

  let stockEntryId: string | null = null
  if (approvedByAdmin) {
    try {
      stockEntryId = await createPurchaseReceiptStockEntry(supabase, orgId, pr, req.appUser)
    } catch (e) {
      await supabase
        .from('purchase_receipts').update({ status: 'pending_approval', approved_by: null, approved_at: null }).eq('organization_id', orgId).eq('id', pr.id)
      res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to create stock entry for purchase receipt' })
      return
    }
  }

  if (purchaseOrder.status !== 'closed') {
    await supabase.from('purchase_orders').update({ status: 'goods_received', updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', purchaseOrder.id)
  }

  const { data: full } = await supabase
    .from('purchase_receipts')
    .select(`*, suppliers(*), purchase_orders(id, po_number), purchase_receipt_lines(*, items(*)), ${receiptDiscrepancySelect}`).eq('organization_id', orgId)
    .eq('id', pr.id)
    .single()

  res.status(201).json({ data: { ...full, stock_entry_id: stockEntryId } })
},
)

const updatePrSchema = z.object({
  received_at: z.string().optional(),
  seller_sales_invoice_number: z.string().min(1),
  notes: z.string().optional(),
  freight_charges: z.coerce.number().nonnegative().optional().nullable(),
  freight_paid_by: z.string().optional().nullable(),
  is_item_paid: z.coerce.boolean().optional().default(false),
  amount_paid: z.coerce.number().nonnegative().optional().default(0),
  lines: z.array(prLineSchema).min(1),
  discrepancies: z.array(receiptDiscrepancySchema).optional().default([]),
})

purchaseRouter.patch(
  '/receipts/:id',
  requireRole('admin', 'accountant', 'store'),
  upload.fields([
    { name: 'seller_sales_invoice_file', maxCount: 1 },
    { name: 'payment_receipt_file', maxCount: 1 },
  ]),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    if (!req.appUser) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const supabase = getSupabaseAdmin()
    const { data: existingReceipt, error: existingReceiptErr } = await supabase
      .from('purchase_receipts')
      .select('id, supplier_id, purchase_order_id, status, payment_status, seller_sales_invoice_file_path, payment_receipt_file_path').eq('organization_id', orgId)
      .eq('id', req.params.id)
      .maybeSingle()
    if (existingReceiptErr) {
      res.status(500).json({ error: existingReceiptErr.message })
      return
    }
    if (!existingReceipt) {
      res.status(404).json({ error: 'Purchase receipt not found' })
      return
    }
    if (String(existingReceipt.status ?? '').trim().toLowerCase() === 'paid') {
      res.status(400).json({ error: 'Paid purchase receipts cannot be edited' })
      return
    }
    if (existingReceipt.status === 'cancelled') {
      res.status(400).json({ error: 'Cancelled purchase receipts cannot be edited' })
      return
    }

    const rawLines = parseArrayField<Record<string, unknown>>(req.body.lines, [])
    const rawDiscrepancies = parseArrayField<Record<string, unknown>>(req.body.discrepancies, [])
    const parsed = updatePrSchema.safeParse({
      ...req.body,
      lines: rawLines,
      discrepancies: rawDiscrepancies,
    })
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() })
      return
    }

    const files = (req.files ?? {}) as Record<string, Express.Multer.File[]>
    const sellerSalesInvoiceFile = files.seller_sales_invoice_file?.[0]
    const paymentReceiptFile = files.payment_receipt_file?.[0]

    const { data: purchaseOrder, error: purchaseOrderErr } = await supabase
      .from('purchase_orders')
      .select('id, supplier_id, status, purchase_order_lines(item_id, quantity, unit_price), purchase_receipts(id, status, purchase_receipt_lines(item_id, quantity))').eq('organization_id', orgId)
      .eq('id', existingReceipt.purchase_order_id)
      .maybeSingle()
    if (purchaseOrderErr) {
      res.status(500).json({ error: purchaseOrderErr.message })
      return
    }
    if (!purchaseOrder) {
      res.status(404).json({ error: 'Purchase order not found' })
      return
    }

    const poLineByItem = new Map(
      ((purchaseOrder.purchase_order_lines ?? []) as Array<{
        item_id?: string | null
        quantity?: number | string | null
        unit_price?: number | string | null
      }>).map((line) => [
        String(line.item_id ?? ''),
        {
          quantity: Math.max(
            Number(line.quantity ?? 0) -
              (receiptQuantityByItem(purchaseOrder.purchase_receipts, { excludeReceiptId: existingReceipt.id }).get(String(line.item_id ?? '')) ?? 0),
            0,
          ),
          unit_price: line.unit_price == null ? null : Number(line.unit_price),
        },
      ]),
    )

    const lines = parsed.data.lines.map((l) => ({
      item_id: l.item_id,
      quantity: l.quantity,
      unit_price: l.unit_price ?? null,
      line_total: l.unit_price !== undefined ? l.quantity * l.unit_price : null,
    }))
    const seenReceiptItems = new Set<string>()
    for (const line of lines) {
      if (seenReceiptItems.has(line.item_id)) {
        res.status(400).json({ error: 'Receipt items must not contain duplicates' })
        return
      }
      seenReceiptItems.add(line.item_id)
      const poLine = poLineByItem.get(line.item_id)
      if (!poLine) {
        res.status(400).json({ error: 'Receipt items must belong to the selected purchase order' })
        return
      }
      if (line.quantity > poLine.quantity) {
        res.status(400).json({ error: 'Receipt item quantity cannot exceed purchase order pending quantity' })
        return
      }
      line.unit_price = poLine.unit_price
      line.line_total = poLine.unit_price == null ? null : line.quantity * poLine.unit_price
    }

    const total = lines.reduce((s, l) => s + (l.line_total ?? 0), 0)
    const isItemPaid = Boolean(parsed.data.is_item_paid)
    const normalizedAmountPaid = isItemPaid ? Number(parsed.data.amount_paid ?? 0) : 0
    const paymentStatus =
      normalizedAmountPaid >= total && normalizedAmountPaid > 0
        ? 'PAID'
        : normalizedAmountPaid > 0
          ? 'PARTIAL PAID'
          : 'UNPAID'

    let receiptFilePath = existingReceipt.seller_sales_invoice_file_path ?? null
    let receiptFileName: string | null = null
    if (sellerSalesInvoiceFile) {
      try {
        receiptFilePath = await uploadReceiptDocument(existingReceipt.id, 'seller_sales_invoice', sellerSalesInvoiceFile)
        receiptFileName = sellerSalesInvoiceFile.originalname
      } catch (e) {
        res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to upload seller sales invoice file' })
        return
      }
    }

    let paymentReceiptPath = existingReceipt.payment_receipt_file_path ?? null
    let paymentReceiptName: string | null = null
    if (paymentReceiptFile) {
      try {
        paymentReceiptPath = await uploadReceiptDocument(existingReceipt.id, 'payment_receipt', paymentReceiptFile)
        paymentReceiptName = paymentReceiptFile.originalname
      } catch (e) {
        res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to upload payment receipt file' })
        return
      }
    }

    const { data: updatedReceipt, error: updateErr } = await supabase
      .from('purchase_receipts').update({
        received_at: parsed.data.received_at ?? undefined,
        seller_sales_invoice_number: parsed.data.seller_sales_invoice_number,
        notes: parsed.data.notes ?? null,
        total_amount: total,
        freight_charges: parsed.data.freight_charges ?? null,
        freight_paid_by: parsed.data.freight_paid_by ?? null,
        amount_paid: normalizedAmountPaid,
        is_item_paid: isItemPaid,
        payment_status: paymentStatus,
        seller_sales_invoice_file_path: receiptFilePath,
        ...(receiptFileName ? { seller_sales_invoice_file_name: receiptFileName } : {}),
        payment_receipt_file_path: paymentReceiptPath,
        ...(paymentReceiptName ? { payment_receipt_file_name: paymentReceiptName } : {}),
      })
      .eq('id', existingReceipt.id)
      .select('id, pr_number, seller_sales_invoice_number, status')
      .single()
    if (updateErr || !updatedReceipt) {
      res.status(500).json({ error: updateErr?.message ?? 'Failed to update purchase receipt' })
      return
    }

    const { error: deleteLinesErr } = await supabase.from('purchase_receipt_lines').delete().eq('organization_id', orgId).eq('purchase_receipt_id', existingReceipt.id)
    if (deleteLinesErr) {
      res.status(500).json({ error: deleteLinesErr.message })
      return
    }

    const { error: insertLinesErr } = await supabase.from('purchase_receipt_lines').insert(
      lines.map((line) =>
        withOrgId(orgId, {
          ...line,
          purchase_receipt_id: existingReceipt.id,
        }),
      ),
    )
    if (insertLinesErr) {
      res.status(500).json({ error: insertLinesErr.message })
      return
    }

    const { error: deleteDiscrepanciesErr } = await supabase
      .from('purchase_receipt_discrepancies')
      .delete()
      .eq('organization_id', orgId)
      .eq('purchase_receipt_id', existingReceipt.id)
    if (deleteDiscrepanciesErr) {
      res.status(500).json({ error: deleteDiscrepanciesErr.message })
      return
    }

    const discrepancies = parsed.data.discrepancies ?? []
    if (discrepancies.length > 0) {
      const { error: discrepancyErr } = await supabase.from('purchase_receipt_discrepancies').insert(
        discrepancies.map((row) =>
          withOrgId(orgId, {
            purchase_receipt_id: existingReceipt.id,
            issue_type: row.issue_type,
            item_id: row.item_id ?? null,
            sku: row.sku?.trim() || null,
            item_name: row.item_name?.trim() || null,
            po_unit_price: row.po_unit_price ?? null,
            seller_invoice_unit_price: row.seller_invoice_unit_price ?? null,
            po_quantity: row.po_quantity ?? null,
            seller_invoice_quantity: row.seller_invoice_quantity ?? null,
            quantity_received: row.quantity_received ?? null,
            rejection_quantity: row.rejection_quantity ?? null,
            notes: row.notes?.trim() || null,
          }),
        ),
      )
      if (discrepancyErr) {
        res.status(500).json({ error: discrepancyErr.message })
        return
      }
    }

    let stockEntryId: string | null = null
    try {
      stockEntryId = await syncPurchaseReceiptStockEntry(supabase, orgId, updatedReceipt, req.appUser)
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to sync stock entry for purchase receipt' })
      return
    }

    const { data: full } = await supabase
      .from('purchase_receipts')
      .select(`*, suppliers(*), purchase_orders(id, po_number), purchase_receipt_lines(*, items(*)), ${receiptDiscrepancySelect}`).eq('organization_id', orgId)
      .eq('id', existingReceipt.id)
      .single()

    res.json({ data: { ...full, stock_entry_id: stockEntryId } })
  },
)

purchaseRouter.post('/receipts/:id/approve', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: pr, error: gErr } = await supabase
    .from('purchase_receipts')
    .select('id, pr_number, seller_sales_invoice_number, status').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .single()
  if (gErr || !pr) {
    res.status(404).json({ error: 'Receipt not found' })
    return
  }
  if (pr.status !== 'pending_approval') {
    res.status(400).json({ error: 'Not pending approval' })
    return
  }
  const { data: updated, error: uErr } = await supabase
    .from('purchase_receipts').update({
      status: 'approved',
      approved_by: req.appUser.id,
      approved_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', pr.id)
    .select()
    .single()
  if (uErr) {
    res.status(500).json({ error: uErr.message })
    return
  }

  let stockEntryId: string
  try {
    stockEntryId = await createPurchaseReceiptStockEntry(supabase, orgId, updated, req.appUser)
  } catch (e) {
    await supabase
      .from('purchase_receipts').update({ status: 'pending_approval', approved_by: null, approved_at: null }).eq('organization_id', orgId).eq('id', pr.id)
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to create stock entry for purchase receipt' })
    return
  }

  res.json({ data: { ...updated, stock_entry_id: stockEntryId } })
})
