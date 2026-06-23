import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { materialIssueRequestNumber, nextSequence } from '../lib/numbers.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const materialIssueRequestsRouter = Router()

const createSchema = z.object({
  production_line_id: z.string().uuid(),
  shift_date: z.string().date(),
  shift_type: z.enum(['day', 'night']),
  notes: z.string().optional(),
  lines: z
    .array(
      z.object({
        item_id: z.string().uuid(),
        quantity: z.coerce.number().positive(),
      }),
    )
    .min(1),
})

materialIssueRequestsRouter.get('/', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  let q = supabase
    .from('material_issue_requests')
    .select('*, production_lines(id, name), material_issue_request_lines(*, items(id, sku, name))').eq('organization_id', orgId)
    .order('requested_at', { ascending: false })
  const lineId = req.query.production_line_id as string | undefined
  if (lineId) q = q.eq('production_line_id', lineId)
  const { data, error } = await q
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data: data ?? [] })
})

materialIssueRequestsRouter.post('/', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = createSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  const supabase = getSupabaseAdmin()

  const requesterName =
    `${req.appUser.firstName ?? ''} ${req.appUser.lastName ?? ''}`.trim() || req.appUser.email
  const year = new Date().getFullYear()
  const serial = await nextSequence(supabase, orgId, `mir:${year}`)
  const requestNumber = materialIssueRequestNumber(year, serial)

  const { data: header, error: hErr } = await supabase
    .from('material_issue_requests')
    .insert(
      withOrgId(orgId, {
        production_line_id: parsed.data.production_line_id,
        shift_date: parsed.data.shift_date,
        shift_type: parsed.data.shift_type,
        notes: parsed.data.notes ?? null,
        requested_by: req.appUser.id,
        requested_by_name: requesterName,
        request_number: requestNumber,
        status: 'pending',
      }),
    )
    .select('*')
    .single()
  if (hErr) {
    res.status(500).json({ error: hErr.message })
    return
  }
  const { error: lErr } = await supabase.from('material_issue_request_lines').insert(
    parsed.data.lines.map((l) =>
      withOrgId(orgId, {
        material_issue_request_id: header.id,
        item_id: l.item_id,
        quantity: l.quantity,
      }),
    ),
  )
  if (lErr) {
    res.status(500).json({ error: lErr.message })
    return
  }
  const { data: full, error: fErr } = await supabase
    .from('material_issue_requests')
    .select('*, production_lines(id, name), material_issue_request_lines(*, items(id, sku, name))').eq('organization_id', orgId)
    .eq('id', header.id)
    .single()
  if (fErr) {
    res.status(500).json({ error: fErr.message })
    return
  }
  res.status(201).json({ data: full })
})

const issueSchema = z.object({
  store_employee_name: z.string().min(1),
  lines: z
    .array(
      z.object({
        item_id: z.string().uuid(),
        qty_to_issue: z.coerce.number().positive(),
      }),
    )
    .min(1),
})

materialIssueRequestsRouter.get('/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data: header, error: hErr } = await supabase
    .from('material_issue_requests')
    .select(
      '*, production_lines(id, name), material_issue_request_lines(*, items(id, sku, name))',
    ).eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (hErr) {
    res.status(500).json({ error: hErr.message })
    return
  }
  if (!header) {
    res.status(404).json({ error: 'Request not found' })
    return
  }

  const lineId = header.production_line_id as string
  const shiftDate = header.shift_date as string
  const shiftType = header.shift_type as 'day' | 'night'

  const itemIds = [...new Set(((header.material_issue_request_lines as any[]) ?? []).map((l) => l.item_id as string))]
  const { data: balances, error: bErr } = await supabase
    .from('inventory_balances')
    .select('item_id, qty_on_hand').eq('organization_id', orgId)
    .in('item_id', itemIds.length ? itemIds : ['00000000-0000-0000-0000-000000000000'])
  if (bErr) {
    res.status(500).json({ error: bErr.message })
    return
  }
  const stockMap = new Map((balances ?? []).map((r) => [r.item_id as string, Number(r.qty_on_hand ?? 0)]))

  const { data: lineTasks } = await supabase
    .from('production_planning_tasks')
    .select('id, item_id, qty, planned_date, shift_type, items:items(id, sku, name)').eq('organization_id', orgId)
    .eq('production_line_id', lineId)
    .eq('planned_date', shiftDate)
    .eq('shift_type', shiftType)
    .is('deleted_at', null)

  const { data: lineMaterials } = await supabase
    .from('production_line_materials')
    .select('id, item_id, qty_on_hand, updated_at, item:items(id, sku, name)').eq('organization_id', orgId)
    .eq('production_line_id', lineId)
    .order('updated_at', { ascending: false })

  res.json({
    data: {
      request: header,
      tasks: lineTasks ?? [],
      line_materials: lineMaterials ?? [],
      stock_on_hand: Object.fromEntries([...stockMap.entries()]),
    },
  })
})

