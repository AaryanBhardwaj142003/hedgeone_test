import type { SupabaseClient } from '@supabase/supabase-js'

export type ShortageRow = {
  item_id: string
  sku: string
  name: string
  on_hand: number
  reserve_quantity: number
  required_for_open_wo: number
  shortage: number
  suggested_order_qty: number
  details: Array<{
    work_order_id: string
    wo_number: string
    parent_item_id: string
    parent_sku: string
    remaining_qty: number
    component_qty_needed: number
  }>
}

export async function computeMaterialShortages(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<ShortageRow[]> {
  const { data: wos, error: woErr } = await supabase
    .from('work_orders')
    .select('id, wo_number, status').eq('organization_id', organizationId)
    .in('status', ['pending', 'in_progress'])

  if (woErr) throw woErr

  const needByComponent = new Map<
    string,
    {
      sku: string
      name: string
      total: number
      details: ShortageRow['details']
    }
  >()

  for (const wo of wos ?? []) {
    const { data: lines, error: lErr } = await supabase
      .from('work_order_lines')
      .select('item_id, qty_ordered, qty_produced').eq('organization_id', organizationId)
      .eq('work_order_id', wo.id)

    if (lErr) throw lErr

    for (const line of lines ?? []) {
      const parentId = line.item_id as string
      const remaining =
        Number(line.qty_ordered) - Number(line.qty_produced ?? 0)
      if (remaining <= 0) continue

      const { data: parentItem } = await supabase
        .from('items')
        .select('sku').eq('organization_id', organizationId)
        .eq('id', parentId)
        .maybeSingle()

      const { data: bom } = await supabase
        .from('bom_headers')
        .select('id').eq('organization_id', organizationId)
        .eq('parent_item_id', parentId)
        .eq('is_active', true)
        .order('version', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (!bom) continue

      const { data: bomLines, error: blErr } = await supabase
        .from('bom_lines')
        .select('quantity_per, component_item_id').eq('organization_id', organizationId)
        .eq('bom_id', bom.id)

      if (blErr) throw blErr

      for (const bl of bomLines ?? []) {
        const compId = bl.component_item_id as string
        const { data: compItem } = await supabase
          .from('items')
          .select('sku, name, item_type').eq('organization_id', organizationId)
          .eq('id', compId)
          .maybeSingle()

        if (!compItem || compItem.item_type === 'service') continue

        const add = Number(bl.quantity_per) * remaining
        const prev = needByComponent.get(compId) ?? {
          sku: compItem.sku,
          name: compItem.name,
          total: 0,
          details: [] as ShortageRow['details'],
        }
        prev.total += add
        prev.details.push({
          work_order_id: wo.id,
          wo_number: wo.wo_number,
          parent_item_id: parentId,
          parent_sku: parentItem?.sku ?? '',
          remaining_qty: remaining,
          component_qty_needed: add,
        })
        needByComponent.set(compId, prev)
      }
    }
  }

  const { data: inv, error: invErr } = await supabase
    .from('inventory_balances')
    .select('item_id, qty_on_hand').eq('organization_id', organizationId)

  if (invErr) throw invErr

  const onHand = new Map<string, number>()
  for (const row of inv ?? []) {
    onHand.set(row.item_id as string, Number(row.qty_on_hand))
  }

  const result: ShortageRow[] = []
  for (const [compId, agg] of needByComponent) {
    const { data: it } = await supabase
      .from('items')
      .select('sku, name, reserve_quantity').eq('organization_id', organizationId)
      .eq('id', compId)
      .maybeSingle()

    const oh = onHand.get(compId) ?? 0
    const reserve = Number(it?.reserve_quantity ?? 0)
    const required = agg.total
    const shortage = Math.max(0, required - oh)
    result.push({
      item_id: compId,
      sku: it?.sku ?? agg.sku,
      name: it?.name ?? agg.name,
      on_hand: oh,
      reserve_quantity: reserve,
      required_for_open_wo: required,
      shortage,
      suggested_order_qty: shortage + reserve,
      details: agg.details,
    })
  }

  result.sort((a, b) => b.shortage - a.shortage)
  return result
}
