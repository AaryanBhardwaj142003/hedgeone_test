import type { SupabaseClient } from '@supabase/supabase-js'
import { withOrgId } from '../lib/org-scope.js'

export type FlatBomRow = {
  item_id: string
  sku: string | null
  name: string | null
  qty_per_unit: number
  qty_required: number
  amount_per_unit: number
  depth: number
}

type ItemRow = {
  id: string
  sku: string | null
  name: string | null
  item_type: string | null
}

function joinedItem(row: { items?: ItemRow | ItemRow[] | null }): ItemRow | null {
  const j = row.items
  if (!j) return null
  return Array.isArray(j) ? j[0] ?? null : j
}

async function getActiveBomHeader(
  supabase: SupabaseClient,
  organizationId: string,
  parentItemId: string,
) {
  const { data, error } = await supabase
    .from('bom_headers')
    .select('id, output_quantity')
    .eq('organization_id', organizationId)
    .eq('parent_item_id', parentItemId)
    .eq('is_active', true)
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return data as { id: string; output_quantity: number | null } | null
}

/**
 * Per 1 FG unit: how much of each component (after optional explode).
 * `perFgUnit` is the number of `parentItemId` units implied per 1 finished good (starts at 1).
 */
async function accumulatePerFgUnit(
  supabase: SupabaseClient,
  organizationId: string,
  parentItemId: string,
  perFgUnit: number,
  explode: boolean,
  depth: number,
  visited: Set<string>,
  /** component item_id -> qty per 1 FG */
  acc: Map<string, { qtyPerFg: number; unitCost: number; depth: number; item: ItemRow }>,
): Promise<void> {
  if (depth > 24) return
  if (visited.has(parentItemId)) return
  visited.add(parentItemId)

  const header = await getActiveBomHeader(supabase, organizationId, parentItemId)
  if (!header) {
    visited.delete(parentItemId)
    return
  }

  const { data: lines, error: le } = await supabase
    .from('bom_lines')
    .select('quantity_per, unit_cost, items(id, sku, name, item_type)')
    .eq('organization_id', organizationId)
    .eq('bom_id', header.id)
    .order('line_no', { ascending: true })

  if (le) throw new Error(le.message)
  const outQ = Number(header.output_quantity ?? 1) || 1

  for (const row of lines ?? []) {
    const comp = joinedItem(row as { items?: ItemRow | ItemRow[] | null })
    if (!comp?.id) continue
    const lineQtyPerParent = Number(row.quantity_per) / outQ
    const effPerFg = perFgUnit * lineQtyPerParent
    const itype = (comp.item_type ?? '').toLowerCase()
    const subBom = await getActiveBomHeader(supabase, organizationId, comp.id)
    const recurse = explode && subBom && (itype === 'semi_finished' || itype === 'finished_good')

    if (recurse) {
      await accumulatePerFgUnit(supabase, organizationId, comp.id, effPerFg, explode, depth + 1, visited, acc)
    } else {
      if ((comp.item_type ?? '').toLowerCase() === 'service') {
        continue
      }
      const unitCost = Number(row.unit_cost ?? 0)
      const prev = acc.get(comp.id)
      if (prev) {
        prev.qtyPerFg += effPerFg
      } else {
        acc.set(comp.id, {
          qtyPerFg: effPerFg,
          unitCost,
          depth: depth + 1,
          item: comp,
        })
      }
    }
  }

  visited.delete(parentItemId)
}

/**
 * Flatten BOM for a finished-good line qty: optional multi-level explode for semi-finished parents.
 */
export async function buildFlatBomForWorkOrder(supabase: SupabaseClient, organizationId: string, parentItemId: string,
  orderQty: number,
  explode: boolean,
): Promise<FlatBomRow[]> {
  const acc = new Map<string, { qtyPerFg: number; unitCost: number; depth: number; item: ItemRow }>()
  await accumulatePerFgUnit(supabase, organizationId, parentItemId, 1, explode, 0, new Set(), acc)

  const rows: FlatBomRow[] = []
  for (const [, v] of acc) {
    const qtyRequired = v.qtyPerFg * orderQty
    rows.push({
      item_id: v.item.id,
      sku: v.item.sku,
      name: v.item.name,
      qty_per_unit: v.qtyPerFg,
      qty_required: qtyRequired,
      amount_per_unit: v.unitCost,
      depth: v.depth,
    })
  }
  return rows.sort((a, b) => (a.sku ?? '').localeCompare(b.sku ?? ''))
}

