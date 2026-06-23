import { Router } from 'express'
import { z } from 'zod'
import {
  addItemCategory,
  addItemType,
  addUnitOfMeasure,
  listItemCategories,
  listItemTypes,
  listUnitsOfMeasure,
} from '../lib/item-masters.js'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId } from '../lib/org-scope.js'

export const itemMastersRouter = Router()

const nameSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
})

itemMastersRouter.get('/item-types', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  try {
    const data = await listItemTypes(getSupabaseAdmin(), orgId)
    res.json({ data })
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to load item types' })
  }
})

itemMastersRouter.post('/item-types', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = nameSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  try {
    const data = await addItemType(getSupabaseAdmin(), orgId, parsed.data.name)
    res.status(201).json({ data })
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to add item type'
    const status = /already exists/i.test(message) ? 409 : 500
    res.status(status).json({ error: message })
  }
})

itemMastersRouter.get('/units-of-measure', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  try {
    const data = await listUnitsOfMeasure(getSupabaseAdmin(), orgId)
    res.json({ data })
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to load units of measure' })
  }
})

itemMastersRouter.post('/units-of-measure', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = nameSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  try {
    const data = await addUnitOfMeasure(getSupabaseAdmin(), orgId, parsed.data.name)
    res.status(201).json({ data })
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to add unit of measure'
    const status = /already exists/i.test(message) ? 409 : 500
    res.status(status).json({ error: message })
  }
})

itemMastersRouter.get('/categories', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  try {
    const data = await listItemCategories(getSupabaseAdmin(), orgId)
    res.json({ data })
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to load categories' })
  }
})

itemMastersRouter.post('/categories', requireRole('admin', 'store'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = nameSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }
  try {
    const data = await addItemCategory(getSupabaseAdmin(), orgId, parsed.data.name)
    res.status(201).json({ data })
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to add category'
    const status = /already exists/i.test(message) ? 409 : 500
    res.status(status).json({ error: message })
  }
})
