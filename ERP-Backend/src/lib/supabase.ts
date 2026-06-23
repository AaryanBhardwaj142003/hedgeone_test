import { createClient, SupabaseClient, type RealtimeClientOptions } from '@supabase/supabase-js'
import ws from 'ws'
import { config } from '../config.js'

let admin: SupabaseClient | null = null
let authOnly: SupabaseClient | null = null

const nodeRealtime: RealtimeClientOptions = {
  transport: ws as RealtimeClientOptions['transport'],
}

/** App profile table — schema explicit (`users` is a common name). */
export function publicUsers(supabase: SupabaseClient) {
  return supabase.schema('public').from('users')
}

/**
 * PostgREST (from/rpc) — always attach the service-role JWT so RLS is bypassed.
 * Do not call .auth on this client (supabase-js disables auth when accessToken is set).
 */
export function getSupabaseAdmin(): SupabaseClient {
  if (!admin) {
    const key = config.supabaseServiceRoleKey
    admin = createClient(config.supabaseUrl, key, {
      auth: { persistSession: false, autoRefreshToken: false },
      accessToken: async () => key,
      db: { schema: 'public' },
      realtime: nodeRealtime,
    })
  }
  return admin
}

/**
 * GoTrue with service role — getUser(jwt), auth.admin.createUser, auth.admin.deleteUser, etc.
 * Do not use getSupabaseAdmin() for Auth Admin; that client sets accessToken and disables .auth.admin.
 */
export function getSupabaseAuthClient(): SupabaseClient {
  if (!authOnly) {
    authOnly = createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      realtime: nodeRealtime,
    })
  }
  return authOnly
}

/** Alias for Auth Admin API calls (invite signup, revoke login). */
export function getSupabaseAuthAdmin(): SupabaseClient {
  return getSupabaseAuthClient()
}
