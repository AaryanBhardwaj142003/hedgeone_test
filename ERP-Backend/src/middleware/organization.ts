import type { NextFunction, Response } from 'express'
import type { AuthedRequest } from './auth.js'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { orgIdFromHeader, ORG_HEADER } from '../lib/org-scope.js'
import { permissionsForLegacyRoles } from '../permissions/route-permissions.js'
import { loadUserPermissions } from '../permissions/storage.js'

export type MembershipRole = 'owner' | 'admin' | 'member'
export type ErpModuleRole = 'erp_admin' | 'accountant' | 'store' | 'production' | 'sales'

/** Legacy app role names mapped to org module roles for requireRole(). */
export type AppRole = 'admin' | 'accountant' | 'store' | 'production' | 'sales'

export interface OrganizationContext {
  id: string
  name: string
  slug: string
  membershipRole: MembershipRole
}

export interface OrgAuthedRequest extends AuthedRequest {
  organization?: OrganizationContext
  organizationRoles?: ErpModuleRole[]
  userPermissions?: string[]
  isPlatformAdmin?: boolean
}

function pathExemptFromOrg(path: string, method: string): boolean {
  if (path.startsWith('/me') && (method === 'GET' || method === 'PATCH')) return true
  if (path === '/organizations' && (method === 'GET' || method === 'POST')) return true
  if (/^\/organizations\/[^/]+\/switch$/.test(path) && method === 'POST') return true
  if (/^\/invitations\/[^/]+\/accept$/.test(path) && method === 'POST') return true
  if (path.startsWith('/platform')) return true
  return false
}

export async function organizationMiddleware(
  req: OrgAuthedRequest,
  res: Response,
  next: NextFunction,
) {
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const supabase = getSupabaseAdmin()
  const basePath = req.path.replace(/^\/api/, '') || req.path

  const { data: platformRow } = await supabase
    .from('platform_admins')
    .select('user_id')
    .eq('user_id', req.appUser.id)
    .maybeSingle()

  req.isPlatformAdmin = !!platformRow

  if (pathExemptFromOrg(basePath, req.method)) {
    next()
    return
  }

  const headerOrgId = orgIdFromHeader(req.headers[ORG_HEADER])

  const { data: memberships, error: memErr } = await supabase
    .from('organization_users')
    .select('organization_id, membership_role, organizations(id, name, slug)')
    .eq('user_id', req.appUser.id)

  if (memErr) {
    res.status(500).json({ error: memErr.message })
    return
  }

  const orgList = (memberships ?? []).map((m) => {
    const rawOrg = m.organizations as { id: string; name: string; slug: string } | { id: string; name: string; slug: string }[] | null
    const org = Array.isArray(rawOrg) ? (rawOrg[0] ?? null) : rawOrg
    return {
      organizationId: m.organization_id as string,
      membershipRole: m.membership_role as MembershipRole,
      org,
    }
  })

  let activeOrgId = headerOrgId

  if (!activeOrgId && orgList.length === 1) {
    activeOrgId = orgList[0].organizationId
  }

  if (!activeOrgId && req.isPlatformAdmin) {
    // Platform admin without header: use first org if any, else allow through for platform routes
    if (basePath.startsWith('/platform')) {
      next()
      return
    }
    if (orgList.length > 0) {
      activeOrgId = orgList[0].organizationId
    }
  }

  if (!activeOrgId) {
    if (orgList.length === 0) {
      res.status(403).json({
        error: 'No organization membership',
        hint: 'Create an organization via POST /api/organizations',
      })
      return
    }
    res.status(400).json({
      error: 'Missing organization context',
      hint: `Send ${ORG_HEADER} header with one of your organization IDs`,
      organizations: orgList.map((o) => ({
        id: o.organizationId,
        name: o.org?.name,
        slug: o.org?.slug,
      })),
    })
    return
  }

  const membership = orgList.find((o) => o.organizationId === activeOrgId)

  if (!membership && !req.isPlatformAdmin) {
    res.status(403).json({ error: 'Not a member of this organization' })
    return
  }

  let orgName = membership?.org?.name ?? ''
  let orgSlug = membership?.org?.slug ?? ''
  let membershipRole: MembershipRole = membership?.membershipRole ?? 'member'

  if (!membership && req.isPlatformAdmin) {
    const { data: orgRow } = await supabase
      .from('organizations')
      .select('id, name, slug')
      .eq('id', activeOrgId)
      .maybeSingle()
    if (!orgRow) {
      res.status(404).json({ error: 'Organization not found' })
      return
    }
    orgName = orgRow.name
    orgSlug = orgRow.slug
    membershipRole = 'admin'
  }

  const { data: roleRows, error: roleErr } = await supabase
    .from('organization_user_roles')
    .select('role')
    .eq('organization_id', activeOrgId)
    .eq('user_id', req.appUser.id)

  if (roleErr) {
    res.status(500).json({ error: roleErr.message })
    return
  }

  req.organization = {
    id: activeOrgId,
    name: orgName,
    slug: orgSlug,
    membershipRole,
  }
  req.organizationRoles = (roleRows ?? []).map((r) => r.role as ErpModuleRole)

  try {
    req.userPermissions = await loadUserPermissions(activeOrgId, req.appUser.id)
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to load permissions' })
    return
  }

  next()
}

