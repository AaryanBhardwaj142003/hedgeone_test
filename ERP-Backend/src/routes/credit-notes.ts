import { Router } from 'express'
import { z } from 'zod'
import multer from 'multer'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { buildCreditNoteHtml } from '../lib/credit-note-html.js'
import { htmlToPdfBuffer } from '../lib/render-proforma-pdf.js'
import { creditNoteNumber, financialYearLabel, formatOrderBase, nextSequence, stockEntryNumber } from '../lib/numbers.js'
import { inrRupeesToWords } from '../lib/inr-words.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const creditNotesRouter = Router()
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } })

const HALF_GST_RATE = 0.025

const creditNoteSelect =
  '*, customers(id, name, gst_number, billing_address, shipping_address, phone, state), dispatch_sales_invoices(id, invoice_number, created_at), created_by_user:users!credit_notes_created_by_fkey(id, first_name, last_name, email), credit_note_lines(*, items(id, sku, name, hsn, uom))'

const createLineSchema = z.object({
  item_id: z.string().uuid().optional().nullable(),
  sku: z.string().optional().nullable(),
  item_name: z.string().trim().min(1),
  quantity: z.number().positive(),
  unit_price: z.number().nonnegative(),
  return_received: z.boolean().optional().default(false),
})

const formBooleanSchema = z.preprocess((value) => {
  if (value === true || value === 1 || value === '1' || value === 'true') return true
  return false
}, z.boolean())

const createCreditNoteSchema = z.object({
  dispatch_sales_invoice_id: z.string().uuid(),
  has_customer_debit_note: formBooleanSchema.optional().default(false),
  customer_debit_note_number: z.string().trim().optional().nullable(),
  lines: z.array(createLineSchema).min(1),
})

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_')
}

