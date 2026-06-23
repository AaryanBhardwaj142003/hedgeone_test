import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import { config } from './config.js'
import {
  decodeJwtPayloadUnsafe,
  decodeSupabaseJwtPayload,
  extractSupabaseAccessToken,
} from './lib/extract-supabase-access-token.js'
import { getSupabaseAdmin, getSupabaseAuthClient, publicUsers } from './lib/supabase.js'
import { authMiddleware, normalizeAuthId } from './middleware/auth.js'
import { organizationMiddleware } from './middleware/organization.js'
import { apiRouter } from './routes/index.js'
import { invitationsPublicRouter } from './routes/invitations-public.js'

export const app = express()

app.use(helmet())
app.use(
  cors({
    origin: config.corsOrigin,
    credentials: true,
  }),
)
app.use(express.json({ limit: '2mb' }))

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'erp-backend' })
})

/** Root: browsers hit `/` by default; APIs only expose `/health` and `/api/*`. */
app.get('/', (_req, res) => {
  res.json({
    ok: true,
    service: 'erp-backend',
    hint:
      'Use GET /health or /api/* with Authorization: Bearer <access_token>. For GET /api/debug/auth-profile you may paste the sb-*-auth-token cookie value (base64-...) or the raw JWT.',
  })
})

/** Dev-only: bypasses profile bootstrap; compares JWT sub to public.users (same logic as middleware). */
if (config.nodeEnv === 'development') {
  app.get('/api/debug/auth-profile', async (req, res) => {
    const header = req.headers.authorization
    const raw = header?.startsWith('Bearer ') ? header.slice(7).trim() : null
    if (!raw) {
      res.status(401).json({ error: 'Missing bearer token' })
      return
    }
    let token: string
    try {
      token = extractSupabaseAccessToken(raw)
    } catch (e) {
      res.status(400).json({
        error: 'Could not parse Bearer value',
        details: e instanceof Error ? e.message : String(e),
        hint:
          'Paste the inner access_token only (three dot-separated parts), or the cookie value that starts with base64- (see sb-...-auth-token).',
      })
      return
    }
    const { data, error } = await getSupabaseAuthClient().auth.getUser(token)
    if (error || !data.user) {
      const claims = decodeJwtPayloadUnsafe(token)

      if (claims?.sub) {
        const sub = normalizeAuthId(claims.sub)
        const supabase = getSupabaseAdmin()
        const { data: row, error: qErr } = await publicUsers(supabase)
          .select('id,auth_id,email')
          .eq('auth_id', sub)
          .maybeSingle()
        res.json({
          note: error
            ? 'GoTrue rejected this access token; payload decoded locally without signature verification.'
            : 'No user returned from GoTrue; payload decoded locally without signature verification.',
          verifiedByGoTrue: false,
          gotrueError: error?.message ?? null,
          jwtClaimsUnverified: claims,
          jwtSubNormalized: sub,
          row: row ?? null,
          queryError: qErr?.message ?? null,
          supabaseHost: new URL(config.supabaseUrl).hostname,
          hint: 'For a verified check, copy a fresh cookie after sign-in or copy Authorization from Network on a successful /api call.',
        })
        return
      }

      res.status(401).json({
        error: 'Invalid or expired session',
        details: error?.message,
        jwtClaimsUnverified: claims,
        hint:
          claims?.exp != null && claims.exp * 1000 < Date.now()
            ? 'JWT exp is in the past — sign in again and use a fresh token.'
            : 'Sign in again and retry, or copy a fresh access_token from the Network tab.',
      })
      return
    }
    const sub = normalizeAuthId(data.user.id)
    const supabase = getSupabaseAdmin()
    const { data: row, error: qErr } = await publicUsers(supabase)
      .select('id,auth_id,email')
      .eq('auth_id', sub)
      .maybeSingle()

    const svcMeta = decodeSupabaseJwtPayload(config.supabaseServiceRoleKey)
    let restProbe: { status: number; body: unknown } | null = null
    if (!row && !qErr) {
      const u = new URL(`${config.supabaseUrl}/rest/v1/users`)
      u.searchParams.set('select', 'id,auth_id,email')
      u.searchParams.set('auth_id', `eq.${sub}`)
      const pr = await fetch(u.toString(), {
        headers: {
          apikey: config.supabaseServiceRoleKey,
          Authorization: `Bearer ${config.supabaseServiceRoleKey}`,
        },
      })
      const text = await pr.text()
      let body: unknown = text
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        /* keep raw */
      }
      restProbe = { status: pr.status, body }
    }

    res.json({
      verifiedByGoTrue: true,
      jwtSub: data.user.id,
      jwtSubNormalized: sub,
      email: data.user.email,
      row: row ?? null,
      queryError: qErr?.message ?? null,
      supabaseHost: new URL(config.supabaseUrl).hostname,
      serviceKeyRole: svcMeta?.role ?? null,
      serviceKeyRef: typeof svcMeta?.ref === 'string' ? svcMeta.ref : null,
      restProbe,
      restProbeHint:
        !row && !qErr
          ? 'If restProbe.body is [] the row is missing in public.users for this auth_id (insert via SQL or ensure_app_user). If restProbe shows rows but row is null, report a client bug.'
          : null,
    })
  })
}

app.use('/api/invitations', invitationsPublicRouter)
app.use('/api', authMiddleware, organizationMiddleware, apiRouter)

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})