materialIssueRequestsRouter.post('/:id/deny', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: header, error: hErr } = await supabase
    .from('material_issue_requests')
    .select('id, status').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (hErr) {
    res.status(500).json({ error: hErr.message })
    return
  }
  if (!header) {
    res.status(404).json({ error: 'Request not found' })
    return
  }
  if ((header.status as string) === 'issued') {
    res.status(400).json({ error: 'Cannot deny an issued request' })
    return
  }

  const actorName =
    `${req.appUser.firstName ?? ''} ${req.appUser.lastName ?? ''}`.trim() || req.appUser.email

  const { error: upErr } = await supabase
    .from('material_issue_requests').update({
      status: 'rejected',
      denied_by: req.appUser.id,
      denied_by_name: actorName,
      denied_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', header.id)

  if (upErr) {
    res.status(500).json({ error: upErr.message })
    return
  }

  res.status(200).json({ data: { id: header.id, status: 'rejected' } })
})

materialIssueRequestsRouter.post('/:id/issue', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = issueSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data: header, error: hErr } = await supabase
    .from('material_issue_requests')
    .select('*, material_issue_request_lines(*)').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()
  if (hErr) {
    res.status(500).json({ error: hErr.message })
    return
  }
  if (!header) {
    res.status(404).json({ error: 'Request not found' })
    return
  }
  if ((header.status as string) === 'issued') {
    res.status(400).json({ error: 'Request already issued' })
    return
  }
  if ((header.status as string) === 'rejected') {
    res.status(400).json({ error: 'Request is denied/rejected' })
    return
  }

  const actorName =
    `${req.appUser.firstName ?? ''} ${req.appUser.lastName ?? ''}`.trim() || req.appUser.email

  const { data: seId, error: rpcErr } = await supabase.rpc('issue_material_issue_request', {
    p_request_id: header.id,
    p_actor_user_id: req.appUser.id,
    p_actor_name: actorName,
    p_lines: parsed.data.lines,
  })

  if (rpcErr) {
    const msg = rpcErr.message ?? 'Issue failed'
    if (msg.includes('Insufficient inventory for item')) {
      res.status(409).json({ error: 'Insufficient stock for one or more items. Refresh and retry.' })
      return
    }
    if (msg.includes('INSUFFICIENT_STOCK:')) {
      res.status(409).json({ error: 'Insufficient stock for one or more items. Refresh and retry.' })
      return
    }
    if (msg.includes('QTY_EXCEEDS_REQUESTED:')) {
      res.status(400).json({ error: 'Qty to issue exceeds requested qty for one or more items.' })
      return
    }
    if (msg.includes('REQUEST_ALREADY_ISSUED')) {
      res.status(400).json({ error: 'Request already issued' })
      return
    }
    if (msg.includes('REQUEST_DENIED')) {
      res.status(400).json({ error: 'Request is denied/rejected' })
      return
    }
    if (msg.includes('chk_qty_nonneg')) {
      res.status(409).json({
        error:
          'Stock changed while issuing and would go negative for one or more items. Refresh and retry with lower qty.',
      })
      return
    }
    res.status(500).json({ error: msg })
    return
  }

  res.status(201).json({ data: { stock_entry_id: seId } })
})
