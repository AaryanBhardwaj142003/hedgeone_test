import { Router } from 'express'
import { z } from 'zod'
import {
  listItemCategories,
  listItemTypes,
  listUnitsOfMeasure,
  resolveItemTypeCode,
} from '../lib/item-masters.js'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const itemsRouter = Router()

itemsRouter.get('/finished-good-categories', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  try {
    const categories = await listItemCategories(getSupabaseAdmin(), orgId)
    res.json({ data: categories.map((c) => c.name) })
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to load categories' })
  }
})

itemsRouter.get('/', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : ''
  const limitParam = Number(req.query.limit)
  const limitRequested = Number.isFinite(limitParam) ? Math.min(Math.max(1, limitParam), 500) : undefined
  const categoryFilter =
    typeof req.query.fg_category === 'string' ? req.query.fg_category.trim() : ''
  const itemTypesFilterRaw =
    typeof req.query.item_types === 'string' ? req.query.item_types.split(',').map((p) => p.trim()).filter(Boolean) : []

  let categoryEq = ''
  if (categoryFilter) {
    const categories = await listItemCategories(supabase, orgId)
    if (categories.some((c) => c.name === categoryFilter)) {
      categoryEq = categoryFilter
    }
  }

  let itemTypesFilter: string[] | undefined
  if (itemTypesFilterRaw.length > 0) {
    const itemTypes = await listItemTypes(supabase, orgId)
    const validCodes = new Set(itemTypes.map((t) => t.code))
    const filtered = itemTypesFilterRaw.filter((code) => validCodes.has(code))
    if (filtered.length > 0) itemTypesFilter = filtered
  }

  if (search.length > 0) {
    const safe = search.replace(/,/g, ' ')
    const esc = safe.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
    const pattern = `%${esc}%`
    const cap = limitRequested ?? 80
    const baseSku = (() => {
      let q = supabase
        .from('items')
        .select('*').eq('organization_id', orgId)
        .eq('is_active', true)
        .ilike('sku', pattern)
        .order('sku')
        .limit(cap)
      if (categoryEq) q = q.eq('fg_category', categoryEq)
      if (itemTypesFilter?.length) q = q.in('item_type', itemTypesFilter)
      return q
    })()
    const baseName = (() => {
      let q = supabase
        .from('items')
        .select('*').eq('organization_id', orgId)
        .eq('is_active', true)
        .ilike('name', pattern)
        .order('sku')
        .limit(cap)
      if (categoryEq) q = q.eq('fg_category', categoryEq)
      if (itemTypesFilter?.length) q = q.in('item_type', itemTypesFilter)
      return q
    })()
    const [bySku, byName] = await Promise.all([baseSku, baseName])
    const err = bySku.error ?? byName.error
    if (err) {
      res.status(500).json({ error: err.message })
      return
    }
    const map = new Map<string, Record<string, unknown>>()
    for (const row of [...(bySku.data ?? []), ...(byName.data ?? [])]) {
      map.set(row.id as string, row as Record<string, unknown>)
    }
    const fgFirst = (row: Record<string, unknown>) =>
      row.item_type === 'finished_good' ? 0 : 1
    const merged = [...map.values()].sort((a, b) => {
      const t = fgFirst(a) - fgFirst(b)
      if (t !== 0) return t
      return String(a.sku).localeCompare(String(b.sku))
    })
    res.json({ data: merged })
    return
  }

  let q = supabase.from('items').select('*').eq('organization_id', orgId).eq('is_active', true).order('sku')
  if (categoryEq) {
    q = q.eq('fg_category', categoryEq)
  }
  if (itemTypesFilter?.length) {
    q = q.in('item_type', itemTypesFilter)
  }
  if (limitRequested !== undefined) {
    q = q.limit(limitRequested)
  }

  const { data, error } = await q
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

itemsRouter.get('/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase.from('items').select('*').eq('organization_id', orgId).eq('id', req.params.id).maybeSingle()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Item not found' })
    return
  }
  res.json({ data })
})

const baseItemSchema = z.object({
  sku: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  item_type: z.string().min(1),
  uom: z.string().min(1).default('pcs'),
  standard_cost: z.number().nonnegative().optional(),
  standard_cost_uom: z.string().min(1).optional(),
  hsn: z.string().optional(),
  cost_per_unit: z.number().nonnegative().optional(),
  price_per_unit: z.number().nonnegative().optional(),
  mrp: z.number().nonnegative().optional(),
  reserve_quantity: z.number().int().nonnegative().optional(),
  reorder_level: z.number().int().nonnegative().optional(),
  track_inventory: z.boolean().optional(),
  fg_category: z.string().min(1).optional(),
})

