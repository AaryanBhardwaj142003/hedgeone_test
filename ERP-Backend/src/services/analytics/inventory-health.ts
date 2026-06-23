import { getSupabaseAdmin } from '../../lib/supabase.js'
import { computeMaterialShortages } from '../shortage.js'

export async function getInventoryHealth(organizationId: string) {
  const supabase = getSupabaseAdmin()

  const { data: balances } = await supabase
    .from('inventory_balances')
    .select('item_id, qty_on_hand').eq('organization_id', organizationId)

  const ids = [...new Set((balances ?? []).map((b) => b.item_id as string))]
  if (ids.length === 0) {
    return { below_reorder: [], top_shortages: [] }
  }

  const { data: items } = await supabase
    .from('items')
    .select('id, sku, name, reorder_level').eq('organization_id', organizationId)
    .in('id', ids)

  const balMap = new Map((balances ?? []).map((b) => [b.item_id, Number(b.qty_on_hand)]))
  const belowReorder = (items ?? [])
    .filter((it) => {
      const reorder = Number(it.reorder_level ?? 0)
      if (reorder <= 0) return false
      const onHand = balMap.get(it.id) ?? 0
      return onHand < reorder
    })
    .map((it) => ({
      sku: it.sku,
      name: it.name,
      on_hand: balMap.get(it.id) ?? 0,
      reorder_level: it.reorder_level,
    }))
    .slice(0, 25)

  const shortages = await computeMaterialShortages(supabase, organizationId)
  const topShortages = shortages
    .filter((s) => s.shortage > 0)
    .slice(0, 15)
    .map((s) => ({
      sku: s.sku,
      name: s.name,
      shortage: s.shortage,
      suggested_order_qty: s.suggested_order_qty,
    }))

  return {
    below_reorder: belowReorder,
    top_shortages: topShortages,
    items_below_reorder_count: belowReorder.length,
    items_with_shortage_count: shortages.filter((s) => s.shortage > 0).length,
  }
}
