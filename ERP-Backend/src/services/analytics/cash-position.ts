import { getSupabaseAdmin } from '../../lib/supabase.js'
import { buildPaymentReminders } from '../paymentReminders.js'

export async function getCashPosition(organizationId: string) {
  const supabase = getSupabaseAdmin()
  const reminders = await buildPaymentReminders(organizationId)

  const { data: salesInvoices } = await supabase
    .from('sales_invoices')
    .select('id, total_amount, amount_paid, status').eq('organization_id', organizationId)
    .neq('status', 'cancelled')

  const { data: purchaseInvoices } = await supabase
    .from('purchase_invoices')
    .select('id, total_amount, amount_paid, status').eq('organization_id', organizationId)
    .neq('status', 'cancelled')

  let arOutstanding = 0
  for (const inv of salesInvoices ?? []) {
    const total = Number(inv.total_amount ?? 0)
    const paid = Number(inv.amount_paid ?? 0)
    arOutstanding += Math.max(0, total - paid)
  }

  let apOutstanding = 0
  for (const inv of purchaseInvoices ?? []) {
    const total = Number(inv.total_amount ?? 0)
    const paid = Number(inv.amount_paid ?? 0)
    apOutstanding += Math.max(0, total - paid)
  }

  const receivablesOverdue = reminders.receivables_due.reduce((s, r) => s + r.total_amount, 0)
  const payablesOverdue = reminders.payments_due.reduce((s, p) => s + p.total_amount, 0)

  return {
    accounts_receivable_outstanding: Math.round(arOutstanding * 100) / 100,
    accounts_payable_outstanding: Math.round(apOutstanding * 100) / 100,
    receivables_overdue_amount: Math.round(receivablesOverdue * 100) / 100,
    payables_overdue_amount: Math.round(payablesOverdue * 100) / 100,
    overdue_receivable_count: reminders.receivables_due.length,
    overdue_payable_count: reminders.payments_due.length,
  }
}
