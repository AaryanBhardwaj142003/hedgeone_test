import { Router } from 'express'
import { z } from 'zod'
import multer from 'multer'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { financialYearBounds, journalEntryNumber, nextSequence } from '../lib/numbers.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const journalEntriesRouter = Router()
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } })

const journalEntrySelect =
  '*, suppliers(id, name, supplier_code), customers(id, name), employees(id, full_name, employee_code), purchase_orders(id, po_number), purchase_receipts(id, pr_number), purchase_invoices(id, pi_number), dispatch_sales_invoices(id, invoice_number), sales_orders(id, order_number), created_by_user:users!journal_entries_created_by_fkey(id, first_name, last_name, email)'

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_')
}

async function uploadJournalEntryFile(entryId: string, field: string, file: Express.Multer.File): Promise<string> {
  const supabase = getSupabaseAdmin()
  const path = `journal-entries/${entryId}/${field}/${Date.now()}-${sanitizeFileName(file.originalname)}`
  const { error } = await supabase.storage.from('seller-sales-invoice-documents').upload(path, file.buffer, {
    contentType: file.mimetype,
    upsert: false,
  })
  if (error) throw new Error(error.message)
  return path
}

async function assignJournalEntryNumber(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  orgId: string,
  transactionDate: Date,
): Promise<string> {
  const year = transactionDate.getFullYear()
  const seq = await nextSequence(supabase, orgId, `journal_entry:${year}`)
  return journalEntryNumber(year, seq)
}

async function withSignedFileUrls<T extends Record<string, unknown>>(entry: T): Promise<T & {
  payment_receipt_signed_url: string | null
  sales_invoice_signed_url: string | null
}> {
  const supabase = getSupabaseAdmin()
  const paymentPath = entry.payment_receipt_file_path ? String(entry.payment_receipt_file_path) : null
  const salesPath = entry.sales_invoice_file_path ? String(entry.sales_invoice_file_path) : null

  const [paymentSigned, salesSigned] = await Promise.all([
    paymentPath
      ? supabase.storage.from('seller-sales-invoice-documents').createSignedUrl(paymentPath, 60 * 15)
      : Promise.resolve({ data: null, error: null }),
    salesPath
      ? supabase.storage.from('seller-sales-invoice-documents').createSignedUrl(salesPath, 60 * 15)
      : Promise.resolve({ data: null, error: null }),
  ])

  return {
    ...entry,
    payment_receipt_signed_url: paymentSigned.data?.signedUrl ?? null,
    sales_invoice_signed_url: salesSigned.data?.signedUrl ?? null,
  }
}

function summarizeFinancialYear(rows: Array<{ direction?: string | null; amount?: number | null; transaction_date?: string | null }>) {
  const { start, end, label } = financialYearBounds()
  let incomingFunds = 0
  let outgoingFunds = 0
  for (const row of rows) {
    const date = row.transaction_date ? new Date(row.transaction_date) : null
    if (!date || Number.isNaN(date.getTime()) || date < start || date > end) continue
    const amount = Number(row.amount ?? 0)
    if (!Number.isFinite(amount)) continue
    if (row.direction === 'received') incomingFunds += amount
    if (row.direction === 'made') outgoingFunds += amount
  }
  return { incoming_funds: incomingFunds, outgoing_funds: outgoingFunds, financial_year_label: label }
}

journalEntriesRouter.get('/', requireRole('admin', 'accountant'), async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('journal_entries')
    .select(journalEntrySelect).eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  const rows = data ?? []
  res.json({ data: rows, summary: summarizeFinancialYear(rows) })
})

journalEntriesRouter.get('/:id', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('journal_entries')
    .select(journalEntrySelect).eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Journal entry not found' })
    return
  }
  const enriched = await withSignedFileUrls(data as Record<string, unknown>)
  res.json({ data: enriched })
})

const createJournalEntrySchema = z.object({
  direction: z.enum(['received', 'made']),
  entity_type: z.enum(['supplier', 'customer', 'employee', 'other']),
  supplier_id: z.string().uuid().optional().nullable(),
  customer_id: z.string().uuid().optional().nullable(),
  employee_id: z.string().uuid().optional().nullable(),
  other_name: z.string().trim().optional().nullable(),
  other_company: z.string().trim().optional().nullable(),
  other_designation: z.string().trim().optional().nullable(),
  other_phone_number: z.string().trim().optional().nullable(),
  other_note: z.string().trim().optional().nullable(),
  transaction_date: z.string().min(1),
  amount: z.coerce.number().positive(),
  description: z.string().trim().optional().nullable(),
  link_category: z
    .enum(['purchase', 'sale', 'maintenance', 'hr', 'business_event', 'miscellaneous'])
    .optional()
    .nullable(),
  purchase_order_id: z.string().uuid().optional().nullable(),
  purchase_receipt_id: z.string().uuid().optional().nullable(),
  purchase_invoice_id: z.string().uuid().optional().nullable(),
  dispatch_sales_invoice_id: z.string().uuid().optional().nullable(),
  sales_order_id: z.string().uuid().optional().nullable(),
})

