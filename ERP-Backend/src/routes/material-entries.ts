import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { materialEntryNumber, nextSequence } from '../lib/numbers.js'
import { isErpAdmin, requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const materialEntriesRouter = Router()

const lineSchema = z.object({
  item_id: z.string().uuid(),
  quantity: z.number().positive(),
})

const createSchema = z.object({
  work_order_id: z.string().uuid(),
  entry_kind: z.enum(['issue_request', 'fg_submit', 'wastage_submit']),
  lines: z.array(lineSchema).min(1),
  production_employee_name: z.string().min(1).optional(),
  notes: z.string().optional(),
})

materialEntriesRouter.get('/', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()
  const wo = req.query.work_order_id as string | undefined
  let q = supabase
    .from('material_entries')
    .select('*, work_orders(*), material_entry_lines(*, items(*))').eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (wo) q = q.eq('work_order_id', wo)
  const { data, error } = await q
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

materialEntriesRouter.post('/', requireRole('admin', 'production'), async (req: OrgAuthedRequest, res) => {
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
  const { data: wo, error: woErr } = await supabase
    .from('work_orders')
    .select('id, sequence_base').eq('organization_id', orgId)
    .eq('id', parsed.data.work_order_id)
    .single()

  if (woErr || !wo) {
    res.status(404).json({ error: 'Work order not found' })
    return
  }

  const sequenceBase = wo.sequence_base as string
  const sub = await nextSequence(supabase, orgId, `me:${sequenceBase}`)
  const meNumber = materialEntryNumber(sequenceBase, sub)

  const admin = isErpAdmin(req)
  const needsApproval = parsed.data.entry_kind === 'issue_request' && !admin
  const status = needsApproval ? 'pending_approval' : 'approved'
  if (parsed.data.entry_kind === 'fg_submit' || parsed.data.entry_kind === 'wastage_submit') {
    // FG / wastage handoff: approved for store to post stock
  }

  const insertMe = {
    me_number: meNumber,
    work_order_id: parsed.data.work_order_id,
    sequence_base: sequenceBase,
    sub_index: sub,
    entry_kind: parsed.data.entry_kind,
    status,
    production_employee_name: parsed.data.production_employee_name ?? null,
    notes: parsed.data.notes ?? null,
    created_by: req.appUser.id,
    approved_by: !needsApproval ? req.appUser.id : null,
    approved_at: !needsApproval ? new Date().toISOString() : null,
  }

  const { data: me, error: meErr } = await supabase
    .from('material_entries')
    .insert(withOrgId(orgId, insertMe))
    .select()
    .single()

  if (meErr) {
    res.status(500).json({ error: meErr.message })
    return
  }

  const { error: liErr } = await supabase.from('material_entry_lines').insert(
    parsed.data.lines.map((l) =>
      withOrgId(orgId, {
        material_entry_id: me.id,
        item_id: l.item_id,
        quantity: l.quantity,
      }),
    ),
  )

  if (liErr) {
    res.status(500).json({ error: liErr.message })
    return
  }

  if (parsed.data.entry_kind === 'wastage_submit') {
    for (const l of parsed.data.lines) {
      await supabase.from('wastage').insert(
        withOrgId(orgId, {
          work_order_id: parsed.data.work_order_id,
          material_entry_id: me.id,
          item_id: l.item_id,
          quantity: l.quantity,
          status: 'pending',
        }),
      )
    }
  }

  const { data: full } = await supabase
    .from('material_entries')
    .select('*, work_orders(*), material_entry_lines(*, items(*))').eq('organization_id', orgId)
    .eq('id', me.id)
    .single()

  res.status(201).json({ data: full })
})

materialEntriesRouter.post('/:id/approve', requireRole('admin'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  const supabase = getSupabaseAdmin()
  const { data: me, error: gErr } = await supabase
    .from('material_entries')
    .select('*').eq('organization_id', orgId)
    .eq('id', req.params.id)
    .single()

  if (gErr || !me) {
    res.status(404).json({ error: 'Material entry not found' })
    return
  }

  if (me.entry_kind !== 'issue_request') {
    res.status(400).json({ error: 'Only material issue requests require this approval step' })
    return
  }

  if (me.status !== 'pending_approval') {
    res.status(400).json({ error: 'Not pending approval' })
    return
  }

  const { data: updated, error: uErr } = await supabase
    .from('material_entries').update({
      status: 'approved',
      approved_by: req.appUser.id,
      approved_at: new Date().toISOString(),
    }).eq('organization_id', orgId).eq('id', me.id)
    .select()
    .single()

  if (uErr) {
    res.status(500).json({ error: uErr.message })
    return
  }

  res.json({ data: updated })
})
