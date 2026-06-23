import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { nextSequence, workOrderNumberWithSub } from '../lib/numbers.js'
import { requireRole } from '../middleware/auth.js'
import {
  buildBomTreeForWorkOrder,
  buildFlatBomForWorkOrder,
  collectBomTreeItemIds,
  enrichBomTreeWithStock,
  fetchUnrealisedReservedByItem,
  insertWorkOrderReservations,
  releaseAllReservationsForWorkOrder,
} from '../services/workOrderDispatch.js'
import type { EnrichedBomTreeNode } from '../services/workOrderDispatch.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const workOrdersRouter = Router()

const bookInventorySchema = z.object({
  line_id: z.string().uuid(),
  quantity: z.number().positive(),
})

const shipInventorySchema = z.object({
  line_id: z.string().uuid(),
  quantity: z.number().positive(),
})

workOrdersRouter.get('/', async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const salesOrderId = _req.query.sales_order_id as string | undefined
  let q = supabase
    .from('work_orders')
    .select(
      '*, sales_orders(*), sales_order_lines(id, items(sku, name)), work_order_lines(*, items(*))',
    ).eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (salesOrderId) q = q.eq('sales_order_id', salesOrderId)
  const { data, error } = await q
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

workOrdersRouter.get('/from-sales-order-line/:salesOrderLineId/preview', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const salesOrderLineId = req.params.salesOrderLineId
  const explode =
    req.query.explode === '1' ||
    req.query.explode === 'true' ||
    String(req.query.explode ?? '').toLowerCase() === 'yes'

  const { data: soLine, error: lineErr } = await supabase
    .from('sales_order_lines')
    .select('*, sales_orders(*, customers(*)), items(*)').eq('organization_id', orgId)
    .eq('id', salesOrderLineId)
    .maybeSingle()

  if (lineErr) {
    res.status(500).json({ error: lineErr.message })
    return
  }
  if (!soLine) {
    res.status(404).json({ error: 'Sales order line not found' })
    return
  }

  const itemId = String(soLine.item_id)
  const orderQty = Number(soLine.quantity ?? 0)

  const { data: bomHeader } = await supabase
    .from('bom_headers')
    .select('*').eq('organization_id', orgId)
    .eq('parent_item_id', itemId)
    .eq('is_active', true)
    .order('version', { ascending: false })
    .limit(1)
    .maybeSingle()

  let bomLines: unknown[] = []
  if (bomHeader?.id) {
    const { data } = await supabase
      .from('bom_lines')
      .select('*, items(*)').eq('organization_id', orgId)
      .eq('bom_id', bomHeader.id)
      .order('line_no', { ascending: true })
    bomLines = data ?? []
  }

  let bom_flat: Awaited<ReturnType<typeof buildFlatBomForWorkOrder>> = []
  try {
    bom_flat = await buildFlatBomForWorkOrder(supabase, orgId, itemId, orderQty, explode)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    res.status(500).json({ error: msg })
    return
  }

  let bomTree: Awaited<ReturnType<typeof buildBomTreeForWorkOrder>> = []
  try {
    bomTree = await buildBomTreeForWorkOrder(supabase, orgId, itemId, orderQty, explode, 0, new Set())
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    res.status(500).json({ error: msg })
    return
  }

  const reservedByItem = await fetchUnrealisedReservedByItem(supabase, orgId)
  const treeIds = collectBomTreeItemIds(bomTree)
  const flatIds = [...new Set(bom_flat.map((r) => r.item_id))]
  const invIds = [...new Set([itemId, ...treeIds, ...flatIds])]
  let onHand = new Map<string, number>()
  if (invIds.length > 0) {
    const { data: invRows, error: invErr } = await supabase
      .from('inventory_balances')
      .select('item_id, qty_on_hand').eq('organization_id', orgId)
      .in('item_id', invIds)
    if (invErr) {
      res.status(500).json({ error: invErr.message })
      return
    }
    onHand = new Map((invRows ?? []).map((r) => [String(r.item_id), Number(r.qty_on_hand ?? 0)]))
  }

  const lineItem = soLine.items as
    | { id: string; sku: string; name: string; item_type?: string | null }
    | null
    | undefined
  const fgOh = Number(onHand.get(itemId) ?? 0)
  const bom_tree: EnrichedBomTreeNode = {
    item_id: itemId,
    sku: lineItem?.sku ?? null,
    name: lineItem?.name ?? null,
    item_type: lineItem?.item_type ?? null,
    qty_required: orderQty,
    qty_in_inventory: fgOh,
    qty_to_produce: Math.max(0, orderQty - fgOh),
    children: enrichBomTreeWithStock(bomTree, onHand),
  }

  const bom_flat_display = bom_flat.map((row, idx) => {
    const oh = Number(onHand.get(row.item_id) ?? 0)
    const unreal = Number(reservedByItem.get(row.item_id) ?? 0)
    const warnings: string[] = []
    if (row.qty_required > oh) {
      warnings.push(
        `Required ${row.qty_required} > on-hand ${oh} for ${row.sku ?? row.item_id} (informational; not blocked).`,
      )
    }
    return {
      sno: idx + 1,
      item_id: row.item_id,
      sku: row.sku,
      name: row.name,
      qty_per_unit: row.qty_per_unit,
      amount_per_unit: row.amount_per_unit,
      qty_required: row.qty_required,
      qty_in_inventory: oh,
      qty_unrealised_reserved_total: unreal,
      total_cost: row.qty_required * row.amount_per_unit,
      depth: row.depth,
      warnings,
    }
  })

  res.json({
    data: {
      sales_order_line: soLine,
      explode_bom: explode,
      bom: bomHeader ? { ...bomHeader, bom_lines: bomLines } : null,
      bom_flat: bom_flat_display,
      bom_tree: bom_tree,
    },
  })
})

