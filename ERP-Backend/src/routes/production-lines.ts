import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const productionLinesRouter = Router()

const createProductionLineSchema = z.object({
  name: z.string().min(1, 'Name is required').trim(),
  line_incharge_id: z.string().uuid('Valid line in-charge is required'),
  item_ids: z.array(z.string().uuid()).min(1, 'Select at least one item'),
  line_type: z.enum(['production', 'assembly']).default('production'),
})

const startShiftSchema = z.object({
  product_item_id: z.string().uuid('Product item is required').optional(),
  products: z
    .array(
      z.object({
        item_id: z.string().uuid(),
        target_qty: z.coerce.number().positive(),
      }),
    )
    .optional(),
  shift_date: z.string().optional(),
  shift_type: z.enum(['day', 'night']).optional(),
  target_qty: z.coerce.number().nonnegative('Target qty must be 0 or higher').optional(),
  material_issues: z
    .array(
      z.object({
        item_id: z.string().uuid(),
        opening_balance: z.coerce.number().nonnegative(),
        new_issue_qty: z.coerce.number().nonnegative(),
      }),
    )
    .min(1, 'At least one material issue row is required'),
})

const changeTargetSchema = z.object({
  target_qty: z.coerce.number().nonnegative('Target qty must be 0 or higher'),
})

const logProducedSchema = z.object({
  produced_qty: z.coerce.number().positive('Produced qty must be greater than 0'),
  note: z.string().optional(),
})

const terminateShiftSchema = z.object({
  reason: z.string().optional(),
})

const submitShiftReportSchema = z.object({
  shift_id: z.string().uuid('Shift is required'),
  item_produced_id: z.string().uuid('Produced item is required'),
  qty_produced: z.coerce.number().nonnegative('Produced qty must be >= 0'),
  materials: z.array(
    z.object({
      item_id: z.string().uuid(),
      closing_balance_qty: z.coerce.number().nonnegative(),
      wastage_qty: z.coerce.number().nonnegative(),
    }),
  ),
})

type ISTParts = {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

function getISTParts(date = new Date()): ISTParts {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
  const parts = Object.fromEntries(formatter.formatToParts(date).map((p) => [p.type, p.value]))
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  }
}

