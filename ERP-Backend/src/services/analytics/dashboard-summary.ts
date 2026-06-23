import { getSupabaseAdmin } from '../../lib/supabase.js'
import type { AppRole } from '../../middleware/auth.js'
import { buildPaymentReminders } from '../paymentReminders.js'

export async function getDashboardSummary(_role: AppRole, organizationId: string) {
  const supabase = getSupabaseAdmin()

  const [soPending, woOpen, soApproved] = await Promise.all([
    supabase
      .from('sales_orders')
      .select('id', { count: 'exact', head: true }).eq('organization_id', organizationId)
      .eq('status', 'pending_approval'),
    supabase
      .from('work_orders')
      .select('id', { count: 'exact', head: true }).eq('organization_id', organizationId)
      .in('status', ['pending', 'in_progress']),
    supabase
      .from('sales_orders')
      .select('id', { count: 'exact', head: true }).eq('organization_id', organizationId)
      .eq('status', 'approved'),
  ])

  let reminders = { payments_due: 0, receivables_due: 0 }
  try {
    const r = await buildPaymentReminders(organizationId)
    reminders = {
      payments_due: r.payments_due.length,
      receivables_due: r.receivables_due.length,
    }
  } catch {
    /* accountant-only data may fail for some roles — ok */
  }

  return {
    sales_orders_pending_approval: soPending.count ?? 0,
    work_orders_open: woOpen.count ?? 0,
    sales_orders_approved_awaiting_wo: soApproved.count ?? 0,
    overdue_payables_count: reminders.payments_due,
    overdue_receivables_count: reminders.receivables_due,
  }
}
