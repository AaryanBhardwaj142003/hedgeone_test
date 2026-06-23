import { Router } from 'express'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { requirePlatformAdmin, type OrgAuthedRequest } from '../middleware/organization.js'

export const platformRouter = Router()

platformRouter.get('/organizations', requirePlatformAdmin, async (_req, res) => {
  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('organizations')
    .select('id, name, slug, status, subscription_plan, created_at')
    .order('created_at', { ascending: false })

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }

  res.json({ organizations: data ?? [] })
})

platformRouter.patch('/organizations/:id', requirePlatformAdmin, async (req: OrgAuthedRequest, res) => {
  const { status, subscription_plan, name } = req.body as {
    status?: string
    subscription_plan?: string
    name?: string
  }
  const updates: Record<string, string> = {}
  if (status) updates.status = status
  if (subscription_plan) updates.subscription_plan = subscription_plan
  if (name) updates.name = name

  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: 'No updates provided' })
    return
  }

  updates.updated_at = new Date().toISOString()

  const supabase = getSupabaseAdmin()
  const { data, error } = await supabase
    .from('organizations')
    .update(updates)
    .eq('id', req.params.id)
    .select()
    .single()

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }

  res.json({ organization: data })
})
