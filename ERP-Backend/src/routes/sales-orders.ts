import { Router } from 'express'
import { z } from 'zod'
import multer from 'multer'
import { resolveProformaCompany } from '../lib/default-invoice-profiles.js'
import { buildProformaInvoiceHtml } from '../lib/proforma-html.js'
import { htmlToPdfBuffer } from '../lib/render-proforma-pdf.js'
import { getSupabaseAdmin } from '../lib/supabase.js'
import {
  formatOrderBase,
  nextSequence,
  salesOrderNumber,
} from '../lib/numbers.js'
import { isErpAdmin, requirePermission, requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const salesOrdersRouter = Router()
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } })

const lineSchema = z.object({
  item_id: z.string().uuid(),
  line_kind: z.enum(['stock', 'service']).default('stock'),
  quantity: z.number().positive(),
  unit_price: z.number().optional(),
})

const createSoSchema = z.object({
  customer_id: z.string().uuid(),
  /** Calendar date YYYY-MM-DD; optional, defaults to today. Server enforces today − 7d … today (local). */
  order_date: z.string().optional(),
  delivery_date: z.string().optional(),
  notes: z.string().optional(),
  lines: z.array(lineSchema).min(1),
})

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_')
}

const ISO_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

function parseLocalDateOnly(ymd: string): Date | null {
  const t = ymd.trim()
  if (!ISO_DATE_ONLY.test(t)) return null
  const [y, m, d] = t.split('-').map(Number)
  const dt = new Date(y, m - 1, d)
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null
  return startOfLocalDay(dt)
}

