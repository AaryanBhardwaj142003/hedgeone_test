import type { SupabaseClient } from '@supabase/supabase-js'
import { withOrgId } from '../lib/org-scope.js'
import { restoreReservationForIssueReversal } from './workOrderDispatch.js'

export type ReversalLine = {
  id: string
  item_id: string
  direction: 'in' | 'out'
  quantity: number
}

export type StockEntryForReversal = {
  id: string
  purpose: string
  work_order_id: string | null
  material_entry_id: string | null
  stock_entry_lines: ReversalLine[] | null
}

/**
 * Undo inventory and related side effects of a posted stock entry (before soft-delete).
 * Ledger rows for this entry are removed; balances are adjusted inversely per line.
 */
export async function reverseStockEntryEffects(supabase: SupabaseClient, organizationId: string, entry: StockEntryForReversal,
): Promise<void> {
  const lines = entry.stock_entry_lines ?? []
  if (lines.length === 0) return

  const deltaByItem = new Map<string, number>()
  for (const l of lines) {
    const q = Number(l.quantity)
    const delta = l.direction === 'in' ? -q : q
    deltaByItem.set(l.item_id, (deltaByItem.get(l.item_id) ?? 0) + delta)
  }

  for (const [itemId, delta] of deltaByItem) {
    const { data: bal, error: bErr } = await supabase
      .from('inventory_balances')
      .select('id, qty_on_hand').eq('organization_id', organizationId)
      .eq('item_id', itemId)
      .maybeSingle()
    if (bErr) {
      throw new Error(bErr.message)
    }
    const current = bal ? Number(bal.qty_on_hand) : 0
    const next = current + delta
    if (next < -1e-9) {
      throw new Error(
        'Cannot reverse this entry: on-hand quantity would become negative for at least one item. Adjust stock or resolve other movements first.',
      )
    }
    if (bal) {
      const { error: uErr } = await supabase
        .from('inventory_balances').update({ qty_on_hand: next }).eq('organization_id', organizationId).eq('id', bal.id)
      if (uErr) {
        throw new Error(uErr.message)
      }
    } else if (Math.abs(next) > 1e-9) {
      const { error: iErr } = await supabase
        .from('inventory_balances')
        .insert(withOrgId(organizationId, { item_id: itemId, qty_on_hand: next }))
      if (iErr) {
        throw new Error(iErr.message)
      }
    }
  }

  const lineIds = lines.map((l) => l.id)
  if (lineIds.length > 0) {
    const { error: e1 } = await supabase.from('stock_ledger').delete().eq('organization_id', organizationId).in('stock_entry_line_id', lineIds)
    if (e1) {
      const { error: e2 } = await supabase.from('stock_ledger').delete().eq('organization_id', organizationId).eq('stock_entry_id', entry.id)
      if (e2 && !/column|does not exist|schema cache/i.test(e2.message)) {
        console.warn('stock_ledger delete:', e2.message)
      }
    }
  } else {
    const { error: e2 } = await supabase.from('stock_ledger').delete().eq('organization_id', organizationId).eq('stock_entry_id', entry.id)
    if (e2 && !/column|does not exist|schema cache/i.test(e2.message)) {
      console.warn('stock_ledger delete:', e2.message)
    }
  }

  const woId = entry.work_order_id
  if (woId && entry.purpose === 'dispatch_sales') {
    for (const l of lines) {
      const { data: wol } = await supabase
        .from('work_order_lines')
        .select('id, qty_shipped').eq('organization_id', organizationId)
        .eq('work_order_id', woId)
        .eq('item_id', l.item_id)
        .maybeSingle()
      if (wol) {
        const nextShip = Math.max(0, Number(wol.qty_shipped) - Number(l.quantity))
        await supabase.from('work_order_lines').update({ qty_shipped: nextShip }).eq('organization_id', organizationId).eq('id', wol.id)
      }
    }
  }

  if (woId && entry.purpose === 'receipt_fg') {
    for (const l of lines) {
      if (l.direction !== 'in') continue
      const { data: wol } = await supabase
        .from('work_order_lines')
        .select('id, qty_produced').eq('organization_id', organizationId)
        .eq('work_order_id', woId)
        .eq('item_id', l.item_id)
        .maybeSingle()
      if (wol) {
        const nextProd = Math.max(0, Number(wol.qty_produced) - Number(l.quantity))
        await supabase.from('work_order_lines').update({ qty_produced: nextProd }).eq('organization_id', organizationId).eq('id', wol.id)
      }
    }
  }

  if (entry.material_entry_id) {
    await supabase.from('material_entries').update({ status: 'approved' }).eq('organization_id', organizationId).eq('id', entry.material_entry_id)
  }

  const woIdRm = entry.work_order_id
  if (woIdRm && entry.purpose === 'issue_raw_material') {
    for (const l of lines) {
      if (l.direction !== 'out') continue
      await restoreReservationForIssueReversal(supabase, organizationId, woIdRm, l.item_id, l.quantity)
    }
  }
}