const createFromLineSchema = z.object({
  explode_bom: z.boolean().optional().default(false),
})

/** Create WO from one sales-order line (multiple WOs per sales order). */
workOrdersRouter.post('/from-sales-order-line/:salesOrderLineId', requireRole('admin', 'production', 'sales'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const parsed = createFromLineSchema.safeParse(req.body ?? {})
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const salesOrderLineId = req.params.salesOrderLineId

  const { data: soLine, error: lineErr } = await supabase
    .from('sales_order_lines')
    .select('*, sales_orders(*)').eq('organization_id', orgId)
    .eq('id', salesOrderLineId)
    .maybeSingle()

  if (lineErr) {
    res.status(500).json({ error: lineErr.message })
    return
  }
  if (!soLine) {
    res.status(404).json({ error: 'Sales order line not found' })
    return
  }

  if (soLine.line_kind !== 'stock') {
    res.status(400).json({ error: 'Work order can only be created for stock line items' })
    return
  }

  const so = soLine.sales_orders as Record<string, unknown> | null
  if (!so) {
    res.status(400).json({ error: 'Parent sales order not found' })
    return
  }

  const soStatus = String(so.status ?? '')
  if (!['pending_work_order', 'work_order_open', 'in_progress'].includes(soStatus)) {
    res.status(400).json({
      error: 'Sales order must be pending work order or in manufacturing to create a work order',
    })
    return
  }

  const sequenceBase = String(so.sequence_base ?? '').trim()
  if (!sequenceBase) {
    res.status(400).json({ error: 'Sales order is missing sequence_base; cannot assign WO number.' })
    return
  }

  const sub = await nextSequence(supabase, orgId, `wo_sub:${sequenceBase}`)
  const woNum = workOrderNumberWithSub(sequenceBase, sub)

  const { data: wo, error: woErr } = await supabase
    .from('work_orders')
    .insert(
      withOrgId(orgId, {
        wo_number: woNum,
        sales_order_id: soLine.sales_order_id,
        sales_order_line_id: salesOrderLineId,
        wo_sub_index: sub,
        sequence_base: sequenceBase,
        status: 'pending',
        created_by: req.appUser.id,
      }),
    )
    .select()
    .single()

  if (woErr) {
    res.status(500).json({ error: woErr.message })
    return
  }

  const { error: wolErr } = await supabase.from('work_order_lines').insert(
    withOrgId(orgId, {
      work_order_id: wo.id,
      item_id: soLine.item_id,
      qty_ordered: soLine.quantity,
    }),
  )
  if (wolErr) {
    await supabase.from('work_orders').delete().eq('organization_id', orgId).eq('id', wo.id)
    res.status(500).json({ error: wolErr.message })
    return
  }

  try {
    const flat = await buildFlatBomForWorkOrder(
      supabase,
      orgId,
      String(soLine.item_id),
      Number(soLine.quantity ?? 0),
      parsed.data.explode_bom,
    )
    const reserveRows = flat
      .filter((r) => r.qty_required > 0)
      .map((r) => ({ item_id: r.item_id, qty_reserved: r.qty_required }))
    await insertWorkOrderReservations(supabase, orgId, wo.id, reserveRows)
  } catch (e) {
    await supabase.from('work_orders').delete().eq('organization_id', orgId).eq('id', wo.id)
    const msg = e instanceof Error ? e.message : String(e)
    res.status(500).json({ error: msg })
    return
  }

  await supabase
    .from('sales_orders').update({ status: 'work_order_open' }).eq('organization_id', orgId).eq('id', String(soLine.sales_order_id))

  const { data: full } = await supabase
    .from('work_orders')
    .select('*, sales_orders(*), sales_order_lines(id, items(sku, name)), work_order_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', wo.id)
    .single()

  res.status(201).json({ data: full })
})