function toIstDateString(parts: Pick<ISTParts, 'year' | 'month' | 'day'>): string {
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`
}

function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function istDateTimeToUtc(isoDate: string, hour: number, minute: number): Date {
  const [y, m, d] = isoDate.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d, hour - 5, minute - 30, 0))
}

function getCurrentShiftDefaults(): { shiftDate: string; shiftType: 'day' | 'night' } {
  const now = getISTParts()
  const today = toIstDateString(now)
  if (now.hour >= 8 && now.hour < 20) {
    return { shiftDate: today, shiftType: 'day' }
  }
  if (now.hour >= 20) {
    return { shiftDate: today, shiftType: 'night' }
  }
  return { shiftDate: addDays(today, -1), shiftType: 'night' }
}

function getShiftEndUtc(shiftDate: string, shiftType: 'day' | 'night'): Date {
  if (shiftType === 'day') return istDateTimeToUtc(shiftDate, 20, 0)
  const nextDate = addDays(shiftDate, 1)
  return istDateTimeToUtc(nextDate, 8, 0)
}

async function autoCloseExpiredActiveShift(orgId: string, lineId: string, actorUserId?: string) {
  const supabase = getSupabaseAdmin()
  const { data: active } = await supabase
    .from('production_line_shifts')
    .select('*').eq('organization_id', orgId)
    .eq('production_line_id', lineId)
    .eq('status', 'in_progress')
    .maybeSingle()
  if (!active) return
  const endUtc = getShiftEndUtc(active.shift_date as string, active.shift_type as 'day' | 'night')
  if (new Date() <= endUtc) return

  await supabase
    .from('production_line_shifts').update({
      status: 'ended',
      ended_at: new Date().toISOString(),
      terminated_by: actorUserId ?? null,
      termination_reason: 'Auto closed at shift boundary',
      updated_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', active.id)
}

async function getLineStatusMap(orgId: string, lineIds: string[], actorUserId?: string): Promise<Map<string, 'running' | 'resting'>> {
  const statusMap = new Map<string, 'running' | 'resting'>()
  lineIds.forEach((id) => statusMap.set(id, 'resting'))
  if (lineIds.length === 0) return statusMap

  const supabase = getSupabaseAdmin()
  const { data: activeShifts } = await supabase
    .from('production_line_shifts')
    .select('id, production_line_id, shift_date, shift_type').eq('organization_id', orgId)
    .in('production_line_id', lineIds)
    .eq('status', 'in_progress')

  for (const shift of activeShifts ?? []) {
    const endUtc = getShiftEndUtc(shift.shift_date as string, shift.shift_type as 'day' | 'night')
    if (new Date() > endUtc) {
      await supabase
        .from('production_line_shifts').update({
          status: 'ended',
          ended_at: new Date().toISOString(),
          terminated_by: actorUserId ?? null,
          termination_reason: 'Auto closed at shift boundary',
          updated_at: new Date().toISOString(),
        }).eq('organization_id', orgId).eq('id', shift.id)
    }
  }

  const { data: refreshed } = await supabase
    .from('production_line_shifts')
    .select('production_line_id').eq('organization_id', orgId)
    .in('production_line_id', lineIds)
    .eq('status', 'in_progress')

  for (const row of refreshed ?? []) statusMap.set(row.production_line_id as string, 'running')
  return statusMap
}

async function getLineDetailBundle(orgId: string, lineId: string, shiftId?: string) {
  const supabase = getSupabaseAdmin()
  const { data: line, error: lineErr } = await supabase
    .from('production_lines')
    .select(
      `
      *,
      line_incharge:employees(*),
      production_line_items(item_id, items(*))
      `,
    ).eq('organization_id', orgId)
    .eq('id', lineId)
    .maybeSingle()

  if (lineErr || !line) return { error: lineErr?.message ?? 'Production line not found', data: null }

  const { data: shifts } = await supabase
    .from('production_line_shifts')
    .select(
      `
      *,
      product_item:items(id, sku, name),
      production_shift_reports(
        id,
        item_produced_id,
        qty_produced,
        rejection_qty,
        submitted_at,
        production_shift_report_materials(*, item:items(id, sku, name)),
        item_produced:items(id, sku, name)
      )
      `,
    ).eq('organization_id', orgId)
    .eq('production_line_id', lineId)
    .order('started_at', { ascending: false })
    .limit(100)

  const activeShift = (shifts ?? []).find((s) => s.status === 'in_progress') ?? null
  const pendingReportShift =
    (shifts ?? []).find((s) => s.status === 'ended') ??
    null
  const focusShift =
    (shiftId ? (shifts ?? []).find((s) => s.id === shiftId) : null) ??
    activeShift ??
    pendingReportShift ??
    (shifts?.[0] ?? null)

  let materialIssues: unknown[] = []
  let logs: unknown[] = []
  let lineMaterials: unknown[] = []
  let lineWastageMaterials: unknown[] = []
  if (focusShift) {
    const { data: issues } = await supabase
      .from('production_shift_material_issues')
      .select('*, item:items(id, sku, name)').eq('organization_id', orgId)
      .eq('production_shift_id', focusShift.id)
      .order('created_at', { ascending: true })
    materialIssues = issues ?? []

    const { data: shiftLogs } = await supabase
      .from('production_shift_logs')
      .select('*').eq('organization_id', orgId)
      .eq('production_shift_id', focusShift.id)
      .order('logged_at', { ascending: false })
    logs = shiftLogs ?? []
  }

  const { data: lmRows } = await supabase
    .from('production_line_materials')
    .select('id, item_id, qty_on_hand, updated_at, item:items(id, sku, name)').eq('organization_id', orgId)
    .eq('production_line_id', lineId)
    .gt('qty_on_hand', 0)
    .order('updated_at', { ascending: false })
  lineMaterials = lmRows ?? []
  const { data: lrmRows } = await supabase
    .from('production_line_wastage_materials')
    .select('id, item_id, qty_on_hand, updated_at, item:items(id, sku, name)').eq('organization_id', orgId)
    .eq('production_line_id', lineId)
    .gt('qty_on_hand', 0)
    .order('updated_at', { ascending: false })
  lineWastageMaterials = (lrmRows ?? []).map((r) => ({ ...r, bucket: 'wastage' }))

  return {
    error: null,
    data: {
      line,
      active_shift: activeShift,
      pending_report_shift: pendingReportShift,
      focus_shift: focusShift,
      material_issues: materialIssues,
      shift_logs: logs,
      summary_rows: shifts ?? [],
      line_materials: [...(lineMaterials as any[]), ...(lineWastageMaterials as any[])],
      status: activeShift ? 'running' : 'resting',
    },
  }
}

async function getShiftReportBundle(orgId: string, lineId: string, shiftId: string) {
  const supabase = getSupabaseAdmin()
  const { data: shift, error } = await supabase
    .from('production_line_shifts')
    .select(
      `
      *,
      line:production_lines(id, name),
      product_item:items(id, sku, name),
      report:production_shift_reports(
        *,
        item_produced:items(id, sku, name),
        materials:production_shift_report_materials(*, item:items(id, sku, name))
      )
      `,
    ).eq('organization_id', orgId)
    .eq('id', shiftId)
    .eq('production_line_id', lineId)
    .maybeSingle()
  if (error || !shift) return { error: error?.message ?? 'Shift not found', data: null }

  const { data: issues } = await supabase
    .from('production_shift_material_issues')
    .select('*, item:items(id, sku, name)').eq('organization_id', orgId)
    .eq('production_shift_id', shiftId)
    .order('created_at', { ascending: true })

  const startedBy = shift.created_by
    ? (
        await supabase
          .from('users')
          .select('id, first_name, last_name, email')
          .eq('id', shift.created_by as string)
          .maybeSingle()
      ).data
    : null
  const endedBy = shift.terminated_by
    ? (
        await supabase
          .from('users')
          .select('id, first_name, last_name, email')
          .eq('id', shift.terminated_by as string)
          .maybeSingle()
      ).data
    : null

  const actorUserIds = [shift.created_by, shift.terminated_by].filter(Boolean) as string[]
  const { data: actorEmployees } = actorUserIds.length
    ? await supabase.from('employees').select('user_id, employee_code, full_name').eq('organization_id', orgId).in('user_id', actorUserIds)
    : { data: [] as Array<{ user_id: string; employee_code: string | null; full_name: string | null }> }
  const employeeByUser = new Map((actorEmployees ?? []).map((e) => [e.user_id, e]))

  return {
    error: null,
    data: {
      shift: {
        ...shift,
        end_mode: String(shift.termination_reason || '').toLowerCase().includes('auto')
          ? 'auto'
          : shift.ended_at
            ? 'manual'
            : null,
      },
      material_issues: issues ?? [],
      started_by: startedBy
        ? {
            ...startedBy,
            employee: employeeByUser.get(shift.created_by as string) ?? null,
          }
        : null,
      ended_by: endedBy
        ? {
            ...endedBy,
            employee: employeeByUser.get(shift.terminated_by as string) ?? null,
          }
        : null,
    },
  }
}

productionLinesRouter.get('/', async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('production_lines')
    .select(
      `
      *,
      line_incharge:employees(*),
      production_line_items(item_id, items(*))
      `,
    ).eq('organization_id', orgId)
    .order('created_at', { ascending: false })

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  const rows = data ?? []
  const statusMap = await getLineStatusMap(orgId, rows.map((r) => r.id as string), _req.appUser?.id)
  const withStatus = rows.map((r) => ({ ...r, line_status: statusMap.get(r.id as string) ?? 'resting' }))
  res.json({ data: withStatus })
})

productionLinesRouter.get('/:id', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('production_lines')
    .select(
      `
      *,
      line_incharge:employees(*),
      production_line_items(item_id, items(*))
      `,
    ).eq('organization_id', orgId)
    .eq('id', req.params.id)
    .maybeSingle()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  if (!data) {
    res.status(404).json({ error: 'Production line not found' })
    return
  }
  const statusMap = await getLineStatusMap(orgId, [data.id as string], req.appUser?.id)
  res.json({ data: { ...data, line_status: statusMap.get(data.id as string) ?? 'resting' } })
})

productionLinesRouter.get('/:id/details', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  await autoCloseExpiredActiveShift(orgId, req.params.id, req.appUser?.id)
  const selectedShiftId = typeof req.query.shift_id === 'string' ? req.query.shift_id : undefined
  const detail = await getLineDetailBundle(orgId, req.params.id, selectedShiftId)
  if (!detail.data) {
    res.status(404).json({ error: detail.error ?? 'Production line not found' })
    return
  }
  res.json({ data: detail.data })
})

productionLinesRouter.get('/:id/shifts/:shiftId/report', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  await autoCloseExpiredActiveShift(orgId, req.params.id, req.appUser?.id)
  const bundle = await getShiftReportBundle(orgId, req.params.id, req.params.shiftId)
  if (!bundle.data) {
    res.status(404).json({ error: bundle.error ?? 'Shift not found' })
    return
  }
  res.json({ data: bundle.data })
})

productionLinesRouter.get('/:id/open-sales-orders', async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('sales_orders')
    .select('id, order_number, status, customer:customers(id, name)').eq('organization_id', orgId)
    .not('status', 'in', '(deleted,rejected,completed)')
    .order('created_at', { ascending: false })
    .limit(200)

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

productionLinesRouter.post('/', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = createProductionLineSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const dedupedItemIds = [...new Set(parsed.data.item_ids)]

  const { data: itemRows, error: itemsLookupErr } = await supabase
    .from('items')
    .select('id, item_type').eq('organization_id', orgId)
    .in('id', dedupedItemIds)
  if (itemsLookupErr) {
    res.status(500).json({ error: itemsLookupErr.message })
    return
  }
  if (!itemRows || itemRows.length !== dedupedItemIds.length) {
    res.status(400).json({ error: 'One or more items not found' })
    return
  }
  const invalidProduce = itemRows.filter(
    (r) => r.item_type !== 'finished_good' && r.item_type !== 'semi_finished',
  )
  if (invalidProduce.length > 0) {
    res.status(400).json({
      error: 'Produces must be finished goods or semi-finished items only',
    })
    return
  }

  const { data: line, error: lineErr } = await supabase
    .from('production_lines')
    .insert(withOrgId(orgId, {
      name: parsed.data.name,
      line_incharge_id: parsed.data.line_incharge_id,
      line_type: parsed.data.line_type,
    }))
    .select('*')
    .single()

  if (lineErr) {
    res.status(500).json({ error: lineErr.message })
    return
  }

  const linkRows = dedupedItemIds.map((itemId) => ({
    production_line_id: line.id,
    item_id: itemId,
  }))

  const { error: linkErr } = await supabase.from('production_line_items').insert(
    linkRows.map((row) => withOrgId(orgId, row)),
  )
  if (linkErr) {
    await supabase.from('production_lines').delete().eq('organization_id', orgId).eq('id', line.id)
    res.status(500).json({ error: linkErr.message })
    return
  }

  const { data: full, error: fullErr } = await supabase
    .from('production_lines')
    .select(
      `
      *,
      line_incharge:employees(*),
      production_line_items(item_id, items(*))
      `,
    ).eq('organization_id', orgId)
    .eq('id', line.id)
    .single()

  if (fullErr) {
    res.status(500).json({ error: fullErr.message })
    return
  }

  res.status(201).json({ data: full })
})

productionLinesRouter.post('/:id/start-shift', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = startShiftSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  const supabase = getSupabaseAdmin()
  await autoCloseExpiredActiveShift(orgId, req.params.id, req.appUser.id)

  const { data: activeShift } = await supabase
    .from('production_line_shifts')
    .select('id').eq('organization_id', orgId)
    .eq('production_line_id', req.params.id)
    .eq('status', 'in_progress')
    .maybeSingle()
  if (activeShift) {
    res.status(400).json({ error: 'A shift is already in progress for this line' })
    return
  }

  const { data: pendingReport } = await supabase
    .from('production_line_shifts')
    .select('id, shift_date, shift_type').eq('organization_id', orgId)
    .eq('production_line_id', req.params.id)
    .eq('status', 'ended')
    .order('started_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (pendingReport) {
    res.status(400).json({
      error: `Submit shift report for ${pendingReport.shift_date} (${pendingReport.shift_type}) before starting next shift`,
    })
    return
  }

  const defaults = getCurrentShiftDefaults()
  const shiftDate = parsed.data.shift_date || defaults.shiftDate
  const shiftType = parsed.data.shift_type || defaults.shiftType

  const products =
    (parsed.data.products ?? [])
      .map((p) => ({ item_id: p.item_id, target_qty: Number(p.target_qty) }))
      .filter((p) => p.target_qty > 0) ??
    []
  const fallbackItemId = parsed.data.product_item_id ?? products[0]?.item_id
  const fallbackTarget = Number(parsed.data.target_qty ?? 0)
  const totalTargetQty =
    products.length > 0
      ? products.reduce((s, p) => s + Number(p.target_qty), 0)
      : fallbackTarget
  if (!fallbackItemId || totalTargetQty <= 0) {
    res.status(400).json({ error: 'At least one product item with positive qty is required' })
    return
  }

  const { data: shift, error: shiftErr } = await supabase
    .from('production_line_shifts')
    .insert(withOrgId(orgId, {
      production_line_id: req.params.id,
      product_item_id: fallbackItemId,
      shift_date: shiftDate,
      shift_type: shiftType,
      target_qty: totalTargetQty,
      created_by: req.appUser.id,
      status: 'in_progress',
      started_at: new Date().toISOString(),
    }))
    .select('*')
    .single()
  if (shiftErr) {
    res.status(500).json({ error: shiftErr.message })
    return
  }

  const shiftProducts = products.length > 0 ? products : [{ item_id: fallbackItemId, target_qty: totalTargetQty }]
  const { error: spErr } = await supabase.from('production_shift_products').insert(
    shiftProducts.map((p) =>
      withOrgId(orgId, {
        production_shift_id: shift.id,
        item_id: p.item_id,
        target_qty: p.target_qty,
        produced_qty: 0,
      }),
    ),
  )
  if (spErr) {
    await supabase.from('production_line_shifts').delete().eq('organization_id', orgId).eq('id', shift.id)
    res.status(500).json({ error: spErr.message })
    return
  }

  const issueRows = parsed.data.material_issues.map((m) => {
    const opening = Number(m.opening_balance ?? 0)
    const newIssue = Number(m.new_issue_qty ?? 0)
    const total = opening + newIssue
    return {
      production_shift_id: shift.id,
      item_id: m.item_id,
      opening_balance: opening,
      new_issue_qty: newIssue,
      total_qty: total,
      issued_on: shiftDate,
    }
  })
  const { error: issueErr } = await supabase.from('production_shift_material_issues').insert(
    issueRows.map((row) => withOrgId(orgId, row)),
  )
  if (issueErr) {
    await supabase.from('production_line_shifts').delete().eq('organization_id', orgId).eq('id', shift.id)
    res.status(500).json({ error: issueErr.message })
    return
  }

  const detail = await getLineDetailBundle(orgId, req.params.id)
  res.status(201).json({ data: detail.data })
})

productionLinesRouter.post('/:id/change-target', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = changeTargetSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  await autoCloseExpiredActiveShift(orgId, req.params.id, req.appUser?.id)
  const supabase = getSupabaseAdmin()
  const { data: activeShift } = await supabase
    .from('production_line_shifts')
    .select('id').eq('organization_id', orgId)
    .eq('production_line_id', req.params.id)
    .eq('status', 'in_progress')
    .maybeSingle()
  if (!activeShift) {
    res.status(400).json({ error: 'No active shift to update target qty' })
    return
  }
  const { data, error } = await supabase
    .from('production_line_shifts').update({ target_qty: parsed.data.target_qty, updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', activeShift.id)
    .select('*')
    .single()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

productionLinesRouter.post('/:id/log-produced', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = logProducedSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  await autoCloseExpiredActiveShift(orgId, req.params.id, req.appUser.id)
  const supabase = getSupabaseAdmin()
  const { data: activeShift } = await supabase
    .from('production_line_shifts')
    .select('id, produced_qty').eq('organization_id', orgId)
    .eq('production_line_id', req.params.id)
    .eq('status', 'in_progress')
    .maybeSingle()
  if (!activeShift) {
    res.status(400).json({ error: 'No active shift to log production' })
    return
  }

  const produced = Number(activeShift.produced_qty ?? 0) + Number(parsed.data.produced_qty)
  const { error: logErr } = await supabase.from('production_shift_logs').insert(
    withOrgId(orgId, {
      production_shift_id: activeShift.id,
      produced_qty: parsed.data.produced_qty,
      note: parsed.data.note ?? null,
      logged_by: req.appUser.id,
    }),
  )
  if (logErr) {
    res.status(500).json({ error: logErr.message })
    return
  }
  const { data, error } = await supabase
    .from('production_line_shifts').update({ produced_qty: produced, updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', activeShift.id)
    .select('*')
    .single()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

productionLinesRouter.post('/:id/terminate-shift', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = terminateShiftSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  await autoCloseExpiredActiveShift(orgId, req.params.id, req.appUser.id)
  const supabase = getSupabaseAdmin()
  const { data: activeShift } = await supabase
    .from('production_line_shifts')
    .select('id').eq('organization_id', orgId)
    .eq('production_line_id', req.params.id)
    .eq('status', 'in_progress')
    .maybeSingle()
  if (!activeShift) {
    res.status(400).json({ error: 'No active shift to terminate' })
    return
  }

  const { data, error } = await supabase
    .from('production_line_shifts').update({
      status: 'ended',
      ended_at: new Date().toISOString(),
      terminated_by: req.appUser.id,
      termination_reason: parsed.data.reason || 'Manually terminated',
      updated_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', activeShift.id)
    .select('*')
    .single()
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

productionLinesRouter.post('/:id/submit-shift-report', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const parsed = submitShiftReportSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: shift, error: shiftErr } = await supabase
    .from('production_line_shifts')
    .select('*').eq('organization_id', orgId)
    .eq('id', parsed.data.shift_id)
    .eq('production_line_id', req.params.id)
    .maybeSingle()
  if (shiftErr || !shift) {
    res.status(404).json({ error: 'Shift not found' })
    return
  }
  if (shift.status === 'report_submitted') {
    res.status(400).json({ error: 'Report already submitted for this shift' })
    return
  }
  if (shift.status === 'in_progress') {
    res.status(400).json({ error: 'Terminate the shift before submitting report' })
    return
  }

  const { data: report, error: reportErr } = await supabase
    .from('production_shift_reports')
    .insert(withOrgId(orgId, {
      production_shift_id: shift.id,
      item_produced_id: parsed.data.item_produced_id,
      qty_produced: parsed.data.qty_produced,
      rejection_qty: 0,
      submitted_by: req.appUser.id,
      submitted_at: new Date().toISOString(),
    }))
    .select('*')
    .single()
  if (reportErr) {
    res.status(500).json({ error: reportErr.message })
    return
  }

  const materialRows = parsed.data.materials.map((m) => ({
    production_shift_report_id: report.id,
    item_id: m.item_id,
    closing_balance_qty: m.closing_balance_qty,
    reserved_at_line_qty: 0,
    submitted_to_store_qty: 0,
    wastage_qty: m.wastage_qty,
  }))
  if (materialRows.length > 0) {
    const { error: materialsErr } = await supabase.from('production_shift_report_materials').insert(
      materialRows.map((row) => withOrgId(orgId, row)),
    )
    if (materialsErr) {
      await supabase.from('production_shift_reports').delete().eq('organization_id', orgId).eq('id', report.id)
      res.status(500).json({ error: materialsErr.message })
      return
    }
  }

  // Material-at-hand posting:
  // 1) Credit produced FG/SFG output to line material-at-hand.
  const goodProduced = Math.max(0, Number(parsed.data.qty_produced))
  if (goodProduced > 0) {
    const { data: existingProd } = await supabase
      .from('production_line_materials')
      .select('id, qty_on_hand').eq('organization_id', orgId)
      .eq('production_line_id', req.params.id)
      .eq('item_id', parsed.data.item_produced_id)
      .maybeSingle()
    if (existingProd?.id) {
      await supabase
        .from('production_line_materials').update({
          qty_on_hand: Number(existingProd.qty_on_hand ?? 0) + goodProduced,
          updated_at: new Date().toISOString(),
        }).eq('organization_id', orgId).eq('id', existingProd.id)
    } else {
      await supabase.from('production_line_materials').insert(
        withOrgId(orgId, {
          production_line_id: req.params.id,
          item_id: parsed.data.item_produced_id,
          qty_on_hand: goodProduced,
          updated_at: new Date().toISOString(),
        }),
      )
    }

    await supabase.from('production_line_material_transactions').insert(
      withOrgId(orgId, {
        production_line_id: req.params.id,
        item_id: parsed.data.item_produced_id,
        qty_delta: goodProduced,
        reason: 'shift_end_production_credit',
        source_type: 'production_shift_reports',
        source_id: report.id,
        created_by: req.appUser.id,
      }),
    )
  }

  // 2) For each raw row, set closing balance as final at-line material.
  for (const m of parsed.data.materials) {
    const keep = Math.max(0, Number(m.closing_balance_qty))
    const wastage = Math.max(0, Number(m.wastage_qty))
    const { data: existingRaw } = await supabase
      .from('production_line_materials')
      .select('id, qty_on_hand').eq('organization_id', orgId)
      .eq('production_line_id', req.params.id)
      .eq('item_id', m.item_id)
      .maybeSingle()

    await supabase.from('production_line_material_transactions').insert(
      withOrgId(orgId, {
        production_line_id: req.params.id,
        item_id: m.item_id,
        qty_delta: keep - Number(existingRaw?.qty_on_hand ?? 0),
        reason: 'shift_end_raw_adjust',
        source_type: 'production_shift_reports',
        source_id: report.id,
        created_by: req.appUser.id,
      }),
    )

    if (existingRaw?.id) {
      await supabase
        .from('production_line_materials').update({ qty_on_hand: keep, updated_at: new Date().toISOString() }).eq('organization_id', orgId).eq('id', existingRaw.id)
    } else if (keep > 0) {
      await supabase.from('production_line_materials').insert(
        withOrgId(orgId, {
          production_line_id: req.params.id,
          item_id: m.item_id,
          qty_on_hand: keep,
          updated_at: new Date().toISOString(),
        }),
      )
    }

    if (wastage > 0) {
      const { data: existingWastage } = await supabase
        .from('production_line_wastage_materials')
        .select('id, qty_on_hand').eq('organization_id', orgId)
        .eq('production_line_id', req.params.id)
        .eq('item_id', m.item_id)
        .maybeSingle()
      if (existingWastage?.id) {
        await supabase
          .from('production_line_wastage_materials').update({
            qty_on_hand: Number(existingWastage.qty_on_hand ?? 0) + wastage,
            updated_at: new Date().toISOString(),
          }).eq('organization_id', orgId).eq('id', existingWastage.id)
      } else {
        await supabase.from('production_line_wastage_materials').insert(
          withOrgId(orgId, {
            production_line_id: req.params.id,
            item_id: m.item_id,
            qty_on_hand: wastage,
            updated_at: new Date().toISOString(),
          }),
        )
      }
    }
  }

  const { error: upShiftErr } = await supabase
    .from('production_line_shifts').update({
      status: 'report_submitted',
      produced_qty: parsed.data.qty_produced,
      updated_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', shift.id)
  if (upShiftErr) {
    res.status(500).json({ error: upShiftErr.message })
    return
  }

  res.status(201).json({ data: report })
})
