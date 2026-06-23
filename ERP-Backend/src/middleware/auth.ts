import type { NextFunction, Request, Response } from 'express'
import type { User } from '@supabase/supabase-js'
import { config } from '../config.js'
import { getSupabaseAdmin, getSupabaseAuthClient, publicUsers } from '../lib/supabase.js'

export type {
  AppRole,
  ErpModuleRole,
  MembershipRole,
  OrgAuthedRequest,
  OrganizationContext,
} from './organization.js'
export {
  requireRole,
  requirePermission,
  requireOrgAdmin,
  requirePlatformAdmin,
  isErpAdmin,
  isErpAdmin as isAdmin,
  isPermissionBypass,
  organizationMiddleware,
} from './organization.js'

export interface AuthedRequest extends Request {
  authUser?: { id: string; email?: string }
  appUser?: {
    id: string
    authId: string
    email: string
    role: AppRole
    firstName: string | null
    lastName: string | null
  }
}

type AppRole = import('./organization.js').AppRole

type ProfileRow = {
  id: string
  auth_id: string
  email: string
  first_name: string | null
  last_name: string | null
  role: AppRole
}

const profileSelect = 'id, auth_id, email, first_name, last_name, role'

/** PostgREST compares auth_id as uuid; normalize so JWT sub always matches DB. */
export function normalizeAuthId(id: string): string {
  return id.trim().toLowerCase()
}

/**
 * Resolve public.users by auth_id, then by email (link auth_id if email matched manual / legacy row).
 */
async function loadOrLinkProfile(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  authUser: User,
): Promise<{ data: ProfileRow | null; error: Error | null }> {
  const authId = normalizeAuthId(authUser.id)

  const { data: byAuth, error: e1 } = await publicUsers(supabase)
    .select(profileSelect)
    .eq('auth_id', authId)
    .maybeSingle()

  if (e1) return { data: null, error: new Error(e1.message) }
  if (byAuth) return { data: byAuth as ProfileRow, error: null }

  const email = authUser.email?.trim()
  if (email) {
    const { data: byEmail, error: e2 } = await publicUsers(supabase)
      .select(profileSelect)
      .ilike('email', email)
      .maybeSingle()

    if (e2) return { data: null, error: new Error(e2.message) }

    if (byEmail) {
      if (normalizeAuthId(byEmail.auth_id) === authId) {
        return { data: byEmail as ProfileRow, error: null }
      }

      const { error: upErr } = await publicUsers(supabase)
        .update({ auth_id: authId, updated_at: new Date().toISOString() })
        .eq('id', byEmail.id)

      if (upErr) return { data: null, error: new Error(upErr.message) }

      const { data: linked, error: e3 } = await publicUsers(supabase)
        .select(profileSelect)
        .eq('auth_id', authId)
        .maybeSingle()

      if (e3) return { data: null, error: new Error(e3.message) }
      if (linked) return { data: linked as ProfileRow, error: null }
      return {
        data: null,
        error: new Error('Could not reload profile after linking auth_id to this login'),
      }
    }
  }

  const { error: rpcErr } = await supabase.rpc('ensure_app_user', {
    p_auth_id: authId,
    p_email: email ?? 'unknown@local',
  })

  if (rpcErr) return { data: null, error: new Error(rpcErr.message) }

  const { data: created, error: e4 } = await publicUsers(supabase)
    .select(profileSelect)
    .eq('auth_id', authId)
    .maybeSingle()

  if (e4) return { data: null, error: new Error(e4.message) }
  return { data: (created as ProfileRow) ?? null, error: null }
}

export async function authMiddleware(req: AuthedRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization
  const token = header?.startsWith('Bearer ') ? header.slice(7) : null
  if (!token) {
    res.status(401).json({ error: 'Missing bearer token' })
    return
  }

  const authClient = getSupabaseAuthClient()
  const { data, error } = await authClient.auth.getUser(token)
  if (error || !data.user) {
    res.status(401).json({ error: 'Invalid or expired session' })
    return
  }

  req.authUser = { id: data.user.id, email: data.user.email }

  const supabase = getSupabaseAdmin()
  const { data: profile, error: loadErr } = await loadOrLinkProfile(supabase, data.user)

  if (loadErr) {
    res.status(500).json({
      error: loadErr.message,
      hint:
        'If you see a duplicate key error, a public.users row may already use this email with another auth_id. In Supabase SQL: SELECT id, auth_id, email FROM public.users; and compare auth_id to Authentication → Users → User UID.',
    })
    return
  }

  if (!profile) {
    const payload: Record<string, unknown> = {
      error: 'Profile row missing after bootstrap',
      hint:
        'If SUPABASE_SERVICE_ROLE_KEY were the anon key, RLS would hide public.users (fix .env). Otherwise run in SQL: SELECT * FROM public.users WHERE auth_id = auth.uid(); or call ensure_app_user. Confirm Authentication → Users UID equals public.users.auth_id.',
    }
    if (config.nodeEnv === 'development') {
      payload.debug = {
        jwtSub: data.user.id,
        jwtSubNormalized: normalizeAuthId(data.user.id),
        supabaseHost: new URL(config.supabaseUrl).hostname,
      }
    }
    res.status(500).json(payload)
    return
  }

  req.appUser = {
    id: profile.id,
    authId: profile.auth_id,
    email: profile.email,
    role: profile.role as AppRole,
    firstName: profile.first_name,
    lastName: profile.last_name,
  }
  next()
}
