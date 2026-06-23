import { Router } from 'express'
import { getSupabaseAdmin } from '../lib/supabase.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId } from '../lib/org-scope.js'

export const inventoryRouter = Router()

inventoryRouter.get('/balances', async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data: balances, error: bErr } = await supabase
    .from('inventory_balances')
    .select('item_id, qty_on_hand, updated_at').eq('organization_id', orgId)
    .order('item_id')

  if (bErr) {
    res.status(500).json({ error: bErr.message })
    return
  }

  const ids = [...new Set((balances ?? []).map((r) => r.item_id as string))]
  if (ids.length === 0) {
    res.json({ data: [] })
    return
  }

  const { data: items, error: iErr } = await supabase
    .from('items')
    .select('id, sku, name, reorder_level, reserve_quantity').eq('organization_id', orgId)
    .in('id', ids)

  if (iErr) {
    res.status(500).json({ error: iErr.message })
    return
  }

  const itemMap = new Map((items ?? []).map((it) => [it.id, it]))
  const data = (balances ?? []).map((row) => ({
    ...row,
    items: itemMap.get(row.item_id as string) ?? null,
  }))

  res.json({ data })
})

inventoryRouter.get('/scrap', async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('inventory_scrap_logs')
    .select(
      'id, production_line_id, item_id, quantity, created_at, item:items(id, sku, name), line:production_lines(id, name)',
    ).eq('organization_id', orgId)
    .order('created_at', { ascending: false })
    .limit(500)
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data: data ?? [] })
})
