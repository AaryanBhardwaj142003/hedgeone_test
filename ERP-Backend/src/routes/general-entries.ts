import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { generalEntryNumber, nextSequence } from '../lib/numbers.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId, withOrgId } from '../lib/org-scope.js'

export const generalEntriesRouter = Router()

const createSchema = z.object({
  description: z.string().min(1),
  category: z.string().optional(),
  employee_payee_id: z.string().uuid().optional(),
  amount: z.number().positive(),
  entry_date: z.string().optional(),
})

generalEntriesRouter.get('/', requireRole('admin', 'accountant'), async (_req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(_req)
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('general_entries')
    .select('*, employees(*)').eq('organization_id', orgId)
    .order('created_at', { ascending: false })
  if (error) {
    res.status(500).json({ error: error.message })
    return
  }
  res.json({ data })
})

generalEntriesRouter.post('/', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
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
  const year = new Date().getFullYear()
  const seq = await nextSequence(supabase, orgId, `ge:${year}`)
  const geNumber = generalEntryNumber(year, seq)

  const { data: ge, error } = await supabase
    .from('general_entries')
    .insert(
      withOrgId(orgId, {
        ge_number: geNumber,
        description: parsed.data.description,
        category: parsed.data.category ?? null,
        employee_payee_id: parsed.data.employee_payee_id ?? null,
        amount: parsed.data.amount,
        entry_date: parsed.data.entry_date ?? new Date().toISOString().slice(0, 10),
        created_by: req.appUser.id,
      }),
    )
    .select()
    .single()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }

  res.status(201).json({ data: ge })
})
