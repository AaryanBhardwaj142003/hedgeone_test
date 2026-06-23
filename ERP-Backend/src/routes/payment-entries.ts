import { Router } from 'express'
import { z } from 'zod'
import multer from 'multer'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { refreshSalesOrderPaymentStatus } from '../services/salesOrderCompletion.js'
import { nextSequence, paymentNumber } from '../lib/numbers.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const paymentEntriesRouter = Router()
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } })

const GE_CAP = 50_000

const paymentEntrySelect =
  '*, suppliers(id, name, supplier_code), customers(id, name), purchase_invoices(id, pi_number), purchase_receipts(id, pr_number), sales_invoices(id, invoice_number), created_by_user:users!payments_recorded_by_fkey(id, first_name, last_name, email)'

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_')
}

async function uploadPaymentEntryReceipt(entryId: string, file: Express.Multer.File): Promise<string> {
  const supabase = getSupabaseAdmin()
  const path = `payment-entries/${entryId}/${Date.now()}-${sanitizeFileName(file.originalname)}`
  const { error } = await supabase.storage.from('seller-sales-invoice-documents').upload(path, file.buffer, {
    contentType: file.mimetype,
    upsert: false,
  })
  if (error) throw new Error(error.message)
  return path
}

async function assignPaymentEntryNumber(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  orgId: string,
  paymentDate: Date,
): Promise<string> {
  const year = paymentDate.getFullYear()
  const seq = await nextSequence(supabase, orgId, `payment:${year}`)
  return paymentNumber(year, seq)
}

paymentEntriesRouter.get('/', requireRole('admin', 'accountant'), async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('payment_entries')
    .select(paymentEntrySelect).eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

paymentEntriesRouter.get('/:id', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('payment_entries')
    .select(paymentEntrySelect).eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Payment entry not found' })
    return
  }
  res.json({ data })
})

const createPaymentEntrySchema = z.object({
  amount: z.coerce.number().positive(),
  payment_date: z.string().min(1),
  supplier_id: z.string().uuid().optional().nullable(),
  customer_id: z.string().uuid().optional().nullable(),
  entity_name: z.string().trim().optional().nullable(),
  purchase_invoice_id: z.string().uuid().optional().nullable(),
  deposited_name_on_account: z.string().trim().min(1),
  deposited_bank_name: z.string().trim().min(1),
  deposited_account_number: z.string().trim().min(1),
  deposited_ifsc_code: z.string().trim().min(1),
})