workOrdersRouter.get('/from-sales-order/:salesOrderId/preview', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const soId = req.params.salesOrderId

  const { data: so, error: soErr } = await supabase
    .from('sales_orders')
    .select('*, customers(*), sales_order_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', soId)
    .maybeSingle()

  if (soErr) {
    res.status(500).json({ error: soErr.message })
    return
  }
  if (!so) {
    res.status(404).json({ error: 'Sales order not found' })
    return
  }

  const { data: existingWos, error: woErr } = await supabase
    .from('work_orders')
    .select('*, sales_order_lines(id, items(sku, name)), work_order_lines(*, items(*))').eq('organization_id', orgId)
    .eq('sales_order_id', soId)
    .order('created_at', { ascending: true })

  if (woErr) {
    res.status(500).json({ error: woErr.message })
    return
  }

  const stockLines = ((so.sales_order_lines as Array<Record<string, unknown>> | null) ?? []).filter(
    (l) => l.line_kind === 'stock',
  )

  const itemIds = [...new Set(stockLines.map((l) => String(l.item_id ?? '')).filter(Boolean))]
  let balances = new Map<string, number>()
  if (itemIds.length > 0) {
    const { data: invRows, error: invErr } = await supabase
      .from('inventory_balances')
      .select('item_id, qty_on_hand').eq('organization_id', orgId)
      .in('item_id', itemIds)
    if (invErr) {
      res.status(500).json({ error: invErr.message })
      return
    }
    balances = new Map((invRows ?? []).map((r) => [String(r.item_id), Number(r.qty_on_hand ?? 0)]))
  }

  /** Map SO line id -> list of work orders tied to that line */
  const woBySoLine = new Map<string, Array<Record<string, unknown>>>()
  for (const wo of existingWos ?? []) {
    const lid = wo.sales_order_line_id as string | null
    if (!lid) continue
    const arr = woBySoLine.get(lid) ?? []
    arr.push(wo as Record<string, unknown>)
    woBySoLine.set(lid, arr)
  }

  const lines = stockLines.map((line) => {
    const lid = String(line.id ?? '')
    const itemId = String(line.item_id ?? '')
    const tied = woBySoLine.get(lid) ?? []
    let qtyBooked = 0
    let lineId: string | null = null
    for (const wo of tied) {
      const wols = (wo.work_order_lines as Array<Record<string, unknown>> | null) ?? []
      for (const wl of wols) {
        if (String(wl.item_id) === itemId) {
          qtyBooked += Number(wl.qty_produced ?? 0)
          lineId = String(wl.id)
        }
      }
    }
    const qtyOrdered = Number(line.quantity ?? 0)
    const balanceToProduce = Math.max(0, qtyOrdered - qtyBooked)
    return {
      sales_order_line_id: lid,
      line_id: lineId,
      item_id: itemId,
      qty_ordered: qtyOrdered,
      qty_booked: qtyBooked,
      qty_available_inventory: Number(balances.get(itemId) ?? 0),
      balance_to_produce: balanceToProduce,
      items: line.items,
      work_orders_for_line: tied.map((w) => ({
        id: w.id,
        wo_number: w.wo_number,
        status: w.status,
      })),
    }
  })

  res.json({
    data: {
      sales_order: so,
      work_orders: existingWos ?? [],
      lines,
      hint: 'Open Create work order, pick a stock line on the next screen, then confirm BOM and create.',
    },
  })
})

