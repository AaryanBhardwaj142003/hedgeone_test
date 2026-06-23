import { getSupabaseAdmin } from '../lib/supabase.js'

export type PaymentDueRow = {
  id: string
  pi_number: string
  supplier_name: string
  supplier_code: string | null
  due_date: string
  days_overdue: number
  total_amount: number
  status: string
}

export type ReceivableDueRow = {
  id: string
  invoice_number: string
  customer_name: string
  due_date: string
  days_overdue: number
  total_amount: number
}

export type PaymentRemindersResult = {
  payments_due: PaymentDueRow[]
  receivables_due: ReceivableDueRow[]
}

function toAmount(value: unknown): number {
  const amount = Number(value ?? 0)
  return Number.isFinite(amount) ? amount : 0
}

function toDateOnly(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 10)
  return date.toISOString().slice(0, 10)
}

function addDaysIso(base: string, days: number): string {
  const date = new Date(base)
  if (Number.isNaN(date.getTime())) return ''
  date.setDate(date.getDate() + days)
  return date.toISOString().slice(0, 10)
}

function daysBetweenDueAndToday(dueDate: string, today: string): number {
  if (!dueDate || dueDate >= today) return 0
  const due = new Date(`${dueDate}T00:00:00`)
  const now = new Date(`${today}T00:00:00`)
  return Math.floor((now.getTime() - due.getTime()) / (24 * 60 * 60 * 1000))
}

export function parsePaymentTermsDays(terms: string | null | undefined): number {
  const value = (terms ?? '').trim().toLowerCase()
  const netMatch = value.match(/net\s*(\d+)/)
  if (netMatch) return Number(netMatch[1])
  const daysMatch = value.match(/(\d+)\s*days?/)
  if (daysMatch) return Number(daysMatch[1])
  return 30
}

export async function buildPaymentReminders(organizationId: string): Promise<PaymentRemindersResult> {
  const supabase = getSupabaseAdmin()
  const today = new Date().toISOString().slice(0, 10)

  const { data: purchaseInvoices, error: purchaseInvoiceErr } = await supabase
    .from('purchase_invoices')
    .select('id, pi_number, status, total_amount, created_at, suppliers(name, supplier_code)').eq('organization_id', organizationId)
    .not('status', 'in', '("paid","cancelled","draft")')
  if (purchaseInvoiceErr) throw new Error(purchaseInvoiceErr.message)

  const purchaseInvoiceIds = (purchaseInvoices ?? []).map((row) => String(row.id))
  const receiptDueByInvoice = new Map<string, string>()

  if (purchaseInvoiceIds.length > 0) {
    const { data: links, error: linksErr } = await supabase
      .from('purchase_invoice_receipts')
      .select('purchase_invoice_id, purchase_receipts(due_date)').eq('organization_id', organizationId)
      .in('purchase_invoice_id', purchaseInvoiceIds)
    if (linksErr) throw new Error(linksErr.message)

    for (const link of links ?? []) {
      const invoiceId = String(link.purchase_invoice_id)
      const receiptDue = toDateOnly((link.purchase_receipts as { due_date?: string | null } | null)?.due_date)
      if (!receiptDue) continue
      const existing = receiptDueByInvoice.get(invoiceId)
      if (!existing || receiptDue > existing) {
        receiptDueByInvoice.set(invoiceId, receiptDue)
      }
    }
  }

  const paymentsDue: PaymentDueRow[] = []
  for (const row of purchaseInvoices ?? []) {
    const dueDate = receiptDueByInvoice.get(String(row.id)) ?? addDaysIso(toDateOnly(row.created_at), 30)
    if (!dueDate || dueDate >= today) continue
    const supplier = row.suppliers as { name?: string | null; supplier_code?: string | null } | null
    paymentsDue.push({
      id: String(row.id),
      pi_number: String(row.pi_number),
      supplier_name: String(supplier?.name ?? '—'),
      supplier_code: supplier?.supplier_code ? String(supplier.supplier_code) : null,
      due_date: dueDate,
      days_overdue: daysBetweenDueAndToday(dueDate, today),
      total_amount: toAmount(row.total_amount),
      status: String(row.status ?? ''),
    })
  }
  paymentsDue.sort((a, b) => a.due_date.localeCompare(b.due_date) || a.pi_number.localeCompare(b.pi_number))

  const { data: salesInvoices, error: salesInvoiceErr } = await supabase
    .from('dispatch_sales_invoices')
    .select('id, invoice_number, status, total_amount, created_at, customers(name, payment_terms), dispatch_orders(customer_name)').eq('organization_id', organizationId)
    .eq('status', 'active')
  if (salesInvoiceErr) throw new Error(salesInvoiceErr.message)

  const receivablesDue: ReceivableDueRow[] = []
  for (const row of salesInvoices ?? []) {
    const customer = row.customers as { name?: string | null; payment_terms?: string | null } | null
    const dispatchOrder = row.dispatch_orders as { customer_name?: string | null } | null
    const dueDate = addDaysIso(toDateOnly(row.created_at), parsePaymentTermsDays(customer?.payment_terms))
    if (!dueDate || dueDate >= today) continue
    receivablesDue.push({
      id: String(row.id),
      invoice_number: String(row.invoice_number),
      customer_name: String(customer?.name ?? dispatchOrder?.customer_name ?? '—'),
      due_date: dueDate,
      days_overdue: daysBetweenDueAndToday(dueDate, today),
      total_amount: toAmount(row.total_amount),
    })
  }
  receivablesDue.sort((a, b) => a.due_date.localeCompare(b.due_date) || a.invoice_number.localeCompare(b.invoice_number))

  return { payments_due: paymentsDue, receivables_due: receivablesDue }
}