async function uploadCustomerDebitNoteFile(creditNoteId: string, file: Express.Multer.File): Promise<string> {
  const supabase = getSupabaseAdmin()
  const path = `credit-notes/${creditNoteId}/${Date.now()}-${sanitizeFileName(file.originalname)}`
  const { error } = await supabase.storage.from('seller-sales-invoice-documents').upload(path, file.buffer, {
    contentType: file.mimetype,
    upsert: false,
  })
  if (error) throw new Error(error.message)
  return path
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

async function buildCreditNoteDocument(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  orgId: string,
  creditNoteId: string,
): Promise<string> {
  const { data, error } = await supabase.from('credit_notes').select(creditNoteSelect).eq('organization_id', orgId).eq('id', creditNoteId).maybeSingle()
  if (error) throw new Error(error.message)
  if (!data) throw new Error('Credit note not found')

  const customer = data.customers as {
    name?: string | null
    billing_address?: string | null
    shipping_address?: string | null
    gst_number?: string | null
    phone?: string | null
    state?: string | null
  } | null
  const salesInvoice = data.dispatch_sales_invoices as { invoice_number?: string | null; created_at?: string | null } | null
  const companyData = await loadDefaultCompanyData(supabase, orgId)
  const lines = ((data.credit_note_lines ?? []) as Array<{
    item_name?: string | null
    quantity?: number | string | null
    uom?: string | null
    unit_price?: number | string | null
    line_total?: number | string | null
    hsn?: string | null
    items?: { uom?: string | null } | null
    sort_index?: number | null
  }>).sort((a, b) => Number(a.sort_index ?? 0) - Number(b.sort_index ?? 0))

  return buildCreditNoteHtml({
    cnNumber: String(data.cn_number ?? ''),
    creditNoteDate: new Date(String(data.credit_note_date ?? new Date().toISOString().slice(0, 10))),
    customerName: customer?.name ?? '—',
    customerAddress: customer?.billing_address ?? customer?.shipping_address ?? null,
    customerGstin: customer?.gst_number ?? null,
    customerState: customer?.state ?? null,
    customerMobile: customer?.phone ?? null,
    salesInvoiceNumber: salesInvoice?.invoice_number ?? null,
    salesInvoiceDate: salesInvoice?.created_at ? String(salesInvoice.created_at).slice(0, 10) : null,
    customerDebitNoteNumber: (data.customer_debit_note_number as string | null) ?? null,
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

async function createCreditNoteStockEntry(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  orgId: string,
  creditNote: { id: string; cn_number?: string | null },
  lines: Array<{ item_id: string; quantity: number }>,
  actor: NonNullable<OrgAuthedRequest['appUser']>,
): Promise<string | null> {
  if (lines.length === 0) return null

  const year = new Date().getFullYear()
  const root = await nextSequence(supabase, orgId, `se:cn:${year}`)
  const sequenceBase = formatOrderBase(year, root)
  const sub = await nextSequence(supabase, orgId, `se:${sequenceBase}`)
  const actorName = `${actor.firstName ?? ''} ${actor.lastName ?? ''}`.trim() || actor.email

  const { data: stockEntry, error: stockEntryErr } = await supabase
    .from('stock_entries')
    .insert(withOrgId(orgId, {
      se_number: stockEntryNumber(sequenceBase, sub),
      credit_note_id: creditNote.id,
      purpose: 'credit_note_return',
      sequence_base: sequenceBase,
      sub_index: sub,
      store_employee_name: actorName,
      notes: `Return received against credit note ${creditNote.cn_number ?? creditNote.id}`,
      created_by: actor.id,
    }))
    .select('id')
    .single()
  if (stockEntryErr || !stockEntry) {
    throw new Error(stockEntryErr?.message ?? 'Failed to create credit note stock entry')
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

creditNotesRouter.get('/', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  let query = supabase.from('credit_notes').select(creditNoteSelect).eq('organization_id', orgId).order('created_at', { ascending: false })

  const dispatchSalesInvoiceId =
    typeof req.query.dispatch_sales_invoice_id === 'string' ? req.query.dispatch_sales_invoice_id : null
  if (dispatchSalesInvoiceId) {
    query = query.eq('dispatch_sales_invoice_id', dispatchSalesInvoiceId)
  }

  const { data, error } = await query
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

creditNotesRouter.get('/:id', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase.from('credit_notes').select(creditNoteSelect).eq('organization_id', orgId).eq('id', req.params.id).maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Credit note not found' })
    return
  }
  res.json({ data })
})

creditNotesRouter.get('/:id/preview', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  try {
    const supabase = getSupabaseAdmin()
    const html = await buildCreditNoteDocument(supabase, orgId, req.params.id)
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.send(html)
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to render credit note preview' })
  }
})

creditNotesRouter.get('/:id/pdf', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  try {
    const supabase = getSupabaseAdmin()
    const html = await buildCreditNoteDocument(supabase, orgId, req.params.id)
    const pdf = await htmlToPdfBuffer(html)
    const { data } = await supabase.from('credit_notes').select('cn_number').eq('organization_id', orgId).eq('id', req.params.id).maybeSingle()
    const safeName = String(data?.cn_number ?? req.params.id).replace(/[^a-zA-Z0-9._-]/g, '_')
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `inline; filename="${safeName}.pdf"`)
    res.send(pdf)
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to render credit note PDF' })
  }
})

creditNotesRouter.post(
  '/',
  requireRole('admin', 'accountant'),
  upload.single('customer_debit_note_file'),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    if (!req.appUser) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const rawBody = { ...req.body }
    if (typeof rawBody.lines === 'string') {
      try {
        rawBody.lines = JSON.parse(rawBody.lines)
      } catch {
        res.status(400).json({ error: 'Invalid lines payload' })
        return
      }
    }

    const parsed = createCreditNoteSchema.safeParse(rawBody)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() })
      return
    }

    if (parsed.data.has_customer_debit_note && !parsed.data.customer_debit_note_number?.trim()) {
      res.status(400).json({ error: 'Customer debit note number is required when adding customer debit note' })
      return
    }

    const supabase = getSupabaseAdmin()
    const { data: salesInvoice, error: salesInvoiceErr } = await supabase
      .from('dispatch_sales_invoices')
      .select('id, invoice_number, status, customer_id, dispatch_sales_invoice_lines(item_id, item_sku, item_name, quantity, unit_price)').eq('organization_id', orgId)
      .eq('id', parsed.data.dispatch_sales_invoice_id)
      .maybeSingle()
    if (salesInvoiceErr) {
      res.status(500).json({ error: salesInvoiceErr.message })
      return
    }
    if (!salesInvoice) {
      res.status(404).json({ error: 'Sales invoice not found' })
      return
    }
    if (salesInvoice.status === 'cancelled') {
      res.status(400).json({ error: 'Cancelled sales invoices cannot have credit notes' })
      return
    }
    if (!salesInvoice.customer_id) {
      res.status(400).json({ error: 'Sales invoice has no linked customer' })
      return
    }

    const invoiceLines = (salesInvoice.dispatch_sales_invoice_lines ?? []) as Array<{
      item_id: string
      item_sku?: string | null
      item_name?: string | null
      quantity?: number | null
      unit_price?: number | null
    }>
    const invoiceLineByItem = new Map(invoiceLines.map((line) => [String(line.item_id), line]))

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

    const normalizedLines: Array<{
      item_id: string | null
      sku: string | null
      item_name: string
      quantity: number
      uom: string
      unit_price: number
      line_total: number
      hsn: string | null
      return_received: boolean
      sort_index: number
    }> = []

    for (const [index, line] of parsed.data.lines.entries()) {
      const invoiceLine = line.item_id ? invoiceLineByItem.get(line.item_id) : null
      if (!invoiceLine) {
        res.status(400).json({ error: `Item ${line.item_name} is not on the selected sales invoice` })
        return
      }
      const maxQty = Number(invoiceLine.quantity ?? 0)
      const quantity = Number(line.quantity)
      if (quantity > maxQty) {
        res.status(400).json({ error: `Quantity for ${line.item_name} cannot exceed sales invoice quantity (${maxQty})` })
        return
      }
      const item = line.item_id ? itemMap.get(line.item_id) : null
      const unitPrice = Number(line.unit_price)
      const lineTotal = Math.round(quantity * unitPrice * 100) / 100
      normalizedLines.push({
        item_id: line.item_id ?? null,
        sku: line.sku?.trim() || item?.sku || invoiceLine.item_sku || null,
        item_name: line.item_name.trim(),
        quantity,
        uom: item?.uom ?? 'Pcs.',
        unit_price: unitPrice,
        line_total: lineTotal,
        hsn: item?.hsn ?? null,
        return_received: Boolean(line.return_received),
        sort_index: index,
      })
    }

    const subtotal = normalizedLines.reduce((sum, line) => sum + line.line_total, 0)
    const cgstAmount = Math.round(subtotal * HALF_GST_RATE * 100) / 100
    const sgstAmount = Math.round(subtotal * HALF_GST_RATE * 100) / 100
    const grandTotal = Math.round((subtotal + cgstAmount + sgstAmount) * 100) / 100
    const roundedTotal = Math.round(grandTotal)
    const totalQty = normalizedLines.reduce((sum, line) => sum + line.quantity, 0)

    const creditNoteDate = new Date()
    const fy = financialYearLabel(creditNoteDate)
    const seq = await nextSequence(supabase, orgId, `credit_note:${fy}`)
    const cnNumber = creditNoteNumber(fy, seq)
    const creditNoteId = crypto.randomUUID()

    const debitNoteFile = req.file
    let debitNotePath: string | null = null
    if (debitNoteFile) {
      try {
        debitNotePath = await uploadCustomerDebitNoteFile(creditNoteId, debitNoteFile)
      } catch (e) {
        res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to upload customer debit note file' })
        return
      }
    }

    const { data: creditNote, error: creditNoteErr } = await supabase
      .from('credit_notes')
      .insert(withOrgId(orgId, {
        id: creditNoteId,
        cn_number: cnNumber,
        credit_note_date: creditNoteDate.toISOString().slice(0, 10),
        customer_id: salesInvoice.customer_id,
        dispatch_sales_invoice_id: salesInvoice.id,
        customer_debit_note_number: parsed.data.has_customer_debit_note
          ? parsed.data.customer_debit_note_number?.trim() || null
          : null,
        customer_debit_note_file_path: debitNotePath,
        customer_debit_note_file_name: debitNoteFile?.originalname ?? null,
        subtotal,
        cgst_amount: cgstAmount,
        sgst_amount: sgstAmount,
        grand_total: grandTotal,
        rounded_total: roundedTotal,
        total_qty: totalQty,
        amount_in_words: inrRupeesToWords(Math.abs(roundedTotal)),
        created_by: req.appUser.id,
      }))
      .select('id, cn_number')
      .single()
    if (creditNoteErr || !creditNote) {
      res.status(500).json({ error: creditNoteErr?.message ?? 'Failed to create credit note' })
      return
    }

    const { error: linesErr } = await supabase.from('credit_note_lines').insert(
      normalizedLines.map((line) =>
        withOrgId(orgId, {
          credit_note_id: creditNote.id,
          item_id: line.item_id,
          sku: line.sku,
          item_name: line.item_name,
          quantity: line.quantity,
          uom: line.uom,
          unit_price: line.unit_price,
          line_total: line.line_total,
          hsn: line.hsn,
          return_received: line.return_received,
          sort_index: line.sort_index,
        }),
      ),
    )
    if (linesErr) {
      await supabase.from('credit_notes').delete().eq('organization_id', orgId).eq('id', creditNote.id)
      res.status(500).json({ error: linesErr.message })
      return
    }

    const returnLines = normalizedLines.filter((line) => line.return_received && line.item_id)
    if (returnLines.length > 0) {
      try {
        await createCreditNoteStockEntry(
          supabase,
          orgId,
          creditNote,
          returnLines.map((line) => ({ item_id: String(line.item_id), quantity: line.quantity })),
          req.appUser,
        )
      } catch (e) {
        await supabase.from('credit_notes').delete().eq('organization_id', orgId).eq('id', creditNote.id)
        res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to create stock entry for returned items' })
        return
      }
    }

    const { data: full, error: fullErr } = await supabase.from('credit_notes').select(creditNoteSelect).eq('organization_id', orgId).eq('id', creditNote.id).single()
    if (fullErr) {
      res.status(500).json({ error: fullErr.message })
      return
    }

    res.status(201).json({ data: full })
  },
)
