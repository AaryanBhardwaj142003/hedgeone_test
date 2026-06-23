import 'dotenv/config'
import { decodeSupabaseJwtPayload } from './lib/extract-supabase-access-token.js'

function requireEnv(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`Missing required env: ${name}`)
  return v
}

const supabaseUrl = requireEnv('SUPABASE_URL')
const supabaseServiceRoleKey = requireEnv('SUPABASE_SERVICE_ROLE_KEY')

const svcPayload = decodeSupabaseJwtPayload(supabaseServiceRoleKey)
if (!svcPayload) {
  throw new Error(
    'SUPABASE_SERVICE_ROLE_KEY must be a JWT (three dot-separated segments). Copy the service_role secret from Supabase Dashboard → Settings → API.',
  )
}
if (svcPayload.role !== 'service_role') {
  throw new Error(
    `SUPABASE_SERVICE_ROLE_KEY must be the service_role key, not ${JSON.stringify(svcPayload.role)}. ` +
      'If you use the anon key here, PostgREST runs as "anon"; RLS hides public.users, so SELECT returns 0 rows and you get "Profile row missing after bootstrap" while auth still works.',
  )
}
const urlRef = new URL(supabaseUrl).hostname.split('.')[0]
if (typeof svcPayload.ref === 'string' && svcPayload.ref !== urlRef) {
  throw new Error(
    `SUPABASE_URL project ref "${urlRef}" does not match service_role JWT ref "${svcPayload.ref}". Use URL and service_role key from the same Supabase project.`,
  )
}

const corsOrigin =
  process.env.CORS_ORIGIN?.split(',').map((s) => s.trim()) || ['http://localhost:3000']

const frontendUrl = process.env.FRONTEND_URL?.trim() || corsOrigin[0] || 'http://localhost:3000'

export const config = {
  port: Number(process.env.PORT) || 4000,
  nodeEnv: process.env.NODE_ENV || 'development',
  supabaseUrl,
  supabaseServiceRoleKey,
  corsOrigin,
  /** Base URL for invite links (defaults to first CORS origin). */
  frontendUrl,
  /**
   * Where Supabase sends users after email confirmation (must be allowlisted in Supabase Auth).
   * Defaults to {frontendUrl}/auth/callback — same path as ERP sign-up.
   */
  authEmailRedirectTo:
    process.env.AUTH_EMAIL_REDIRECT_URL?.trim() ||
    `${frontendUrl.replace(/\/$/, '')}/auth/callback`,
}