workOrdersRouter.get('/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('work_orders')
    .select(
      '*, sales_orders(*, customers(*)), sales_order_lines(id, items(sku, name)), work_order_lines(*, items(*))',
    ).eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Work order not found' })
    return
  }

  const createdBy = data.created_by as string | null
  let created_by_user: { id: string; email: string | null; first_name: string | null; last_name: string | null } | null =
    null
  if (createdBy) {
    const { data: u } = await supabase
      .from('users')
      .select('id, email, first_name, last_name')
      .eq('id', createdBy)
      .maybeSingle()
    created_by_user = u ?? null
  }

  res.json({ data: { ...data, created_by_user } })
})

workOrdersRouter.post('/:id/book-inventory', requireRole('admin', 'production', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = bookInventorySchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const woId = req.params.id
  const qty = Number(parsed.data.quantity)
  const lineId = parsed.data.line_id

  const { data: line, error: lineErr } = await supabase
    .from('work_order_lines')
    .select('id, work_order_id, item_id, qty_ordered, qty_produced').eq('organization_id', orgId)
    .eq('id', lineId)
    .eq('work_order_id', woId)
    .maybeSingle()

  if (lineErr) {
    res.status(500).json({ error: lineErr.message })
    return
  }
  if (!line) {
    res.status(404).json({ error: 'Work order line not found' })
    return
  }

  const qtyOrdered = Number(line.qty_ordered ?? 0)
  const qtyBooked = Number(line.qty_produced ?? 0)
  const remaining = Math.max(0, qtyOrdered - qtyBooked)
  if (qty > remaining) {
    res.status(400).json({ error: `Cannot book more than remaining quantity (${remaining})` })
    return
  }

  const itemId = String(line.item_id)
  const { data: bal, error: balErr } = await supabase
    .from('inventory_balances')
    .select('item_id, qty_on_hand').eq('organization_id', orgId)
    .eq('item_id', itemId)
    .maybeSingle()

  if (balErr) {
    res.status(500).json({ error: balErr.message })
    return
  }

  const onHand = Number(bal?.qty_on_hand ?? 0)
  if (qty > onHand) {
    res.status(400).json({ error: `Only ${onHand} quantity available in inventory` })
    return
  }

  const nextOnHand = onHand - qty
  const { data: balUpdated, error: balUpErr } = await supabase
    .from('inventory_balances').update({ qty_on_hand: nextOnHand }).eq('organization_id', orgId).eq('item_id', itemId)
    .eq('qty_on_hand', onHand)
    .select('item_id')

  if (balUpErr) {
    res.status(500).json({ error: balUpErr.message })
    return
  }
  if (!balUpdated || balUpdated.length === 0) {
    res.status(409).json({ error: 'Inventory changed during booking. Refresh and try again.' })
    return
  }

  const nextBooked = qtyBooked + qty
  const { error: lineUpErr } = await supabase
    .from('work_order_lines').update({ qty_produced: nextBooked }).eq('organization_id', orgId).eq('id', lineId)
    .eq('qty_produced', qtyBooked)

  if (lineUpErr) {
    await supabase
      .from('inventory_balances').update({ qty_on_hand: onHand }).eq('organization_id', orgId).eq('item_id', itemId)
    res.status(500).json({ error: lineUpErr.message })
    return
  }

  await supabase
    .from('work_orders').update({ status: 'in_progress' }).eq('organization_id', orgId).eq('id', woId)
    .eq('status', 'pending')

  const { data: refreshed } = await supabase
    .from('work_orders')
    .select('*, sales_orders(*, customers(*)), work_order_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', woId)
    .single()

  res.json({ data: refreshed })
})

