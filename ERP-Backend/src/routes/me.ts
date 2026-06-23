import { Router } from 'express'
import { z } from 'zod'
import type { AuthedRequest } from '../middleware/auth.js'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { isSchemaNotReadyError } from '../lib/schema-ready.js'
import { buildMeProfile } from '../services/me-profile.js'

export const meRouter = Router()

const updateProfileSchema = z.object({
  firstName: z.string().min(1).max(80),
  lastName: z.string().min(1).max(80),
  designation: z.string().min(1).max(120),
  phone: z.string().min(6).max(20),
})

meRouter.patch('/profile', async (req: AuthedRequest, res) => {
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const parsed = updateProfileSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const fullUpdate = {
    first_name: parsed.data.firstName.trim(),
    last_name: parsed.data.lastName.trim(),
    designation: parsed.data.designation.trim(),
    phone: parsed.data.phone.trim(),
    updated_at: new Date().toISOString(),
  }

  let { error } = await supabase.from('users').update(fullUpdate).eq('id', req.appUser.id)

  if (error && isSchemaNotReadyError(error.message)) {
    const { error: fallbackErr } = await supabase
      .from('users')
      .update({
        first_name: fullUpdate.first_name,
        last_name: fullUpdate.last_name,
        updated_at: fullUpdate.updated_at,
      })
      .eq('id', req.appUser.id)

    if (fallbackErr) {
      res.status(500).json({ error: fallbackErr.message })
      return
    }

    res.status(503).json({
      error: 'Profile phone and designation require a database migration',
      hint: 'Run ERP-Backend/supabase/migrations/20260529130000_user_onboarding.sql in the Supabase SQL editor.',
    })
    return
  }

  if (error) {
    res.status(500).json({ error: error.message })
    return
  }

  try {
    const profile = await buildMeProfile(req)
    res.json(profile)
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to load profile'
    res.status(500).json({ error: message })
  }
})

meRouter.get('/', async (req: AuthedRequest, res) => {
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  try {
    const profile = await buildMeProfile(req)
    res.json(profile)
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to load profile'
    res.status(500).json({ error: message })
  }
})
