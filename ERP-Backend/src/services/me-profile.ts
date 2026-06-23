import type { AuthedRequest } from '../middleware/auth.js'
import { getSupabaseAdmin } from '../lib/supabase.js'
import { orgIdFromHeader, ORG_HEADER } from '../lib/org-scope.js'
import { isSchemaNotReadyError } from '../lib/schema-ready.js'
import type { MembershipRole } from '../middleware/organization.js'
import { loadUserPermissions } from '../permissions/storage.js'

type OrgRow = {
  id: string
  name: string
  slug: string
  status?: string
  subscription_plan?: string
}

export type MeOnboardingSummary = {
  /** Profile + organization wizard (steps 1–2) not finished yet. */
  needsSetupWizard: boolean
  /** @deprecated Use needsSetupWizard */
  needsWizard: boolean
  /** One-time redirect to checklist after setup (before user clicks Continue to dashboard). */
  shouldRedirectToChecklist: boolean
  /** Yellow dashboard banner while setup is incomplete. */
  showOnboardingBanner: boolean
  wizardStep: number
  progressPercent: number
  isComplete: boolean
}

export type MeProfileResponse = {
  user: {
    id: string
    email: string
    firstName: string | null
    lastName: string | null
    phone: string | null
    designation: string | null
    role: string
  }
  isPlatformAdmin: boolean
  organizations: {
    id: string
    name: string
    slug: string
    status?: string
    subscriptionPlan?: string
    membershipRole?: string
  }[]
  activeOrganization: {
    id: string
    name: string
    slug: string
    membershipRole: string
  } | null
  moduleRoles: string[]
  permissions: string[]
  permissionBypass: boolean
  onboarding: MeOnboardingSummary
}

function unwrapOrg(
  raw: OrgRow | OrgRow[] | null,
): OrgRow | null {
  if (!raw) return null
  return Array.isArray(raw) ? (raw[0] ?? null) : raw
}

async function loadUserPhoneAndDesignation(
  userId: string,
): Promise<{ phone: string | null; designation: string | null }> {
  const supabase = getSupabaseAdmin()

  const { data, error } = await supabase
    .from('users')
    .select('phone, designation')
    .eq('id', userId)
    .maybeSingle()

  if (!error) {
    return {
      phone: (data?.phone as string | null) ?? null,
      designation: (data?.designation as string | null) ?? null,
    }
  }

  if (isSchemaNotReadyError(error.message)) {
    const { data: phoneRow, error: phoneErr } = await supabase
      .from('users')
      .select('phone')
      .eq('id', userId)
      .maybeSingle()

    if (!phoneErr) {
      return {
        phone: (phoneRow?.phone as string | null) ?? null,
        designation: null,
      }
    }

    if (isSchemaNotReadyError(phoneErr.message)) {
      return { phone: null, designation: null }
    }

    throw new Error(phoneErr.message)
  }

  throw new Error(error.message)
}

function buildOnboardingSummary(params: {
  organizationsCount: number
  wizardCompleted: boolean
  wizardStep: number
  checklistIntroSeen: boolean
  checklistDismissed: boolean
  progressPercent: number
  isComplete: boolean
}): MeOnboardingSummary {
  const needsSetupWizard = params.organizationsCount === 0 || !params.wizardCompleted
  const shouldRedirectToChecklist =
    !needsSetupWizard &&
    !params.checklistIntroSeen &&
    !params.isComplete
  const showOnboardingBanner =
    !needsSetupWizard &&
    params.checklistIntroSeen &&
    !params.isComplete &&
    !params.checklistDismissed

  return {
    needsSetupWizard,
    needsWizard: needsSetupWizard,
    shouldRedirectToChecklist,
    showOnboardingBanner,
    wizardStep: params.wizardStep,
    progressPercent: params.progressPercent,
    isComplete: params.isComplete,
  }
}

