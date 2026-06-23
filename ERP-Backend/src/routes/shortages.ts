import { Router } from 'express'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { computeMaterialShortages } from '../services/shortage.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId } from '../lib/org-scope.js'

export const shortagesRouter = Router()

shortagesRouter.get('/', requireRole('admin', 'store', 'production', 'sales', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  try {
    const supabase = getSupabaseAdmin()
    const data = await computeMaterialShortages(supabase, orgId)
    res.json({ data })
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : 'Shortage computation failed'
    res.status(500).json({ error: msg })
  }
})