paymentEntriesRouter.post(
  '/',
  requireRole('admin', 'accountant'),
  upload.single('payment_receipt_file'),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    if (!req.appUser) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }

    const parsed = createPaymentEntrySchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() })
      return
    }

    const paymentDate = new Date(parsed.data.payment_date)
    if (Number.isNaN(paymentDate.getTime())) {
      res.status(400).json({ error: 'Payment date is invalid' })
      return
    }

    const supplierId = parsed.data.supplier_id ?? null
    const customerId = parsed.data.customer_id ?? null
    const entityName = parsed.data.entity_name?.trim() || null
    const purchaseInvoiceId = parsed.data.purchase_invoice_id ?? null
    const entityCount = Number(Boolean(supplierId)) + Number(Boolean(customerId)) + Number(Boolean(entityName))
    if (entityCount !== 1) {
      res.status(400).json({ error: 'Choose exactly one entity: supplier, customer, or other entity name' })
      return
    }

    const supabase = getSupabaseAdmin()
    let linkedPurchaseInvoice: { id: string; supplier_id: string; status: string } | null = null
    if (purchaseInvoiceId) {
      if (customerId) {
        res.status(400).json({ error: 'Purchase invoice can only be linked to a supplier or other entity payment' })
        return
      }

      const { data: purchaseInvoice, error: purchaseInvoiceErr } = await supabase
        .from('purchase_invoices')
        .select('id, supplier_id, status').eq('organization_id', orgId)
        .eq('id', purchaseInvoiceId)
        .maybeSingle()
      if (purchaseInvoiceErr) {
        res.status(500).json({ error: purchaseInvoiceErr.message })
        return
      }
      if (!purchaseInvoice) {
        res.status(404).json({ error: 'Purchase invoice not found' })
        return
      }
      if (purchaseInvoice.status === 'cancelled') {
        res.status(400).json({ error: 'Cancelled purchase invoices cannot be linked to a payment entry' })
        return
      }
      if (supplierId && String(purchaseInvoice.supplier_id ?? '') !== supplierId) {
        res.status(400).json({ error: 'Selected entity must match the linked purchase invoice supplier' })
        return
      }

      const { data: existingPayment, error: existingPaymentErr } = await supabase
        .from('payment_entries')
        .select('id').eq('organization_id', orgId)
        .eq('purchase_invoice_id', purchaseInvoice.id)
        .maybeSingle()
      if (existingPaymentErr) {
        res.status(500).json({ error: existingPaymentErr.message })
        return
      }
      if (existingPayment) {
        res.status(400).json({ error: 'A payment entry has already been recorded for this purchase invoice' })
        return
      }

      linkedPurchaseInvoice = {
        id: String(purchaseInvoice.id),
        supplier_id: String(purchaseInvoice.supplier_id),
        status: String(purchaseInvoice.status),
      }
    }

    if (supplierId) {
      const { data: supplier, error: supplierErr } = await supabase.from('suppliers').select('id').eq('organization_id', orgId).eq('id', supplierId).maybeSingle()
      if (supplierErr) {
        res.status(500).json({ error: supplierErr.message })
        return
      }
      if (!supplier) {
        res.status(404).json({ error: 'Supplier not found' })
        return
      }
    }
    if (customerId) {
      const { data: customer, error: customerErr } = await supabase.from('customers').select('id').eq('organization_id', orgId).eq('id', customerId).maybeSingle()
      if (customerErr) {
        res.status(500).json({ error: customerErr.message })
        return
      }
      if (!customer) {
        res.status(404).json({ error: 'Customer not found' })
        return
      }
    }

    const entryId = crypto.randomUUID()
    const paymentReceiptFile = req.file
    let paymentReceiptPath: string | null = null
    if (paymentReceiptFile) {
      try {
        paymentReceiptPath = await uploadPaymentEntryReceipt(entryId, paymentReceiptFile)
      } catch (e) {
        res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to upload payment receipt file' })
        return
      }
    }

    const paymentEntryNumber = await assignPaymentEntryNumber(supabase, orgId, paymentDate)
    const resolvedSupplierId = supplierId ?? linkedPurchaseInvoice?.supplier_id ?? null
    const { data: entry, error: entryErr } = await supabase
      .from('payment_entries')
      .insert(withOrgId(orgId, {
        id: entryId,
        target: linkedPurchaseInvoice ? 'purchase_invoice' : 'payment_entry',
        purchase_invoice_id: linkedPurchaseInvoice?.id ?? null,
        payment_entry_number: paymentEntryNumber,
        amount: parsed.data.amount,
        payment_date: paymentDate.toISOString(),
        supplier_id: resolvedSupplierId,
        customer_id: customerId,
        entity_name: entityName,
        deposited_name_on_account: parsed.data.deposited_name_on_account,
        deposited_bank_name: parsed.data.deposited_bank_name,
        deposited_account_number: parsed.data.deposited_account_number,
        deposited_ifsc_code: parsed.data.deposited_ifsc_code,
        payment_receipt_file_path: paymentReceiptPath,
        payment_receipt_file_name: paymentReceiptFile?.originalname ?? null,
        recorded_by: req.appUser.id,
      }))
      .select(paymentEntrySelect)
      .single()

    if (entryErr || !entry) {
      res.status(500).json({ error: entryErr?.message ?? 'Failed to create payment entry' })
      return
    }

    res.status(201).json({ data: entry })
  },
)

const customerSchema = z.object({
  sales_invoice_id: z.string().uuid(),
  amount: z.number().positive(),
  payment_method: z.string().optional(),
  reference_number: z.string().optional(),
  notes: z.string().optional(),
})

paymentEntriesRouter.post('/customer', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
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

paymentEntriesRouter.post('/supplier', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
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

paymentEntriesRouter.post('/general', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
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
