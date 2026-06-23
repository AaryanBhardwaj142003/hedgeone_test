/**
 * Supabase browser cookies use `base64-<base64(JSON session)>`; JSON includes `access_token` (the real JWT).
 * For curl/debug, people often paste that whole value instead of the inner JWT.
 */
export function extractSupabaseAccessToken(raw: string): string {
  let s = raw.trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim()
  }

  const idx = s.indexOf('base64-')
  if (idx >= 0) {
    let b64 = s.slice(idx + 'base64-'.length).trim()
    b64 = b64.replace(/^["']|["']$/g, '')
    try {
      const json = Buffer.from(b64, 'base64').toString('utf8')
      const parsed = JSON.parse(json) as { access_token?: string }
      if (parsed.access_token) return parsed.access_token.trim()
    } catch {
      // fall through to raw JWT
    }
  }

  const t = s.trim()
  if (t.split('.').length === 3) return t.trim()

  throw new Error(
    'Expected a JWT (three dot-separated segments) or a Supabase session blob starting with base64-',
  )
}

/** No signature verification — dev/debug only (exp, sub). */
export function decodeJwtPayloadUnsafe(jwt: string): {
  sub?: string
  exp?: number
  expIso?: string
  session_id?: string
} | null {
  const parts = jwt.split('.')
  if (parts.length !== 3) return null
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8')
    const p = JSON.parse(json) as { sub?: string; exp?: number; session_id?: string }
    const expIso = p.exp != null ? new Date(p.exp * 1000).toISOString() : undefined
    return { ...p, expIso }
  } catch {
    return null
  }
}

/** Decode middle segment of any Supabase API JWT (anon or service_role). */
export function decodeSupabaseJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split('.')
  if (parts.length !== 3) return null
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}