journalEntriesRouter.post(
  '/',
  requireRole('admin', 'accountant'),
  upload.fields([
    { name: 'payment_receipt_file', maxCount: 1 },
    { name: 'sales_invoice_file', maxCount: 1 },
  ]),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    if (!req.appUser) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const parsed = createJournalEntrySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() })
      return
    }

    const transactionDate = new Date(parsed.data.transaction_date)
    if (Number.isNaN(transactionDate.getTime())) {
      res.status(400).json({ error: 'Transaction date is invalid' })
      return
    }

    const {
      direction,
      entity_type,
      supplier_id,
      customer_id,
      employee_id,
      other_name,
      other_company,
      other_designation,
      other_phone_number,
      other_note,
      amount,
      description,
      link_category,
      purchase_order_id,
      purchase_receipt_id,
      purchase_invoice_id,
      dispatch_sales_invoice_id,
      sales_order_id,
    } = parsed.data

    if (entity_type === 'supplier' && !supplier_id) {
      res.status(400).json({ error: 'Supplier is required for supplier entity type' })
      return
    }
    if (entity_type === 'customer' && !customer_id) {
      res.status(400).json({ error: 'Customer is required for customer entity type' })
      return
    }
    if (entity_type === 'employee' && !employee_id) {
      res.status(400).json({ error: 'Employee is required for employee entity type' })
      return
    }
    if (entity_type === 'other') {
      if (!other_name?.trim()) {
        res.status(400).json({ error: 'Name is required for other entity type' })
        return
      }
      if (!other_phone_number?.trim()) {
        res.status(400).json({ error: 'Phone number is required for other entity type' })
        return
      }
    }

    if (link_category === 'purchase') {
      const linkCount =
        Number(Boolean(purchase_order_id)) + Number(Boolean(purchase_receipt_id)) + Number(Boolean(purchase_invoice_id))
      if (linkCount > 1) {
        res.status(400).json({ error: 'Choose at most one purchase link: PO, PR, or PI' })
        return
      }
    }

    if (link_category === 'sale') {
      const linkCount = Number(Boolean(dispatch_sales_invoice_id)) + Number(Boolean(sales_order_id))
      if (linkCount > 1) {
        res.status(400).json({ error: 'Choose at most one sale link: Sales Invoice or Proforma Invoice' })
        return
      }
    }

    const supabase = getSupabaseAdmin()

    if (supplier_id) {
      const { data, error } = await supabase.from('suppliers').select('id').eq('organization_id', orgId).eq('id', supplier_id).maybeSingle()
      if (error) {
        res.status(500).json({ error: error.message })
        return
      }
      if (!data) {
        res.status(404).json({ error: 'Supplier not found' })
        return
      }
    }
    if (customer_id) {
      const { data, error } = await supabase.from('customers').select('id').eq('organization_id', orgId).eq('id', customer_id).maybeSingle()
      if (error) {
        res.status(500).json({ error: error.message })
        return
      }
      if (!data) {
        res.status(404).json({ error: 'Customer not found' })
        return
      }
    }
    if (employee_id) {
      const { data, error } = await supabase.from('employees').select('id').eq('organization_id', orgId).eq('id', employee_id).maybeSingle()
      if (error) {
        res.status(500).json({ error: error.message })
        return
      }
      if (!data) {
        res.status(404).json({ error: 'Employee not found' })
        return
      }
    }

    const entryId = crypto.randomUUID()
    const files = req.files as { payment_receipt_file?: Express.Multer.File[]; sales_invoice_file?: Express.Multer.File[] } | undefined
    const paymentReceiptFile = files?.payment_receipt_file?.[0]
    const salesInvoiceFile = files?.sales_invoice_file?.[0]

    let paymentReceiptPath: string | null = null
    let salesInvoicePath: string | null = null
    try {
      if (paymentReceiptFile) {
        paymentReceiptPath = await uploadJournalEntryFile(entryId, 'payment-receipt', paymentReceiptFile)
      }
      if (salesInvoiceFile) {
        salesInvoicePath = await uploadJournalEntryFile(entryId, 'sales-invoice', salesInvoiceFile)
      }
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to upload files' })
      return
    }

    const journalEntryNo = await assignJournalEntryNumber(supabase, orgId, transactionDate)
    const { data: entry, error: entryErr } = await supabase
      .from('journal_entries')
      .insert(withOrgId(orgId, {
        id: entryId,
        journal_entry_number: journalEntryNo,
        direction,
        entity_type,
        supplier_id: supplier_id ?? null,
        customer_id: customer_id ?? null,
        employee_id: employee_id ?? null,
        other_name: other_name?.trim() || null,
        other_company: other_company?.trim() || null,
        other_designation: other_designation?.trim() || null,
        other_phone_number: other_phone_number?.trim() || null,
        other_note: other_note?.trim() || null,
        transaction_date: transactionDate.toISOString(),
        amount,
        description: description?.trim() || null,
        payment_receipt_file_path: paymentReceiptPath,
        payment_receipt_file_name: paymentReceiptFile?.originalname ?? null,
        sales_invoice_file_path: salesInvoicePath,
        sales_invoice_file_name: salesInvoiceFile?.originalname ?? null,
        link_category: link_category ?? null,
        purchase_order_id: purchase_order_id ?? null,
        purchase_receipt_id: purchase_receipt_id ?? null,
        purchase_invoice_id: purchase_invoice_id ?? null,
        dispatch_sales_invoice_id: dispatch_sales_invoice_id ?? null,
        sales_order_id: sales_order_id ?? null,
        created_by: req.appUser.id,
      }))
      .select(journalEntrySelect)
      .single()

    if (entryErr || !entry) {
      res.status(500).json({ error: entryErr?.message ?? 'Failed to create journal entry' })
      return
    }

    res.status(201).json({ data: entry })
  },
)
