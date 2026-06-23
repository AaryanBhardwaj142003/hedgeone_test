import { randomBytes } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { config } from '../config.js'
import { getSupabaseAdmin, getSupabaseAuthAdmin, publicUsers } from '../lib/supabase.js'
import type { ErpModuleRole } from '../middleware/organization.js'
import { seedDefaultPermissions } from '../permissions/storage.js'

const INVITE_TTL_HOURS = 36

export type ErpAccessInfo = {
  hasLogin: boolean
  loginEmail: string | null
  pendingInvitation: {
    expiresAt: string
    inviteUrl: string
  } | null
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

function inviteToken(): string {
  return randomBytes(32).toString('hex')
}

function inviteUrl(token: string): string {
  const base = config.frontendUrl.replace(/\/$/, '')
  return `${base}/invite/${token}`
}

/** Admin createUser does not send mail; trigger the same confirmation email as client signUp. */
async function sendSignupConfirmationEmail(
  authAdmin: SupabaseClient,
  email: string,
): Promise<void> {
  const { error } = await authAdmin.auth.resend({
    type: 'signup',
    email,
    options: { emailRedirectTo: config.authEmailRedirectTo },
  })
  if (error) {
    throw new Error(
      `Account created but verification email could not be sent (${error.message}). ` +
        'Check spam or ask your admin to resend confirmation.',
    )
  }
}

export function moduleRoleForDepartment(department: string | null): ErpModuleRole {
  const map: Record<string, ErpModuleRole> = {
    Sales: 'sales',
    Production: 'production',
    Quality: 'production',
    Store: 'store',
    Dispatch: 'store',
    Accounts: 'accountant',
    Impex: 'sales',
    'General Staff': 'sales',
    'Human Resources': 'erp_admin',
    Management: 'erp_admin',
  }
  return map[department ?? ''] ?? 'sales'
}

export async function loadErpAccessForEmployee(
  organizationId: string,
  employeeId: string,
  userId: string | null,
): Promise<ErpAccessInfo> {
  const supabase = getSupabaseAdmin()

  if (userId) {
    const { data: userRow } = await publicUsers(supabase)
      .select('email')
      .eq('id', userId)
      .maybeSingle()
    return {
      hasLogin: true,
      loginEmail: userRow?.email ?? null,
      pendingInvitation: null,
    }
  }

  const now = new Date().toISOString()
  const { data: pending } = await supabase
    .from('invitations')
    .select('token, expires_at')
    .eq('organization_id', organizationId)
    .eq('employee_id', employeeId)
    .is('accepted_at', null)
    .gt('expires_at', now)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (!pending) {
    return { hasLogin: false, loginEmail: null, pendingInvitation: null }
  }

  return {
    hasLogin: false,
    loginEmail: null,
    pendingInvitation: {
      expiresAt: pending.expires_at as string,
      inviteUrl: inviteUrl(pending.token as string),
    },
  }
}

export async function assertEmployeeWorkEmailAvailable(
  organizationId: string,
  email: string,
  employeeId: string,
): Promise<void> {
  const supabase = getSupabaseAdmin()
  const normalized = normalizeEmail(email)

  const { data: existingUser } = await publicUsers(supabase)
    .select('id')
    .ilike('email', normalized)
    .maybeSingle()

  if (existingUser) {
    throw new Error('A user with this email already has ERP login credentials')
  }

  const { data: otherContact } = await supabase
    .from('employee_contacts')
    .select('employee_id')
    .eq('organization_id', organizationId)
    .ilike('email', normalized)
    .neq('employee_id', employeeId)
    .maybeSingle()

  if (otherContact) {
    throw new Error('This email is already used by another employee in your organization')
  }

  const { data: otherInvite } = await supabase
    .from('invitations')
    .select('id')
    .eq('organization_id', organizationId)
    .ilike('email', normalized)
    .neq('employee_id', employeeId)
    .is('accepted_at', null)
    .gt('expires_at', new Date().toISOString())
    .maybeSingle()

  if (otherInvite) {
    throw new Error('A pending invitation already exists for this email on another employee')
  }
}

export async function createEmployeeInvitation(params: {
  organizationId: string
  employeeId: string
  invitedByUserId: string
}): Promise<{ inviteUrl: string; expiresAt: string; email: string; regenerated: boolean }> {
  const supabase = getSupabaseAdmin()

  const { data: employee, error: empErr } = await supabase
    .from('employees')
    .select('id, user_id, full_name, department, status')
    .eq('organization_id', params.organizationId)
    .eq('id', params.employeeId)
    .maybeSingle()

  if (empErr) throw new Error(empErr.message)
  if (!employee) throw new Error('Employee not found')
  if (employee.user_id) throw new Error('This employee already has ERP login access')
  if (employee.status === 'deboarded') throw new Error('Cannot invite a deboarded employee')

  const { data: contact } = await supabase
    .from('employee_contacts')
    .select('email')
    .eq('organization_id', params.organizationId)
    .eq('employee_id', params.employeeId)
    .maybeSingle()

  const email = contact?.email?.trim()
  if (!email) {
    throw new Error('Add a work email on the employee record before sending an invite')
  }

  // Invalidate any previous pending invite for this employee (regenerate flow).
  await supabase
    .from('invitations')
    .delete()
    .eq('organization_id', params.organizationId)
    .eq('employee_id', params.employeeId)
    .is('accepted_at', null)

  await assertEmployeeWorkEmailAvailable(params.organizationId, email, params.employeeId)

  const moduleRole = moduleRoleForDepartment(employee.department as string | null)
  const token = inviteToken()
  const expiresAt = new Date(Date.now() + INVITE_TTL_HOURS * 60 * 60 * 1000).toISOString()

  const { error: insErr } = await supabase.from('invitations').insert({
    organization_id: params.organizationId,
    employee_id: params.employeeId,
    email: normalizeEmail(email),
    membership_role: 'member',
    module_roles: [moduleRole],
    token,
    expires_at: expiresAt,
    invited_by: params.invitedByUserId,
  })

  if (insErr) throw new Error(insErr.message)

  return {
    inviteUrl: inviteUrl(token),
    expiresAt,
    email: normalizeEmail(email),
    regenerated: true,
  }
}

export type InvitationPreview = {
  valid: boolean
  email: string
  employeeName: string
  organizationName: string
  expiresAt: string
  expired: boolean
  alreadyAccepted: boolean
}

export async function getInvitationByToken(token: string): Promise<InvitationPreview | null> {
  const supabase = getSupabaseAdmin()
  const { data: row, error } = await supabase
    .from('invitations')
    .select('email, expires_at, accepted_at, employee_id, organization_id')
    .eq('token', token)
    .maybeSingle()

  if (error) throw new Error(error.message)
  if (!row || !row.employee_id) return null

  const [{ data: org }, { data: emp }] = await Promise.all([
    supabase
      .from('organizations')
      .select('name')
      .eq('id', row.organization_id as string)
      .maybeSingle(),
    supabase
      .from('employees')
      .select('full_name')
      .eq('id', row.employee_id as string)
      .maybeSingle(),
  ])

  const expired = new Date(row.expires_at as string).getTime() < Date.now()
  const alreadyAccepted = Boolean(row.accepted_at)

  return {
    valid: !expired && !alreadyAccepted,
    email: row.email as string,
    employeeName: emp?.full_name ?? 'Employee',
    organizationName: org?.name ?? 'Organization',
    expiresAt: row.expires_at as string,
    expired,
    alreadyAccepted,
  }
}

export async function acceptEmployeeInvitation(
  token: string,
  password: string,
): Promise<{ message: string }> {
  const supabase = getSupabaseAdmin()
  const authAdmin = getSupabaseAuthAdmin()

  const { data: invitation, error: invErr } = await supabase
    .from('invitations')
    .select('*')
    .eq('token', token)
    .maybeSingle()

  if (invErr) throw new Error(invErr.message)
  if (!invitation || !invitation.employee_id) {
    throw new Error('Invitation not found')
  }
  if (invitation.accepted_at) {
    throw new Error('This invitation has already been used')
  }
  if (new Date(invitation.expires_at as string).getTime() < Date.now()) {
    throw new Error('This invitation has expired. Ask your admin to send a new invite.')
  }

  const email = normalizeEmail(invitation.email as string)
  await assertEmployeeWorkEmailAvailable(
    invitation.organization_id as string,
    email,
    invitation.employee_id as string,
  )

  const { data: authData, error: authErr } = await authAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: false,
  })

  if (authErr) {
    if (authErr.message.toLowerCase().includes('already')) {
      throw new Error('An account with this email already exists')
    }
    throw new Error(authErr.message)
  }

  const authId = authData.user.id

  const { data: appUser, error: userErr } = await publicUsers(supabase)
    .insert({
      auth_id: authId,
      email,
      role: 'sales',
    })
    .select('id')
    .single()

  if (userErr || !appUser) {
    await authAdmin.auth.admin.deleteUser(authId)
    throw new Error(userErr?.message ?? 'Failed to create user profile')
  }

  const moduleRoles = (invitation.module_roles ?? []) as ErpModuleRole[]
  const primaryRole = moduleRoles[0] ?? 'sales'

  const { error: memErr } = await supabase.from('organization_users').insert({
    organization_id: invitation.organization_id,
    user_id: appUser.id,
    membership_role: invitation.membership_role ?? 'member',
  })

  if (memErr) {
    await authAdmin.auth.admin.deleteUser(authId)
    await publicUsers(supabase).delete().eq('id', appUser.id)
    throw new Error(memErr.message)
  }

  const { error: roleErr } = await supabase.from('organization_user_roles').insert({
    organization_id: invitation.organization_id,
    user_id: appUser.id,
    role: primaryRole,
  })

  if (roleErr) {
    await authAdmin.auth.admin.deleteUser(authId)
    await publicUsers(supabase).delete().eq('id', appUser.id)
    throw new Error(roleErr.message)
  }

  await seedDefaultPermissions(
    invitation.organization_id as string,
    appUser.id,
    primaryRole,
    supabase,
  )

  const { error: linkErr } = await supabase
    .from('employees')
    .update({ user_id: appUser.id, updated_at: new Date().toISOString() })
    .eq('id', invitation.employee_id)
    .eq('organization_id', invitation.organization_id)
    .is('user_id', null)

  if (linkErr) {
    await authAdmin.auth.admin.deleteUser(authId)
    await publicUsers(supabase).delete().eq('id', appUser.id)
    throw new Error(linkErr.message)
  }

  const { error: acceptErr } = await supabase
    .from('invitations')
    .update({ accepted_at: new Date().toISOString() })
    .eq('id', invitation.id)
    .is('accepted_at', null)

  if (acceptErr) throw new Error(acceptErr.message)

  await sendSignupConfirmationEmail(authAdmin, email)

  return {
    message:
      'Account created. We sent a verification link to your email — confirm your address, then sign in to LEJER ERP.',
  }
}

