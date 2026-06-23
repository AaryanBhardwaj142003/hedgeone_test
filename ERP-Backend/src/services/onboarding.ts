import { getSupabaseAdmin } from '../lib/supabase.js'

export const ONBOARDING_TASK_KEYS = [
  'company_profile',
  'add_employees',
  'import_customers',
  'import_suppliers',
  'import_products',
  'configure_warehouses',
  'configure_chart_of_accounts',
  'invite_team',
  'first_invoice',
  'first_purchase_order',
] as const

export type OnboardingTaskKey = (typeof ONBOARDING_TASK_KEYS)[number]

export type OnboardingTaskStatus = 'pending' | 'skipped' | 'completed'

export type OnboardingTaskDefinition = {
  key: OnboardingTaskKey
  title: string
  description: string
  href: string
  importSegment?: 'customers' | 'suppliers' | 'employees' | 'items'
}

export const ONBOARDING_TASK_DEFINITIONS: OnboardingTaskDefinition[] = [
  {
    key: 'company_profile',
    title: 'Complete company profile',
    description: 'Add legal name, GSTIN, and invoice letterhead details.',
    href: '/dashboard/finance/settings',
  },
  {
    key: 'add_employees',
    title: 'Add employees',
    description: 'Create your team or import from CSV.',
    href: '/dashboard/hr/employees',
    importSegment: 'employees',
  },
  {
    key: 'import_customers',
    title: 'Import customers',
    description: 'Bring in OEMs, distributors, and retail accounts.',
    href: '/dashboard/import-export?segment=customers',
    importSegment: 'customers',
  },
  {
    key: 'import_suppliers',
    title: 'Import suppliers / vendors',
    description: 'Set up domestic and international vendors.',
    href: '/dashboard/import-export?segment=suppliers',
    importSegment: 'suppliers',
  },
  {
    key: 'import_products',
    title: 'Import products / inventory',
    description: 'Load SKUs, BOMs, and opening stock.',
    href: '/dashboard/import-export?segment=items',
    importSegment: 'items',
  },
  {
    key: 'configure_warehouses',
    title: 'Configure warehouses',
    description: 'Define production lines and storage locations.',
    href: '/dashboard/manufacturing/production',
  },
  {
    key: 'configure_chart_of_accounts',
    title: 'Configure chart of accounts',
    description: 'Review journal and payment account setup.',
    href: '/dashboard/finance/journal-entries',
  },
  {
    key: 'invite_team',
    title: 'Invite team members',
    description: 'Give colleagues access to LEJER modules.',
    href: '/dashboard/settings',
  },
  {
    key: 'first_invoice',
    title: 'Create first invoice',
    description: 'Raise a sales invoice from dispatch or finance.',
    href: '/dashboard/finance/sales-invoices',
  },
  {
    key: 'first_purchase_order',
    title: 'Create first purchase order',
    description: 'Start procurement with your vendors.',
    href: '/dashboard/purchase/orders',
  },
]

type TaskRow = {
  task_key: string
  status: OnboardingTaskStatus
  completed_at: string | null
  skipped_at: string | null
}

type ProgressRow = {
  wizard_completed: boolean
  wizard_step: number
  progress_percent: number
  checklist_dismissed: boolean
  checklist_intro_seen: boolean
  completed_at: string | null
}

async function countRows(
  table: string,
  organizationId: string,
  extra?: { column: string; op: 'gt'; value: number },
): Promise<number> {
  const supabase = getSupabaseAdmin()
  let q = supabase.from(table).select('id', { count: 'exact', head: true }).eq('organization_id', organizationId)
  if (extra) {
    q = q.gt(extra.column, extra.value)
  }
  const { count, error } = await q
  if (error) throw new Error(error.message)
  return count ?? 0
}