/** Nested BOM for UI (engineering tree). Semi/FG children recurse when `explode` is true. */
export type BomTreeDisplayNode = {
  item_id: string
  sku: string | null
  name: string | null
  item_type: string | null
  qty_required: number
  children: BomTreeDisplayNode[]
}

export type EnrichedBomTreeNode = BomTreeDisplayNode & {
  qty_in_inventory: number
  qty_to_produce: number
  children: EnrichedBomTreeNode[]
}

export function collectBomTreeItemIds(nodes: BomTreeDisplayNode[]): string[] {
  const out: string[] = []
  for (const n of nodes) {
    out.push(n.item_id)
    out.push(...collectBomTreeItemIds(n.children))
  }
  return out
}

export function enrichBomTreeWithStock(
  nodes: BomTreeDisplayNode[],
  onHand: Map<string, number>,
): EnrichedBomTreeNode[] {
  return nodes.map((n) => {
    const oh = Number(onHand.get(n.item_id) ?? 0)
    const req = Number(n.qty_required)
    return {
      ...n,
      qty_in_inventory: oh,
      qty_to_produce: Math.max(0, req - oh),
      children: enrichBomTreeWithStock(n.children, onHand),
    }
  })
}

/**
 * Direct BOM children of `parentItemId`, scaled to `unitsOfParentRequired` of that parent.
 */
export async function buildBomTreeForWorkOrder(supabase: SupabaseClient, organizationId: string, parentItemId: string,
  unitsOfParentRequired: number,
  explode: boolean,
  depth: number,
  visited: Set<string>,
): Promise<BomTreeDisplayNode[]> {
  if (depth > 24) return []
  if (visited.has(parentItemId)) return []
  visited.add(parentItemId)

  const header = await getActiveBomHeader(supabase, organizationId, parentItemId)
  if (!header) {
    visited.delete(parentItemId)
    return []
  }

  const { data: lines, error: le } = await supabase
    .from('bom_lines')
    .select('quantity_per, unit_cost, items(id, sku, name, item_type)')
    .eq('organization_id', organizationId)
    .eq('bom_id', header.id)
    .order('line_no', { ascending: true })

  if (le) throw new Error(le.message)
  const outQ = Number(header.output_quantity ?? 1) || 1
  const nodes: BomTreeDisplayNode[] = []

  for (const row of lines ?? []) {
    const comp = joinedItem(row as { items?: ItemRow | ItemRow[] | null })
    if (!comp?.id) continue
    if ((comp.item_type ?? '').toLowerCase() === 'service') continue

    const lineQtyPerParent = Number(row.quantity_per) / outQ
    const qtyRequired = lineQtyPerParent * unitsOfParentRequired

    const itype = (comp.item_type ?? '').toLowerCase()
    const subBom = await getActiveBomHeader(supabase, organizationId, comp.id)
    const shouldExplode = explode && !!subBom && (itype === 'semi_finished' || itype === 'finished_good')

    let children: BomTreeDisplayNode[] = []
    if (shouldExplode) {
      children = await buildBomTreeForWorkOrder(
        supabase,
        organizationId,
        comp.id,
        qtyRequired,
        explode,
        depth + 1,
        visited,
      )
    }

    nodes.push({
      item_id: comp.id,
      sku: comp.sku,
      name: comp.name,
      item_type: comp.item_type,
      qty_required: qtyRequired,
      children,
    })
  }

  visited.delete(parentItemId)
  return nodes
}

