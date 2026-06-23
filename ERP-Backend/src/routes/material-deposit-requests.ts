import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { formatOrderBase, materialDepositRequestNumber, nextSequence, stockEntryNumber } from '../lib/numbers.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const materialDepositRequestsRouter = Router()

const createSchema = z.object({
  production_line_id: z.string().uuid(),
  notes: z.string().optional(),
  lines: z
    .array(
      z.object({
        item_id: z.string().uuid(),
        quantity: z.coerce.number().positive(),
        source_bucket: z.enum(['normal', 'wastage']).default('normal'),
      }),
    )
    .min(1),
})

materialDepositRequestsRouter.get('/', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  let q = supabase
    .from('material_deposit_requests')
    .select('*, production_lines(id, name), material_deposit_request_lines(*, items(id, sku, name))').eq('organization_id', orgId)
    .order('requested_at', { ascending: false })
  const lineId = req.query.production_line_id as string | undefined
  if (lineId) q = q.eq('production_line_id', lineId)
  const { data, error } = await q
  if (error) return res.status(500).json({ error: error.message })
  res.json({ data: data ?? [] })
})

materialDepositRequestsRouter.post('/', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) return res.status(401).json({ error: 'Unauthorized' })
  const parsed = createSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() })

  const supabase = getSupabaseAdmin()
  const requesterName = `${req.appUser.firstName ?? ''} ${req.appUser.lastName ?? ''}`.trim() || req.appUser.email
  const year = new Date().getFullYear()
  const serial = await nextSequence(supabase, orgId, `mdreq:${year}`)
  const requestNumber = materialDepositRequestNumber(year, serial)

  const { data: header, error: hErr } = await supabase
    .from('material_deposit_requests')
    .insert(
      withOrgId(orgId, {
        production_line_id: parsed.data.production_line_id,
        notes: parsed.data.notes ?? null,
        requested_by: req.appUser.id,
        requested_by_name: requesterName,
        request_number: requestNumber,
        status: 'pending',
      }),
    )
    .select('*')
    .single()
  if (hErr) return res.status(500).json({ error: hErr.message })

  const aggregatedLines = (() => {
    const m = new Map<string, { item_id: string; source_bucket: 'normal' | 'wastage'; quantity: number }>()
    for (const l of parsed.data.lines) {
      const key = `${l.item_id}:${l.source_bucket}`
      const row = m.get(key) ?? { item_id: l.item_id, source_bucket: l.source_bucket, quantity: 0 }
      row.quantity += Number(l.quantity)
      m.set(key, row)
    }
    return [...m.values()]
  })()

  const { error: lErr } = await supabase.from('material_deposit_request_lines').insert(
    aggregatedLines.map((l) =>
      withOrgId(orgId, {
        material_deposit_request_id: header.id,
        item_id: l.item_id,
        quantity: l.quantity,
        source_bucket: l.source_bucket,
      }),
    ),
  )
  if (lErr) return res.status(500).json({ error: lErr.message })

  const { data: full, error: fErr } = await supabase
    .from('material_deposit_requests')
    .select('*, production_lines(id, name), material_deposit_request_lines(*, items(id, sku, name))').eq('organization_id', orgId)
    .eq('id', header.id)
    .single()
  if (fErr) return res.status(500).json({ error: fErr.message })
  res.status(201).json({ data: full })
})

materialDepositRequestsRouter.get('/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data: header, error: hErr } = await supabase
    .from('material_deposit_requests')
    .select('*, production_lines(id, name), material_deposit_request_lines(*, items(id, sku, name))').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (hErr) return res.status(500).json({ error: hErr.message })
  if (!header) return res.status(404).json({ error: 'Request not found' })

  const { data: lineMaterials } = await supabase
    .from('production_line_materials')
    .select('id, item_id, qty_on_hand, updated_at, item:items(id, sku, name)').eq('organization_id', orgId)
    .eq('production_line_id', header.production_line_id)
    .order('updated_at', { ascending: false })
  const { data: lineWastageMaterials } = await supabase
    .from('production_line_wastage_materials')
    .select('id, item_id, qty_on_hand, updated_at, item:items(id, sku, name)').eq('organization_id', orgId)
    .eq('production_line_id', header.production_line_id)
    .order('updated_at', { ascending: false })
  const { data: balances } = await supabase.from('inventory_balances').select('item_id, qty_on_hand').eq('organization_id', orgId)
  const stockMap = Object.fromEntries((balances ?? []).map((r) => [r.item_id as string, Number(r.qty_on_hand ?? 0)]))

  res.json({
    data: {
      request: header,
      line_materials: [
        ...((lineMaterials ?? []).map((r) => ({ ...r, bucket: 'normal' })) as Array<Record<string, unknown>>),
        ...((lineWastageMaterials ?? []).map((r) => ({ ...r, bucket: 'wastage' })) as Array<Record<string, unknown>>),
      ],
      stock_on_hand: stockMap,
    },
  })
})

