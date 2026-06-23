import type { SupabaseClient } from '@supabase/supabase-js'
export async function refreshSalesOrderPaymentStatus(supabase: SupabaseClient, organizationId: string, salesOrderId: string,
): Promise<void> {
  const { data: so, error: soErr } = await supabase
    .from('sales_orders')
    .select('total_amount').eq('organization_id', organizationId)
    .eq('id', salesOrderId)
    .single()

  if (soErr || !so) return

  const { data: invoices, error: invErr } = await supabase
    .from('sales_invoices')
    .select('id').eq('organization_id', organizationId)
    .eq('sales_order_id', salesOrderId)

  if (invErr || !invoices?.length) return

  let paid = 0
  for (const inv of invoices) {
    const { data: pays } = await supabase
      .from('payment_entries')
      .select('amount').eq('organization_id', organizationId)
      .eq('sales_invoice_id', inv.id)

    for (const p of pays ?? []) {
      paid += Number(p.amount ?? 0)
    }
  }

  const total = Number(so.total_amount ?? 0)
  if (total > 0 && paid >= total) {
    await supabase.from('sales_orders').update({ status: 'completed' }).eq('organization_id', organizationId).eq('id', salesOrderId)
    for (const inv of invoices) {
      await supabase.from('sales_invoices').update({ status: 'paid' }).eq('organization_id', organizationId).eq('id', inv.id)
    }
  }
}