export async function revokeEmployeeLogin(params: {
  organizationId: string
  employeeId: string
}): Promise<void> {
  const supabase = getSupabaseAdmin()
  const authAdmin = getSupabaseAuthAdmin()

  const { data: employee, error: empErr } = await supabase
    .from('employees')
    .select('id, user_id')
    .eq('organization_id', params.organizationId)
    .eq('id', params.employeeId)
    .maybeSingle()

  if (empErr) throw new Error(empErr.message)
  if (!employee?.user_id) throw new Error('This employee does not have ERP login access')

  const userId = employee.user_id as string

  const { data: userRow, error: userErr } = await publicUsers(supabase)
    .select('id, auth_id, email')
    .eq('id', userId)
    .maybeSingle()

  if (userErr) throw new Error(userErr.message)
  if (!userRow?.auth_id) throw new Error('User profile not found')

  await supabase
    .from('organization_user_roles')
    .delete()
    .eq('organization_id', params.organizationId)
    .eq('user_id', userId)

  await supabase
    .from('organization_users')
    .delete()
    .eq('organization_id', params.organizationId)
    .eq('user_id', userId)

  await supabase
    .from('employees')
    .update({ user_id: null, updated_at: new Date().toISOString() })
    .eq('id', params.employeeId)
    .eq('organization_id', params.organizationId)

  await supabase
    .from('invitations')
    .delete()
    .eq('organization_id', params.organizationId)
    .eq('employee_id', params.employeeId)
    .is('accepted_at', null)

  const { error: delAuthErr } = await authAdmin.auth.admin.deleteUser(userRow.auth_id as string)
  if (delAuthErr) throw new Error(delAuthErr.message)

  const { count } = await supabase
    .from('organization_users')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)

  if ((count ?? 0) === 0) {
    await publicUsers(supabase).delete().eq('id', userId)
  }
}
