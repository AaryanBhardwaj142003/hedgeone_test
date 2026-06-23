import { getSupabaseAdmin } from '../../lib/supabase.js'

export async function getProductionPipeline(organizationId: string) {
  const supabase = getSupabaseAdmin()

  const { data: orders } = await supabase
    .from('sales_orders')
    .select('id, so_number, status').eq('organization_id', organizationId)
    .in('status', ['approved', 'pending_work_order', 'in_manufacturing', 'partially_shipped'])
    .order('created_at', { ascending: false })
    .limit(30)

  const orderIds = (orders ?? []).map((o) => o.id as string)
  if (orderIds.length === 0) {
    return { pipeline: [] }
  }

  const { data: wos } = await supabase
    .from('work_orders')
    .select('id, wo_number, status, sales_order_id').eq('organization_id', organizationId)
    .in('sales_order_id', orderIds)

  const woBySo = new Map<string, typeof wos>()
  for (const wo of wos ?? []) {
    const soId = wo.sales_order_id as string
    const list = woBySo.get(soId) ?? []
    list.push(wo)
    woBySo.set(soId, list)
  }

  const pipeline = (orders ?? []).map((o) => ({
    so_number: o.so_number,
    status: o.status,
    work_orders: (woBySo.get(o.id as string) ?? []).map((w) => ({
      wo_number: w.wo_number,
      status: w.status,
    })),
  }))

  return { pipeline }
}
