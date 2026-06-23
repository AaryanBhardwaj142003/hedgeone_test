import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const planningRouter = Router()

const createTaskSchema = z.object({
  item_id: z.string().uuid(),
  production_line_id: z.string().uuid(),
  shift_type: z.enum(['day', 'night']),
  qty: z.coerce.number().positive(),
  planned_date: z.string().date().optional().nullable(),
})

const updateTaskSchema = z.object({
  production_line_id: z.string().uuid().optional(),
  shift_type: z.enum(['day', 'night']).optional(),
  qty: z.coerce.number().positive().optional(),
  planned_date: z.string().date().optional().nullable(),
})

planningRouter.get('/tasks', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()

  let q = supabase
    .from('production_planning_tasks')
    .select(
      `
      *,
      items(id, sku, name),
      production_lines(id, name)
      `,
    ).eq('organization_id', orgId)
    .is('deleted_at', null)
    .order('created_at', { ascending: true })

  const { data, error } = await q
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  const rows = (data ?? []) as Array<Record<string, unknown>>
  const filtered = req.appUser
    ? rows.filter((r) => r.planned_date || String(r.created_by ?? '') === req.appUser?.id)
    : rows

  const plannedRows = filtered.filter((r) => Boolean(r.planned_date))
  const lineIds = [...new Set(plannedRows.map((r) => String(r.production_line_id ?? '')).filter(Boolean))]
  const shiftDates = [...new Set(plannedRows.map((r) => String(r.planned_date ?? '')).filter(Boolean))]

  const producedMap = new Map<string, number>()
  if (lineIds.length > 0 && shiftDates.length > 0) {
    const { data: shifts, error: shiftsErr } = await supabase
      .from('production_line_shifts')
      .select('production_line_id, shift_date, shift_type, produced_qty').eq('organization_id', orgId)
      .in('production_line_id', lineIds)
      .in('shift_date', shiftDates)
    if (shiftsErr) {
      res.status(500).json({ error: shiftsErr.message })
      return
    }
    for (const s of shifts ?? []) {
      const key = `${String(s.production_line_id)}|${String(s.shift_date)}|${String(s.shift_type)}`
      producedMap.set(key, (producedMap.get(key) ?? 0) + Number(s.produced_qty ?? 0))
    }
  }

  const enriched = filtered.map((r) => {
    const key = `${String(r.production_line_id ?? '')}|${String(r.planned_date ?? '')}|${String(r.shift_type ?? '')}`
    return {
      ...r,
      produced_qty_line_shift: producedMap.get(key) ?? 0,
    }
  })

  res.json({ data: enriched })
})

planningRouter.post('/tasks', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = createTaskSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: existingPending, error: pendingErr } = await supabase
    .from('production_planning_tasks')
    .select('id').eq('organization_id', orgId)
    .eq('created_by', req.appUser.id)
    .is('planned_date', null)
    .is('deleted_at', null)
    .limit(1)
    .maybeSingle()
  if (pendingErr) {
    res.status(500).json({ error: pendingErr.message })
    return
  }
  if (existingPending) {
    res.status(400).json({ error: 'Assign or delete existing pending task before creating another' })
    return
  }

  const { data, error } = await supabase
    .from('production_planning_tasks')
    .insert(withOrgId(orgId, {
      ...parsed.data,
      created_by: req.appUser.id,
      updated_at: new Date().toISOString(),
    }))
    .select(
      `
      *,
      items(id, sku, name),
      production_lines(id, name)
      `,
    )
    .single()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.status(201).json({ data })
})

planningRouter.patch('/tasks/:id', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = updateTaskSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('production_planning_tasks').update({ ...parsed.data, updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', req.params.id)
    .is('deleted_at', null)
    .select(
      `
      *,
      items(id, sku, name),
      production_lines(id, name)
      `,
    )
    .single()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

planningRouter.delete('/tasks/:id', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { error } = await supabase
    .from('production_planning_tasks').update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', req.params.id)
    .is('deleted_at', null)
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ ok: true })
})