async function detectTaskCompletion(
  organizationId: string,
  taskKey: OnboardingTaskKey,
): Promise<boolean> {
  const supabase = getSupabaseAdmin()

  switch (taskKey) {
    case 'company_profile': {
      const { count, error } = await supabase
        .from('invoice_settings_profiles')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', organizationId)
        .eq('setting_type', 'company')
      if (error) throw new Error(error.message)
      if ((count ?? 0) > 0) return true

      const { data: org, error: orgErr } = await supabase
        .from('organizations')
        .select('gstin, address')
        .eq('id', organizationId)
        .maybeSingle()
      if (orgErr) throw new Error(orgErr.message)
      const address = (org?.address ?? {}) as Record<string, unknown>
      const hasAddress =
        typeof address.line1 === 'string' &&
        address.line1.trim().length > 0 &&
        typeof address.city === 'string' &&
        address.city.trim().length > 0
      return Boolean(org?.gstin?.trim() || hasAddress)
    }
    case 'add_employees':
      return (await countRows('employees', organizationId)) > 0
    case 'import_customers':
      return (await countRows('customers', organizationId)) > 0
    case 'import_suppliers':
      return (await countRows('suppliers', organizationId)) > 0
    case 'import_products':
      return (await countRows('items', organizationId)) > 0
    case 'configure_warehouses':
      return (await countRows('production_lines', organizationId)) > 0
    case 'configure_chart_of_accounts': {
      const { count, error } = await supabase
        .from('journal_entries')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', organizationId)
      if (error) throw new Error(error.message)
      return (count ?? 0) > 0
    }
    case 'invite_team': {
      const members = await countRows('organization_users', organizationId)
      const { count: invCount, error } = await supabase
        .from('invitations')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', organizationId)
      if (error) throw new Error(error.message)
      return members > 1 || (invCount ?? 0) > 0
    }
    case 'first_invoice': {
      const dispatch = await countRows('dispatch_sales_invoices', organizationId)
      if (dispatch > 0) return true
      const { count, error } = await supabase
        .from('sales_invoices')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', organizationId)
      if (error && error.code !== '42P01') throw new Error(error.message)
      return (count ?? 0) > 0
    }
    case 'first_purchase_order':
      return (await countRows('purchase_orders', organizationId)) > 0
    default:
      return false
  }
}

function computeProgressPercent(tasks: TaskRow[]): number {
  if (tasks.length === 0) return 0
  const done = tasks.filter((t) => t.status === 'completed' || t.status === 'skipped').length
  return Math.round((done / tasks.length) * 100)
}

export async function ensureOnboardingForOrganization(organizationId: string): Promise<void> {
  const supabase = getSupabaseAdmin()

  const { data: existing } = await supabase
    .from('onboarding_progress')
    .select('id')
    .eq('organization_id', organizationId)
    .maybeSingle()

  if (!existing) {
    const { error: progErr } = await supabase.from('onboarding_progress').insert({
      organization_id: organizationId,
      wizard_completed: false,
      wizard_step: 0,
      progress_percent: 0,
    })
    if (progErr) throw new Error(progErr.message)
  }

  const rows = ONBOARDING_TASK_KEYS.map((task_key) => ({
    organization_id: organizationId,
    task_key,
    status: 'pending' as const,
  }))

  for (const row of rows) {
    const { error: taskErr } = await supabase.from('onboarding_tasks').insert(row)
    if (taskErr && taskErr.code !== '23505') throw new Error(taskErr.message)
  }
}

export async function syncOnboardingTasks(organizationId: string): Promise<{
  progress: ProgressRow
  tasks: TaskRow[]
}> {
  await ensureOnboardingForOrganization(organizationId)
  const supabase = getSupabaseAdmin()
  const now = new Date().toISOString()

  const { data: taskRows, error: fetchErr } = await supabase
    .from('onboarding_tasks')
    .select('id, task_key, status, completed_at, skipped_at')
    .eq('organization_id', organizationId)

  if (fetchErr) throw new Error(fetchErr.message)

  for (const row of taskRows ?? []) {
    if (row.status !== 'pending') continue
    const key = row.task_key as OnboardingTaskKey
    if (!ONBOARDING_TASK_KEYS.includes(key)) continue
    const done = await detectTaskCompletion(organizationId, key)
    if (!done) continue

    const { error: upErr } = await supabase
      .from('onboarding_tasks')
      .update({
        status: 'completed',
        completed_at: now,
        updated_at: now,
      })
      .eq('id', row.id)
    if (upErr) throw new Error(upErr.message)
    row.status = 'completed'
    row.completed_at = now
  }

  const updatedTasks = (taskRows ?? []) as TaskRow[]
  const progressPercent = computeProgressPercent(updatedTasks)
  const allDone = progressPercent === 100

  const { data: progress, error: progErr } = await supabase
    .from('onboarding_progress')
    .update({
      progress_percent: progressPercent,
      completed_at: allDone ? now : null,
      updated_at: now,
    })
    .eq('organization_id', organizationId)
    .select(
      'wizard_completed, wizard_step, progress_percent, checklist_dismissed, checklist_intro_seen, completed_at',
    )
    .single()

  if (progErr) throw new Error(progErr.message)

  return {
    progress: progress as ProgressRow,
    tasks: updatedTasks,
  }
}