workOrdersRouter.post('/:id/ship', requireRole('admin', 'production', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = shipInventorySchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const woId = req.params.id
  const lineId = parsed.data.line_id
  const qty = Number(parsed.data.quantity)

  const { data: line, error: lineErr } = await supabase
    .from('work_order_lines')
    .select('id, work_order_id, qty_ordered, qty_produced, qty_shipped').eq('organization_id', orgId)
    .eq('id', lineId)
    .eq('work_order_id', woId)
    .maybeSingle()

  if (lineErr) {
    res.status(500).json({ error: lineErr.message })
    return
  }
  if (!line) {
    res.status(404).json({ error: 'Work order line not found' })
    return
  }

  const qtyOrdered = Number(line.qty_ordered ?? 0)
  const qtyBooked = Number(line.qty_produced ?? 0)
  const qtyShipped = Number(line.qty_shipped ?? 0)
  const availableToShip = Math.max(0, Math.min(qtyBooked, qtyOrdered) - qtyShipped)

  if (qty > availableToShip) {
    res.status(400).json({
      error: `Cannot ship more than available booked quantity (${availableToShip})`,
    })
    return
  }

  const nextShipped = qtyShipped + qty
  const { data: updatedRows, error: upErr } = await supabase
    .from('work_order_lines').update({ qty_shipped: nextShipped }).eq('organization_id', orgId).eq('id', lineId)
    .eq('qty_shipped', qtyShipped)
    .select('id')

  if (upErr) {
    res.status(500).json({ error: upErr.message })
    return
  }
  if (!updatedRows || updatedRows.length === 0) {
    res.status(409).json({ error: 'Line changed during shipping. Refresh and try again.' })
    return
  }

  const { data: lines, error: linesErr } = await supabase
    .from('work_order_lines')
    .select('qty_ordered, qty_shipped').eq('organization_id', orgId)
    .eq('work_order_id', woId)

  if (linesErr) {
    res.status(500).json({ error: linesErr.message })
    return
  }

  const allShipped = (lines ?? []).every(
    (l) => Number(l.qty_shipped ?? 0) >= Number(l.qty_ordered ?? 0),
  )

  if (allShipped) {
    await supabase.from('work_orders').update({ status: 'completed' }).eq('organization_id', orgId).eq('id', woId)
    try {
      await releaseAllReservationsForWorkOrder(supabase, orgId, woId)
    } catch (e) {
      console.warn('release reservations on WO complete:', e)
    }
  } else {
    await supabase
      .from('work_orders').update({ status: 'in_progress' }).eq('organization_id', orgId).eq('id', woId)
      .neq('status', 'completed')
  }

  const { data: refreshed } = await supabase
    .from('work_orders')
    .select('*, sales_orders(*, customers(*)), work_order_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', woId)
    .single()

  res.json({ data: refreshed })
})

/** Deprecated: use POST /from-sales-order-line/:salesOrderLineId (one WO per SO line / item). */
workOrdersRouter.post('/from-sales-order/:salesOrderId', requireRole('admin', 'production', 'sales'), async (_req: OrgAuthedRequest, res) => {
  res.status(400).json({
    error:
      'Merged single work order creation is disabled. Open the sales order, pick a line, and create a work order from that line.',
  })
})