function toLocalYmd(d: Date): string {
  const y = d.getFullYear()
  const mo = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${mo}-${day}`
}

/** Midday UTC for a calendar date so timestamptz preserves the intended civil date across zones. */
function orderDateToIsoTimestamptz(ymd: string): string {
  const [y, mo, d] = ymd.split('-').map(Number)
  return new Date(Date.UTC(y, mo - 1, d, 12, 0, 0)).toISOString()
}

function validateOrderDate(ymd: string | undefined): { ok: true; ymd: string } | { ok: false; error: string } {
  const today = startOfLocalDay(new Date())
  const min = new Date(today)
  min.setDate(min.getDate() - 7)
  const chosen = ymd?.trim() ? parseLocalDateOnly(ymd) : today
  if (!chosen) {
    return { ok: false, error: 'Invalid order date. Use YYYY-MM-DD.' }
  }
  if (chosen.getTime() > today.getTime()) {
    return { ok: false, error: 'Order date cannot be after today.' }
  }
  if (chosen.getTime() < min.getTime()) {
    return { ok: false, error: 'Order date cannot be more than 7 days before today.' }
  }
  return { ok: true, ymd: toLocalYmd(chosen) }
}

salesOrdersRouter.get('/', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const status = req.query.status as string | undefined
  let q = supabase
    .from('sales_orders')
    .select('*, customers(*), sales_order_lines(*, items(*))').eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (status) q = q.eq('status', status)
  const { data, error } = await q
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

/** Chromium renders inline-styled HTML — matches preview without client html2canvas/Tailwind limits. */
salesOrdersRouter.get('/:id/proforma-pdf', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data: order, error } = await supabase
    .from('sales_orders')
    .select('*, customers(*), sales_order_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!order) {
    res.status(404).json({ error: 'Sales order not found' })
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

  const cust = order.customers as {
    name?: string
    billing_address?: string | null
    gst_number?: string | null
    phone?: string | null
  } | null

  const linesRaw = (order.sales_order_lines ?? []) as Array<{
    quantity: number
    unit_price: number | null
    line_total: number | null
    items?: { sku?: string; name?: string; hsn?: string | null; uom?: string | null } | null
  }>

  const proformaLines = linesRaw.map((line) => {
    const it = line.items
    return {
      sku: it?.sku ?? '—',
      name: it?.name ?? '—',
      hsn: it?.hsn?.trim() ? it.hsn.trim() : null,
      uom: it?.uom?.trim() ? it.uom.trim() : null,
      quantity: line.quantity,
      unit_price: line.unit_price,
      line_total: line.line_total,
    }
  })

  try {
    const company = await resolveProformaCompany(supabase)
    const html = buildProformaInvoiceHtml({
      salesOrderNumber: order.order_number as string,
      documentDate,
      validUntil,
      customerName: cust?.name ?? '—',
      billingAddress: cust?.billing_address ?? null,
      gstNumber: cust?.gst_number ?? null,
      phone: cust?.phone ?? null,
      lines: proformaLines,
      company,
    })
    const pdf = await htmlToPdfBuffer(html)
    const safeName = String(order.order_number).replace(/[^\w.-]+/g, '_')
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

salesOrdersRouter.get('/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('sales_orders')
    .select('*, customers(*), sales_order_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Sales order not found' })
    return
  }
  res.json({ data })
})

salesOrdersRouter.get('/:id/purchase-order-url', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data: so, error } = await supabase
    .from('sales_orders')
    .select('id, po_number, po_file_path, po_file_name').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!so) {
    res.status(404).json({ error: 'Sales order not found' })
    return
  }
  if (!so.po_file_path) {
    res.status(404).json({ error: 'Purchase order file not uploaded for this sales order' })
    return
  }
  const signed = await supabase.storage.from('sales-order-po').createSignedUrl(String(so.po_file_path), 60 * 15)
  if (signed.error || !signed.data?.signedUrl) {
    res.status(500).json({ error: signed.error?.message ?? 'Failed to create PO preview URL' })
    return
  }
  res.json({
    data: {
      po_number: so.po_number ?? null,
      po_file_name: so.po_file_name ?? null,
      signed_url: signed.data.signedUrl,
    },
  })
})

salesOrdersRouter.post(
  '/:id/purchase-order',
  requireRole('admin', 'sales', 'accountant'),
  upload.single('po_file'),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    const poNumber = typeof req.body?.po_number === 'string' ? req.body.po_number.trim() : ''
    const file = req.file

    if (!file) {
      res.status(400).json({ error: 'PO file is required' })
      return
    }
    if (!poNumber) {
      res.status(400).json({ error: 'PO number is required when uploading PO file' })
      return
    }

    const supabase = getSupabaseAdmin()
    const { data: so, error: soErr } = await supabase
      .from('sales_orders')
      .select('id, sequence_base').eq('organization_id', orgId)
      .eq('id', req.params.id)
      .maybeSingle()
    if (soErr) {
      res.status(500).json({ error: soErr.message })
      return
    }
    if (!so) {
      res.status(404).json({ error: 'Sales order not found' })
      return
    }

    const path = `${so.id}/${Date.now()}-${sanitizeFileName(file.originalname)}`
    const uploadRes = await supabase.storage.from('sales-order-po').upload(path, file.buffer, {
      contentType: file.mimetype,
      upsert: false,
    })
    if (uploadRes.error) {
      res.status(500).json({ error: uploadRes.error.message })
      return
    }

    const { data: updated, error: upErr } = await supabase
      .from('sales_orders').update({
        po_number: poNumber,
        po_file_path: path,
        po_file_name: file.originalname,
      }).eq('organization_id', orgId).eq('id', so.id)
      .select('*')
      .single()
    if (upErr) {
      res.status(500).json({ error: upErr.message })
      return
    }

    res.json({ data: updated })
  },
)

salesOrdersRouter.post('/', requirePermission('sales.orders.create'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = createSoSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const orderDateCheck = validateOrderDate(parsed.data.order_date)
  if (!orderDateCheck.ok) {
    res.status(400).json({ error: orderDateCheck.error })
    return
  }

  const supabase = getSupabaseAdmin()
  const year = new Date().getFullYear()
  const seqN = await nextSequence(supabase, orgId, `order:${year}`)
  const sequenceBase = formatOrderBase(year, seqN)
  const orderNumber = salesOrderNumber(sequenceBase)

  const lines = parsed.data.lines.map((l) => {
    const lineTotal =
      l.unit_price !== undefined ? Number(l.quantity) * Number(l.unit_price) : null
    return {
      item_id: l.item_id,
      line_kind: l.line_kind,
      quantity: l.quantity,
      unit_price: l.unit_price ?? null,
      line_total: lineTotal,
    }
  })
  const subtotal = lines.reduce((s, l) => s + (l.line_total ?? 0), 0)
  const GST_RATE = 0.18
  const gstAmount = Math.round(subtotal * GST_RATE * 100) / 100
  const totalAmount = Math.round((subtotal + gstAmount) * 100) / 100

  const admin = isErpAdmin(req)
  const status = admin ? 'pending_work_order' : 'pending_approval'

  const insertRow = {
    order_number: orderNumber,
    sequence_base: sequenceBase,
    customer_id: parsed.data.customer_id,
    status,
    order_date: orderDateToIsoTimestamptz(orderDateCheck.ymd),
    delivery_date: parsed.data.delivery_date ?? null,
    notes: parsed.data.notes ?? null,
    total_amount: totalAmount,
    created_by: req.appUser.id,
    approved_by: admin ? req.appUser.id : null,
    approved_at: admin ? new Date().toISOString() : null,
  }

  const { data: so, error: soErr } = await supabase
    .from('sales_orders')
    .insert(withOrgId(orgId, insertRow))
    .select()
    .single()

  if (soErr) {
    res.status(500).json({ error: soErr.message })
    return
  }

  const { error: liErr } = await supabase.from('sales_order_lines').insert(
    lines.map((l) =>
      withOrgId(orgId, {
        ...l,
        sales_order_id: so.id,
      }),
    ),
  )

  if (liErr) {
    res.status(500).json({ error: liErr.message })
    return
  }

  const { data: full } = await supabase
    .from('sales_orders')
    .select('*, customers(*), sales_order_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', so.id)
    .single()

  res.status(201).json({ data: full })
})

salesOrdersRouter.post('/:id/approve', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: so, error: gErr } = await supabase
    .from('sales_orders')
    .select('*').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .single()

  if (gErr || !so) {
    res.status(404).json({ error: 'Sales order not found' })
    return
  }

  if (so.status !== 'pending_approval') {
    res.status(400).json({ error: 'Order is not pending approval' })
    return
  }

  const { data: updated, error: uErr } = await supabase
    .from('sales_orders').update({
      status: 'pending_work_order',
      approved_by: req.appUser.id,
      approved_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', so.id)
    .select()
    .single()

  if (uErr) {
    res.status(500).json({ error: uErr.message })
    return
  }

  res.json({ data: updated })
})

salesOrdersRouter.post('/:id/reject', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: so, error: gErr } = await supabase
    .from('sales_orders')
    .select('*').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .single()

  if (gErr || !so) {
    res.status(404).json({ error: 'Sales order not found' })
    return
  }

  if (so.status !== 'pending_approval') {
    res.status(400).json({ error: 'Only orders pending approval can be rejected' })
    return
  }

  const { data: updated, error: uErr } = await supabase
    .from('sales_orders').update({ status: 'rejected' }).eq('organization_id', orgId).eq('id', so.id)
    .select()
    .single()

  if (uErr) {
    res.status(500).json({ error: uErr.message })
    return
  }

  res.json({ data: updated })
})

/** Soft delete: order remains in the list with status deleted. */
salesOrdersRouter.post('/:id/delete', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: so, error: gErr } = await supabase
    .from('sales_orders')
    .select('*').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .single()

  if (gErr || !so) {
    res.status(404).json({ error: 'Sales order not found' })
    return
  }

  if (so.status === 'deleted') {
    res.status(400).json({ error: 'Order is already deleted' })
    return
  }

  const { data: updated, error: uErr } = await supabase
    .from('sales_orders').update({ status: 'deleted' }).eq('organization_id', orgId).eq('id', so.id)
    .select()
    .single()

  if (uErr) {
    res.status(500).json({ error: uErr.message })
    return
  }

  res.json({ data: updated })
})