export function isPermissionBypass(req: OrgAuthedRequest): boolean {
  const membership = req.organization?.membershipRole
  if (membership === 'owner' || membership === 'admin') return true
  if ((req.organizationRoles ?? []).includes('erp_admin')) return true
  if (req.isPlatformAdmin) return true
  return false
}

export function requirePermission(...keys: string[]) {
  return (req: OrgAuthedRequest, res: Response, next: NextFunction) => {
    if (!req.appUser) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    if (isPermissionBypass(req)) {
      next()
      return
    }
    const perms = req.userPermissions ?? []
    if (keys.some((k) => perms.includes(k))) {
      next()
      return
    }
    res.status(403).json({ error: 'Forbidden' })
  }
}

/** Legacy role gates — members must hold matching granular permission keys. */
export function requireRole(...roles: AppRole[]) {
  const nonAdminRoles = roles.filter((r) => r !== 'admin')
  const keys = nonAdminRoles.length > 0 ? permissionsForLegacyRoles(...nonAdminRoles) : []

  return (req: OrgAuthedRequest, res: Response, next: NextFunction) => {
    if (!req.appUser) {
      res.status(401).json({ error: 'Unauthorized' })
      return
    }
    if (isPermissionBypass(req)) {
      next()
      return
    }
    if (nonAdminRoles.length === 0) {
      res.status(403).json({ error: 'Forbidden' })
      return
    }
    const perms = req.userPermissions ?? []
    if (keys.some((k) => perms.includes(k))) {
      next()
      return
    }
    res.status(403).json({ error: 'Forbidden' })
  }
}

export function requireOrgAdmin(req: OrgAuthedRequest, res: Response, next: NextFunction) {
  const membership = req.organization?.membershipRole
  if (!membership || !['owner', 'admin'].includes(membership)) {
    if (!req.isPlatformAdmin) {
      res.status(403).json({ error: 'Organization admin required' })
      return
    }
  }
  next()
}

export function requirePlatformAdmin(req: OrgAuthedRequest, res: Response, next: NextFunction) {
  if (!req.isPlatformAdmin) {
    res.status(403).json({ error: 'Platform admin required' })
    return
  }
  next()
}

/** Admin bypasses approval gates in business rules */
export function isErpAdmin(req: OrgAuthedRequest): boolean {
  if (req.organization?.membershipRole === 'owner' || req.organization?.membershipRole === 'admin') {
    return true
  }
  return (req.organizationRoles ?? []).includes('erp_admin')
}