export async function fetchUnrealisedReservedByItem(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<Map<string, number>> {
  const { data, error } = await supabase
    .from('work_order_component_reservations')
    .select('item_id, qty_reserved, qty_released').eq('organization_id', organizationId)
  if (error) throw new Error(error.message)
  const m = new Map<string, number>()
  for (const r of data ?? []) {
    const id = String(r.item_id)
    const rem = Math.max(0, Number(r.qty_reserved ?? 0) - Number(r.qty_released ?? 0))
    m.set(id, (m.get(id) ?? 0) + rem)
  }
  return m
}

export async function insertWorkOrderReservations(supabase: SupabaseClient, organizationId: string, workOrderId: string,
  rows: Array<{ item_id: string; qty_reserved: number }>,
): Promise<void> {
  if (rows.length === 0) return
  const { error } = await supabase.from('work_order_component_reservations').insert(
    rows.map((r) =>
      withOrgId(organizationId, {
        work_order_id: workOrderId,
        item_id: r.item_id,
        qty_reserved: r.qty_reserved,
        qty_released: 0,
      }),
    ),
  )
  if (error) throw new Error(error.message)
}

/** When store posts RM issue against WO, reduce unrealised reservation (warn-only model). */
export async function consumeReservationForIssue(supabase: SupabaseClient, organizationId: string, workOrderId: string,
  itemId: string,
  quantity: number,
): Promise<void> {
  let remaining = quantity
  if (remaining <= 0) return

  const { data: rows, error } = await supabase
    .from('work_order_component_reservations')
    .select('id, qty_reserved, qty_released').eq('organization_id', organizationId)
    .eq('work_order_id', workOrderId)
    .eq('item_id', itemId)
    .order('id', { ascending: true })

  if (error) throw new Error(error.message)
  for (const row of rows ?? []) {
    if (remaining <= 0) break
    const cap = Number(row.qty_reserved) - Number(row.qty_released)
    if (cap <= 0) continue
    const take = Math.min(remaining, cap)
    const nextReleased = Number(row.qty_released) + take
    const { error: uErr } = await supabase
      .from('work_order_component_reservations')
      .update({ qty_released: nextReleased })
      .eq('organization_id', organizationId)
      .eq('id', row.id)
    if (uErr) throw new Error(uErr.message)
    remaining -= take
  }
}

/** On WO complete or cancel: clear remaining unrealised reservation. */
export async function releaseAllReservationsForWorkOrder(supabase: SupabaseClient, organizationId: string, workOrderId: string,
): Promise<void> {
  const { data: rows, error } = await supabase
    .from('work_order_component_reservations')
    .select('id, qty_reserved, qty_released').eq('organization_id', organizationId)
    .eq('work_order_id', workOrderId)

  if (error) throw new Error(error.message)
  for (const row of rows ?? []) {
    const { error: uErr } = await supabase
      .from('work_order_component_reservations')
      .update({ qty_released: Number(row.qty_reserved) })
      .eq('organization_id', organizationId)
      .eq('id', row.id)
    if (uErr) throw new Error(uErr.message)
  }
}

/** Stock entry reversal: restore unrealised reservation after undoing RM issue. */
export async function restoreReservationForIssueReversal(supabase: SupabaseClient, organizationId: string, workOrderId: string,
  itemId: string,
  quantity: number,
): Promise<void> {
  let remaining = quantity
  if (remaining <= 0) return

  const { data: rows, error } = await supabase
    .from('work_order_component_reservations')
    .select('id, qty_reserved, qty_released').eq('organization_id', organizationId)
    .eq('work_order_id', workOrderId)
    .eq('item_id', itemId)
    .order('id', { ascending: false })

  if (error) throw new Error(error.message)
  for (const row of rows ?? []) {
    if (remaining <= 0) break
    const rel = Number(row.qty_released)
    if (rel <= 0) continue
    const take = Math.min(remaining, rel)
    const { error: uErr } = await supabase
      .from('work_order_component_reservations')
      .update({ qty_released: rel - take })
      .eq('organization_id', organizationId)
      .eq('id', row.id)
    if (uErr) throw new Error(uErr.message)
    remaining -= take
  }
}