const readyToShipSchema = z.object({
  line_id: z.string().uuid(),
  quantity: z.number().positive(),
})

workOrdersRouter.post(
  '/:id/ready-to-ship',
  requireRole('admin', 'production', 'sales'),
  async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
    const parsed = readyToShipSchema.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.flatten() })
      return
    }

    const supabase = getSupabaseAdmin()
    const woId = req.params.id
    const { line_id: lineId, quantity: qty } = parsed.data

    const { data: line, error: lineErr } = await supabase
      .from('work_order_lines')
      .select('id, work_order_id, qty_ordered, qty_shipped, qty_ready_to_ship').eq('organization_id', orgId)
      .eq('id', lineId)
      .eq('work_order_id', woId)
      .maybeSingle()

    if (lineErr) {
      res.status(500).json({ error: lineErr.message })
      return
    }
    if (!line) {
      res.status(404).json({ error: 'Work order line not found' })
      return
    }

    const ordered = Number(line.qty_ordered ?? 0)
    const shipped = Number(line.qty_shipped ?? 0)
    const ready = Number(line.qty_ready_to_ship ?? 0)
    const cap = Math.max(0, ordered - shipped - ready)
    if (qty > cap) {
      res.status(400).json({ error: `Cannot exceed balance for ready-to-ship (max ${cap}).` })
      return
    }

    const nextReady = ready + qty
    const { data: updatedRows, error: upErr } = await supabase
      .from('work_order_lines').update({ qty_ready_to_ship: nextReady }).eq('organization_id', orgId).eq('id', lineId)
      .eq('qty_ready_to_ship', ready)
      .select('id')

    if (upErr) {
      res.status(500).json({ error: upErr.message })
      return
    }
    if (!updatedRows?.length) {
      res.status(409).json({ error: 'Line changed; refresh and retry.' })
      return
    }

    const { data: full } = await supabase
      .from('work_orders')
      .select(
        '*, sales_orders(*, customers(*)), sales_order_lines(id, items(sku, name)), work_order_lines(*, items(*))',
      ).eq('organization_id', orgId)
      .eq('id', woId)
      .single()

    let created_by_user: Record<string, unknown> | null = null
    const cb = full?.created_by as string | null
    if (cb) {
      const { data: u } = await supabase.from('users').select('id, email, first_name, last_name').eq('id', cb).maybeSingle()
      created_by_user = u ?? null
    }

    res.json({ data: { ...full, created_by_user } })
  },
)

workOrdersRouter.post('/:id/cancel', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const woId = req.params.id

  const { data: wo, error: gErr } = await supabase.from('work_orders').select('id, status').eq('organization_id', orgId).eq('id', woId).maybeSingle()

  if (gErr) {
    res.status(500).json({ error: gErr.message })
    return
  }
  if (!wo) {
    res.status(404).json({ error: 'Work order not found' })
    return
  }
  if (wo.status === 'completed' || wo.status === 'cancelled') {
    res.status(400).json({ error: 'Work order is already completed or cancelled' })
    return
  }

  try {
    await releaseAllReservationsForWorkOrder(supabase, orgId, woId)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    res.status(500).json({ error: msg })
    return
  }

  const { error: uErr } = await supabase.from('work_orders').update({ status: 'cancelled' }).eq('organization_id', orgId).eq('id', woId)
  if (uErr) {
    res.status(500).json({ error: uErr.message })
    return
  }

  const { data: full } = await supabase
    .from('work_orders')
    .select(
      '*, sales_orders(*, customers(*)), sales_order_lines(id, items(sku, name)), work_order_lines(*, items(*))',
    ).eq('organization_id', orgId)
    .eq('id', woId)
    .single()

  let created_by_user: Record<string, unknown> | null = null
  const cb2 = full?.created_by as string | null
  if (cb2) {
    const { data: u } = await supabase.from('users').select('id, email, first_name, last_name').eq('id', cb2).maybeSingle()
    created_by_user = u ?? null
  }

  res.json({ data: { ...full, created_by_user } })
})
