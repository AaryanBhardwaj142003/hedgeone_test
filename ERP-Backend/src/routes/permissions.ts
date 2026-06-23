import { Router } from 'express'
import { z } from 'zod'
import { getSupabaseAdmin } from '../lib/supabase.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgAdmin } from '../middleware/organization.js'
import { requireOrgId } from '../lib/org-scope.js'
import { catalogForApi, isMemberGrantable, isValidPermissionKey } from '../permissions/catalog.js'
import { diffPermissions, getDefaultPermissions } from '../permissions/defaults.js'
import {
  getPrimaryModuleRole,
  loadUserPermissions,
  replaceUserPermissions,
  seedDefaultPermissions,
} from '../permissions/storage.js'
import { ALL_PERMISSION_KEYS } from '../permissions/catalog.js'

export const permissionsRouter = Router()

permissionsRouter.get('/catalog', requireOrgAdmin, async (_req: OrgAuthedRequest, res) => {
  res.json({ modules: catalogForApi() })
})

permissionsRouter.get('/users', requireOrgAdmin, async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const supabase = getSupabaseAdmin()

  const { data: members, error: memErr } = await supabase
    .from('organization_users')
    .select('user_id, membership_role')
    .eq('organization_id', orgId)
    .eq('membership_role', 'member')

  if (memErr) {
    res.status(500).json({ error: memErr.message })
    return
  }

  const userIds = (members ?? []).map((m) => m.user_id as string).filter(Boolean)
  if (userIds.length === 0) {
    res.json({ data: [] })
    return
  }

  const { data: employees, error: empErr } = await supabase
    .from('employees')
    .select('id, user_id, employee_code, full_name, department')
    .eq('organization_id', orgId)
    .in('user_id', userIds)
    .not('user_id', 'is', null)

  if (empErr) {
    res.status(500).json({ error: empErr.message })
    return
  }

  const employeeIds = (employees ?? []).map((e) => e.id as string)
  const contactEmailByEmployeeId = new Map<string, string>()

  if (employeeIds.length > 0) {
    const { data: contacts, error: contactErr } = await supabase
      .from('employee_contacts')
      .select('employee_id, email')
      .eq('organization_id', orgId)
      .in('employee_id', employeeIds)

    if (contactErr) {
      res.status(500).json({ error: contactErr.message })
      return
    }

    for (const c of contacts ?? []) {
      const email = (c.email as string | null)?.trim()
      if (email) contactEmailByEmployeeId.set(c.employee_id as string, email)
    }
  }

  const { data: users, error: userErr } = await supabase
    .from('users')
    .select('id, email, first_name, last_name')
    .in('id', userIds)

  if (userErr) {
    res.status(500).json({ error: userErr.message })
    return
  }

  const userById = new Map((users ?? []).map((u) => [u.id as string, u]))

  const { data: roleRows } = await supabase
    .from('organization_user_roles')
    .select('user_id, role')
    .eq('organization_id', orgId)
    .in('user_id', userIds)

  const rolesByUser = new Map<string, string[]>()
  for (const r of roleRows ?? []) {
    const uid = r.user_id as string
    const list = rolesByUser.get(uid) ?? []
    list.push(r.role as string)
    rolesByUser.set(uid, list)
  }

  const data = (employees ?? []).map((emp) => {
    const uid = emp.user_id as string
    const u = userById.get(uid)
    const workEmail = contactEmailByEmployeeId.get(emp.id as string)
    return {
      userId: uid,
      employeeId: emp.id,
      employeeCode: emp.employee_code,
      fullName: emp.full_name,
      email: workEmail ?? u?.email ?? null,
      department: emp.department,
      moduleRoles: rolesByUser.get(uid) ?? [],
    }
  })

  res.json({ data })
})

permissionsRouter.get('/users/:userId', requireOrgAdmin, async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const userId = req.params.userId

  const supabase = getSupabaseAdmin()
  const { data: membership, error: memErr } = await supabase
    .from('organization_users')
    .select('membership_role')
    .eq('organization_id', orgId)
    .eq('user_id', userId)
    .maybeSingle()

  if (memErr) {
    res.status(500).json({ error: memErr.message })
    return
  }
  if (!membership) {
    res.status(404).json({ error: 'User is not a member of this organization' })
    return
  }
  if (membership.membership_role !== 'member') {
    res.status(400).json({ error: 'Only members can have permissions edited on this page' })
    return
  }

  const moduleRole = await getPrimaryModuleRole(orgId, userId)
  const defaults = getDefaultPermissions(moduleRole, ALL_PERMISSION_KEYS)
  const permissions = await loadUserPermissions(orgId, userId)
  const overrides = diffPermissions(defaults, permissions)

  res.json({
    userId,
    moduleRole,
    permissions,
    defaults,
    overrides,
  })
})

const putSchema = z.object({
  permissions: z.array(z.string()),
})

permissionsRouter.put('/users/:userId', requireOrgAdmin, async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const userId = req.params.userId
  const parsed = putSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const supabase = getSupabaseAdmin()
  const { data: membership, error: memErr } = await supabase
    .from('organization_users')
    .select('membership_role')
    .eq('organization_id', orgId)
    .eq('user_id', userId)
    .maybeSingle()

  if (memErr) {
    res.status(500).json({ error: memErr.message })
    return
  }
  if (!membership || membership.membership_role !== 'member') {
    res.status(400).json({ error: 'Only member users can be updated' })
    return
  }

  const invalid = parsed.data.permissions.filter((k) => !isValidPermissionKey(k) || !isMemberGrantable(k))
  if (invalid.length > 0) {
    res.status(400).json({ error: 'Invalid or non-grantable permissions', invalid })
    return
  }

  try {
    await replaceUserPermissions(orgId, userId, parsed.data.permissions)
    const permissions = await loadUserPermissions(orgId, userId)
    const moduleRole = await getPrimaryModuleRole(orgId, userId)
    const defaults = getDefaultPermissions(moduleRole, ALL_PERMISSION_KEYS)
    res.json({
      userId,
      moduleRole,
      permissions,
      defaults,
      overrides: diffPermissions(defaults, permissions),
    })
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to save permissions' })
  }
})

permissionsRouter.post(
  '/users/:userId/reset-defaults',
  requireOrgAdmin,
  async (req: OrgAuthedRequest, res) => {
    const orgId = requireOrgId(req)
    const userId = req.params.userId

    const supabase = getSupabaseAdmin()
    const { data: membership, error: memErr } = await supabase
      .from('organization_users')
      .select('membership_role')
      .eq('organization_id', orgId)
      .eq('user_id', userId)
      .maybeSingle()

    if (memErr) {
      res.status(500).json({ error: memErr.message })
      return
    }
    if (!membership || membership.membership_role !== 'member') {
      res.status(400).json({ error: 'Only member users can be reset' })
      return
    }

    try {
      const moduleRole = await getPrimaryModuleRole(orgId, userId)
      const permissions = await seedDefaultPermissions(orgId, userId, moduleRole)
      const defaults = getDefaultPermissions(moduleRole, ALL_PERMISSION_KEYS)
      res.json({
        userId,
        moduleRole,
        permissions,
        defaults,
        overrides: diffPermissions(defaults, permissions),
      })
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : 'Failed to reset permissions' })
    }
  },
)