itemsRouter.post('/', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = baseItemSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const [itemTypes, uoms, categories] = await Promise.all([
    listItemTypes(supabase, orgId),
    listUnitsOfMeasure(supabase, orgId),
    listItemCategories(supabase, orgId),
  ])

  const itemTypeCode = resolveItemTypeCode(parsed.data.item_type, itemTypes)
  if (!itemTypeCode) {
    res.status(400).json({ error: 'Invalid item type' })
    return
  }

  const uomCode = uoms.find((u) => u.code === parsed.data.uom)?.code
    ?? uoms.find((u) => u.name.toLowerCase() === parsed.data.uom.trim().toLowerCase())?.code
  if (!uomCode) {
    res.status(400).json({ error: 'Invalid unit of measure' })
    return
  }

  let standardCostUom: string | null = null
  if (parsed.data.standard_cost_uom) {
    const scUom = uoms.find((u) => u.code === parsed.data.standard_cost_uom)?.code
      ?? uoms.find((u) => u.name.toLowerCase() === parsed.data.standard_cost_uom!.trim().toLowerCase())?.code
    if (!scUom) {
      res.status(400).json({ error: 'Invalid standard cost unit of measure' })
      return
    }
    standardCostUom = scUom
  }

  if (!parsed.data.hsn?.trim()) {
    res.status(400).json({ error: 'HSN is required' })
    return
  }

  const isFg = itemTypeCode === 'finished_good'
  const categoryNames = new Set(categories.map((c) => c.name))
  if (isFg) {
    if (!parsed.data.fg_category || !categoryNames.has(parsed.data.fg_category)) {
      res.status(400).json({ error: 'Category is required for finished goods and must exist in your category list' })
      return
    }
    if (parsed.data.cost_per_unit === undefined) {
      res.status(400).json({ error: 'Cost per unit is required for finished goods' })
      return
    }
    if (parsed.data.price_per_unit === undefined) {
      res.status(400).json({ error: 'Price per unit is required for finished goods' })
      return
    }
    if (parsed.data.mrp === undefined) {
      res.status(400).json({ error: 'MRP is required for finished goods' })
      return
    }
  }

  const d = parsed.data
  const track = d.track_inventory ?? itemTypeCode !== 'service'
  const hasCost = d.standard_cost !== undefined && d.standard_cost !== null
  const row = {
    sku: d.sku,
    name: d.name,
    item_type: itemTypeCode,
    uom: uomCode,
    description: d.description ?? null,
    reserve_quantity: d.reserve_quantity ?? 0,
    reorder_level: d.reorder_level ?? 0,
    track_inventory: track,
    standard_cost: hasCost ? d.standard_cost : null,
    standard_cost_uom: hasCost ? (standardCostUom ?? uomCode) : null,
    hsn: d.hsn?.trim() ?? null,
    cost_per_unit: isFg ? d.cost_per_unit ?? null : null,
    price_per_unit: isFg ? d.price_per_unit ?? null : null,
    mrp: isFg ? d.mrp ?? null : null,
    fg_category: isFg ? d.fg_category ?? null : null,
  }
  const { data, error } = await supabase.from('items').insert(withOrgId(orgId, row)).select().single()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (track) {
    await supabase
      .from('inventory_balances')
      .insert(withOrgId(orgId, { item_id: data.id, qty_on_hand: 0 }))
  }
  res.status(201).json({ data })
})

/** Permanent delete (admin only). Removes dependent balance/ledger rows first when possible. */
itemsRouter.delete('/:id', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const id = req.params.id

  const { data: row, error: gErr } = await supabase.from('items').select('id').eq('organization_id', orgId).eq('id', id).maybeSingle()

  if (gErr) {
    res.status(500).json({ error: gErr.message })
    return
  }
  if (!row) {
    res.status(404).json({ error: 'Item not found' })
    return
  }

  await supabase.from('inventory_balances').delete().eq('organization_id', orgId).eq('item_id', id)
  await supabase.from('stock_ledger').delete().eq('organization_id', orgId).eq('item_id', id)

  const { error: delErr } = await supabase.from('items').delete().eq('organization_id', orgId).eq('id', id)

  if (delErr) {
    const msg = delErr.message
    if (/foreign key|violates|referenced/i.test(msg)) {
      res.status(409).json({
        error:
          'Cannot delete this item: it is still referenced by sales orders, purchase/BOM lines, work orders, or other records. Remove those links first.',
      })
      return
    }
    res.status(500).json({ error: msg })
    return
  }

  res.json({ data: { id, deleted: true } })
})