export async function buildMeProfile(req: AuthedRequest): Promise<MeProfileResponse> {
  const appUser = req.appUser!
  const supabase = getSupabaseAdmin()

  const { phone, designation } = await loadUserPhoneAndDesignation(appUser.id)

  const { data: platformRow } = await supabase
    .from('platform_admins')
    .select('user_id')
    .eq('user_id', appUser.id)
    .maybeSingle()

  const isPlatformAdmin = !!platformRow

  const { data: memberships, error: memErr } = await supabase
    .from('organization_users')
    .select(
      'organization_id, membership_role, organizations(id, name, slug, status, subscription_plan)',
    )
    .eq('user_id', appUser.id)

  if (memErr) {
    throw new Error(memErr.message)
  }

  const organizations = (memberships ?? []).flatMap((m) => {
    const org = unwrapOrg(
      m.organizations as OrgRow | OrgRow[] | null,
    )
    if (!org) return []
    return [
      {
        id: org.id,
        name: org.name,
        slug: org.slug,
        status: org.status,
        subscriptionPlan: org.subscription_plan,
        membershipRole: m.membership_role as MembershipRole,
      },
    ]
  })

  let activeOrgId = orgIdFromHeader(req.headers[ORG_HEADER])
  if (!activeOrgId && organizations.length === 1) {
    activeOrgId = organizations[0].id
  }

  let activeOrganization: MeProfileResponse['activeOrganization'] = null
  let moduleRoles: string[] = []
  let permissions: string[] = []
  let permissionBypass = isPlatformAdmin

  if (activeOrgId) {
    const org = organizations.find((o) => o.id === activeOrgId)
    if (org) {
      activeOrganization = {
        id: org.id,
        name: org.name,
        slug: org.slug,
        membershipRole: org.membershipRole ?? 'member',
      }

      const { data: roleRows, error: roleErr } = await supabase
        .from('organization_user_roles')
        .select('role')
        .eq('organization_id', activeOrgId)
        .eq('user_id', appUser.id)

      if (roleErr) {
        throw new Error(roleErr.message)
      }

      moduleRoles = (roleRows ?? []).map((r) => r.role as string)

      const membershipRole = org.membershipRole ?? 'member'
      permissionBypass =
        isPlatformAdmin ||
        membershipRole === 'owner' ||
        membershipRole === 'admin' ||
        moduleRoles.includes('erp_admin')

      if (!permissionBypass) {
        permissions = await loadUserPermissions(activeOrgId, appUser.id)
      }
    }
  }

  let onboarding = buildOnboardingSummary({
    organizationsCount: organizations.length,
    wizardCompleted: false,
    wizardStep: organizations.length === 0 ? 1 : 2,
    checklistIntroSeen: false,
    checklistDismissed: false,
    progressPercent: 0,
    isComplete: false,
  })

  if (organizations.length === 0) {
    onboarding = buildOnboardingSummary({
      organizationsCount: 0,
      wizardCompleted: false,
      wizardStep: 1,
      checklistIntroSeen: false,
      checklistDismissed: false,
      progressPercent: 0,
      isComplete: false,
    })
  } else if (activeOrgId) {
    let prog: {
      wizard_completed?: boolean
      wizard_step?: number
      progress_percent?: number
      checklist_dismissed?: boolean
      checklist_intro_seen?: boolean
    } | null = null

    const { data: progRow, error: progErr } = await supabase
      .from('onboarding_progress')
      .select(
        'wizard_completed, wizard_step, progress_percent, checklist_dismissed, checklist_intro_seen',
      )
      .eq('organization_id', activeOrgId)
      .maybeSingle()

    if (!progErr) {
      prog = progRow
    } else if (isSchemaNotReadyError(progErr.message)) {
      prog = {
        wizard_completed: true,
        wizard_step: 3,
        checklist_intro_seen: true,
        checklist_dismissed: false,
        progress_percent: 0,
      }
    } else {
      throw new Error(progErr.message)
    }

    const wizardCompleted = prog?.wizard_completed ?? true
    const progressPercent = prog?.progress_percent ?? 0
    const isComplete = progressPercent === 100
    const checklistIntroSeen = prog?.checklist_intro_seen ?? false
    const checklistDismissed = prog?.checklist_dismissed ?? false

    onboarding = buildOnboardingSummary({
      organizationsCount: organizations.length,
      wizardCompleted,
      wizardStep: prog?.wizard_step ?? (wizardCompleted ? 3 : 2),
      checklistIntroSeen,
      checklistDismissed,
      progressPercent,
      isComplete,
    })
  }

  return {
    user: {
      id: appUser.id,
      email: appUser.email,
      firstName: appUser.firstName,
      lastName: appUser.lastName,
      phone,
      designation,
      role: appUser.role,
    },
    isPlatformAdmin,
    organizations,
    activeOrganization,
    moduleRoles,
    permissions,
    permissionBypass,
    onboarding,
  }
}