export async function getOnboardingState(organizationId: string) {
  const { progress, tasks } = await syncOnboardingTasks(organizationId)

  const taskMap = new Map(tasks.map((t) => [t.task_key, t]))

  return {
    progress: {
      wizardCompleted: progress.wizard_completed,
      wizardStep: progress.wizard_step,
      progressPercent: progress.progress_percent,
      checklistDismissed: progress.checklist_dismissed,
      checklistIntroSeen: progress.checklist_intro_seen ?? false,
      completedAt: progress.completed_at,
      isComplete: progress.progress_percent === 100,
    },
    tasks: ONBOARDING_TASK_DEFINITIONS.map((def) => {
      const row = taskMap.get(def.key)
      return {
        ...def,
        status: (row?.status ?? 'pending') as OnboardingTaskStatus,
        completedAt: row?.completed_at ?? null,
        skippedAt: row?.skipped_at ?? null,
      }
    }),
  }
}

export async function skipOnboardingTask(organizationId: string, taskKey: OnboardingTaskKey) {
  const supabase = getSupabaseAdmin()
  const now = new Date().toISOString()

  const { error } = await supabase
    .from('onboarding_tasks')
    .update({
      status: 'skipped',
      skipped_at: now,
      updated_at: now,
    })
    .eq('organization_id', organizationId)
    .eq('task_key', taskKey)
    .eq('status', 'pending')

  if (error) throw new Error(error.message)
  return getOnboardingState(organizationId)
}

export async function updateOnboardingWizard(
  organizationId: string,
  patch: { wizardStep?: number; wizardCompleted?: boolean },
) {
  const supabase = getSupabaseAdmin()
  await ensureOnboardingForOrganization(organizationId)

  const updates: Record<string, unknown> = { updated_at: new Date().toISOString() }
  if (patch.wizardStep !== undefined) updates.wizard_step = patch.wizardStep
  if (patch.wizardCompleted !== undefined) {
    updates.wizard_completed = patch.wizardCompleted
    if (patch.wizardCompleted) updates.wizard_step = 3
  }

  const { error } = await supabase
    .from('onboarding_progress')
    .update(updates)
    .eq('organization_id', organizationId)

  if (error) throw new Error(error.message)
}

/** User finished the one-time checklist screen and chose to open the dashboard. */
export async function markChecklistIntroSeen(organizationId: string) {
  const supabase = getSupabaseAdmin()
  await ensureOnboardingForOrganization(organizationId)

  const { error } = await supabase
    .from('onboarding_progress')
    .update({
      checklist_intro_seen: true,
      updated_at: new Date().toISOString(),
    })
    .eq('organization_id', organizationId)

  if (error) throw new Error(error.message)
  return getOnboardingState(organizationId)
}

export async function dismissOnboardingChecklist(organizationId: string) {
  const supabase = getSupabaseAdmin()
  const { error } = await supabase
    .from('onboarding_progress')
    .update({
      checklist_dismissed: true,
      updated_at: new Date().toISOString(),
    })
    .eq('organization_id', organizationId)

  if (error) throw new Error(error.message)
  return getOnboardingState(organizationId)
}

export function userNeedsOnboardingWizard(params: {
  organizationsCount: number
  firstName: string | null
  lastName: string | null
  phone: string | null
}): boolean {
  if (params.organizationsCount > 0) return false
  const hasName = Boolean(params.firstName?.trim() || params.lastName?.trim())
  return !hasName || !params.phone?.trim()
}