materialDepositRequestsRouter.post('/:id/reject', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) return res.status(401).json({ error: 'Unauthorized' })
  const supabase = getSupabaseAdmin()
  const { data: header } = await supabase
    .from('material_deposit_requests')
    .select('id, status').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (!header) return res.status(404).json({ error: 'Request not found' })
  if (header.status === 'approved') return res.status(400).json({ error: 'Cannot reject approved request' })
  const actorName = `${req.appUser.firstName ?? ''} ${req.appUser.lastName ?? ''}`.trim() || req.appUser.email
  const { error } = await supabase
    .from('material_deposit_requests').update({
      status: 'rejected',
      rejected_by: req.appUser.id,
      rejected_by_name: actorName,
      rejected_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', header.id)
  if (error) return res.status(500).json({ error: error.message })
  res.json({ data: { id: header.id, status: 'rejected' } })
})

materialDepositRequestsRouter.post('/:id/approve', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) return res.status(401).json({ error: 'Unauthorized' })
  const supabase = getSupabaseAdmin()
  const { data: header, error: hErr } = await supabase
    .from('material_deposit_requests')
    .select('*, material_deposit_request_lines(*)').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (hErr) return res.status(500).json({ error: hErr.message })
  if (!header) return res.status(404).json({ error: 'Request not found' })
  if (header.status === 'approved') return res.status(400).json({ error: 'Already approved' })
  if (header.status === 'rejected') return res.status(400).json({ error: 'Request rejected' })

  const lines =
    (header.material_deposit_request_lines as Array<{
      id: string
      item_id: string
      quantity: number
      source_bucket?: 'normal' | 'wastage'
    }>) ?? []
  for (const l of lines) {
    const materialSource = l.source_bucket === 'wastage' ? 'production_line_wastage_materials' : 'production_line_materials'
    const { data: mat } = await supabase
      .from(materialSource)
      .select('id, qty_on_hand')
      .eq('production_line_id', header.production_line_id)
      .eq('item_id', l.item_id)
      .maybeSingle()
    const onHand = Number(mat?.qty_on_hand ?? 0)
    if (l.quantity > onHand + 0.0005) {
      return res.status(409).json({ error: `Deposit qty exceeds line material at hand for item ${l.item_id}` })
    }
  }

  const year = new Date().getFullYear()
  const root = await nextSequence(supabase, orgId, `se:mdreq:${year}`)
  const sequenceBase = formatOrderBase(year, root)
  const sub = await nextSequence(supabase, orgId, `se:${sequenceBase}`)
  const seNumber = stockEntryNumber(sequenceBase, sub)
  const actorName = `${req.appUser.firstName ?? ''} ${req.appUser.lastName ?? ''}`.trim() || req.appUser.email

  const { data: se, error: seErr } = await supabase
    .from('stock_entries')
    .insert(
      withOrgId(orgId, {
        se_number: seNumber,
        purpose: lines.some((l) => l.source_bucket === 'wastage') ? 'wastage_movement' : 'adjustment',
        sequence_base: sequenceBase,
        sub_index: sub,
        store_employee_name: actorName,
        notes: `Deposit against ${header.request_number ?? header.id}`,
        created_by: req.appUser.id,
        material_deposit_request_id: header.id,
      }),
    )
    .select()
    .single()
  if (seErr) return res.status(500).json({ error: seErr.message })

  const { error: liErr } = await supabase.from('stock_entry_lines').insert(
    lines.map((l) =>
      withOrgId(orgId, {
        stock_entry_id: se.id,
        item_id: l.item_id,
        quantity: l.quantity,
        direction: 'in' as const,
      }),
    ),
  )
  if (liErr) {
    await supabase.from('stock_entries').delete().eq('organization_id', orgId).eq('id', se.id)
    return res.status(500).json({ error: liErr.message })
  }

  for (const l of lines) {
    const materialSource = l.source_bucket === 'wastage' ? 'production_line_wastage_materials' : 'production_line_materials'
    const { data: mat } = await supabase
      .from(materialSource)
      .select('id, qty_on_hand')
      .eq('production_line_id', header.production_line_id)
      .eq('item_id', l.item_id)
      .maybeSingle()
    if (mat?.id) {
      await supabase
        .from(materialSource)
        .update({ qty_on_hand: Math.max(0, Number(mat.qty_on_hand ?? 0) - Number(l.quantity)), updated_at: new Date().toISOString() })
        .eq('id', mat.id)
    }
    await supabase.from('production_line_material_transactions').insert(
      withOrgId(orgId, {
        production_line_id: header.production_line_id,
        item_id: l.item_id,
        qty_delta: -Number(l.quantity),
        reason: 'manual_adjust',
        source_type: 'material_deposit_requests',
        source_id: header.id,
        created_by: req.appUser.id,
      }),
    )
    if (l.source_bucket === 'wastage') {
      await supabase.from('inventory_scrap_logs').insert(
        withOrgId(orgId, {
          production_line_id: header.production_line_id,
          item_id: l.item_id,
          quantity: Number(l.quantity),
          stock_entry_id: se.id,
          material_deposit_request_id: header.id,
          created_by: req.appUser.id,
        }),
      )
    }
    await supabase.from('material_deposit_request_lines').update({ approved_qty: Number(l.quantity) }).eq('organization_id', orgId).eq('id', l.id)
  }

  const { error: upErr } = await supabase
    .from('material_deposit_requests').update({
      status: 'approved',
      approved_by: req.appUser.id,
      approved_by_name: actorName,
      approved_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', header.id)
  if (upErr) return res.status(500).json({ error: upErr.message })

  res.status(201).json({ data: { stock_entry_id: se.id } })
})

