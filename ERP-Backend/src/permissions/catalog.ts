/**
 * Canonical permission catalog (resource.action).
 * @see ERP-Frontend/context-models/User_based_permissions.txt
 */

export type PermissionAction =
  | 'fetch'
  | 'create'
  | 'update'
  | 'delete'
  | 'approve'
  | 'reject'
  | 'request'
  | 'dispatch'
  | 'import'
  | 'export'
  | 'settings'

export type PermissionResource = {
  id: string
  label: string
  actions: PermissionAction[]
  /** Shown in member editor but not grantable (org admin bypass only). */
  adminOnly?: boolean
}

export type PermissionModule = {
  id: string
  label: string
  resources: PermissionResource[]
}

function perm(resource: string, action: PermissionAction): string {
  return `${resource}.${action}`
}

export function buildPermissionKey(resourceId: string, action: PermissionAction): string {
  return perm(resourceId, action)
}

/** All modules and resources for UI + validation. */
export const PERMISSION_MODULES: PermissionModule[] = [
  {
    id: 'organization',
    label: 'Organization',
    resources: [
      { id: 'organization.view', label: 'Organization access', actions: ['fetch'] },
      { id: 'organization.settings', label: 'Organization settings', actions: ['update', 'settings'], adminOnly: true },
      { id: 'organization.members', label: 'Members', actions: ['fetch', 'create', 'update', 'delete'], adminOnly: true },
      { id: 'organization.invite', label: 'Invite users', actions: ['create'], adminOnly: true },
      { id: 'organization.revoke_login', label: 'Revoke login', actions: ['delete'], adminOnly: true },
      { id: 'platform.admin', label: 'Platform admin', actions: ['fetch', 'update'], adminOnly: true },
    ],
  },
  {
    id: 'sales',
    label: 'Sales',
    resources: [
      { id: 'sales.customers', label: 'Customers', actions: ['fetch', 'create', 'update', 'delete'] },
      { id: 'sales.orders', label: 'Sales orders', actions: ['fetch', 'create', 'update', 'delete', 'approve', 'reject'] },
      { id: 'sales.proforma', label: 'Proforma', actions: ['fetch', 'create'] },
      { id: 'sales.analytics', label: 'Sales analytics', actions: ['fetch'] },
    ],
  },
  {
    id: 'purchase',
    label: 'Purchase',
    resources: [
      { id: 'purchase.suppliers', label: 'Suppliers', actions: ['fetch', 'create', 'update', 'delete'] },
      { id: 'purchase.orders', label: 'Purchase orders', actions: ['fetch', 'create', 'update', 'delete', 'approve'] },
      { id: 'purchase.receipts', label: 'Purchase receipts', actions: ['fetch', 'create', 'update', 'approve'] },
      { id: 'purchase.invoices', label: 'Purchase invoices', actions: ['fetch', 'create', 'update'] },
      { id: 'purchase.settings', label: 'Purchase settings', actions: ['fetch', 'settings'] },
    ],
  },
  {
    id: 'inventory',
    label: 'Inventory',
    resources: [
      { id: 'inventory.items', label: 'Items', actions: ['fetch', 'create', 'update', 'delete'] },
      { id: 'inventory.bom', label: 'BOM', actions: ['fetch', 'create', 'update', 'delete'] },
      { id: 'inventory.balances', label: 'Stock balances', actions: ['fetch'] },
      { id: 'inventory.scrap', label: 'Scrap', actions: ['fetch', 'create', 'update'] },
      { id: 'inventory.stock_entries', label: 'Stock entries', actions: ['fetch', 'create', 'delete'] },
      { id: 'inventory.shortages', label: 'Shortages', actions: ['fetch'] },
      {
        id: 'inventory.material_issue_requests',
        label: 'Material issue requests',
        actions: ['fetch', 'create', 'approve', 'reject'],
      },
      {
        id: 'inventory.material_deposit_requests',
        label: 'Deposit requests',
        actions: ['fetch', 'create', 'approve', 'reject'],
      },
      { id: 'inventory.import', label: 'Import / export', actions: ['import', 'export'] },
    ],
  },
  {
    id: 'manufacturing',
    label: 'Manufacturing',
    resources: [
      {
        id: 'manufacturing.work_orders',
        label: 'Work orders',
        actions: ['fetch', 'create', 'update', 'delete'],
      },
      {
        id: 'manufacturing.material_entries',
        label: 'Material entries',
        actions: ['fetch', 'create', 'approve'],
      },
      { id: 'manufacturing.production_lines', label: 'Production lines', actions: ['fetch', 'create', 'update'] },
      { id: 'manufacturing.planning', label: 'Planning', actions: ['fetch', 'create', 'update', 'delete'] },
      { id: 'manufacturing.analytics', label: 'Production analytics', actions: ['fetch'] },
    ],
  },
  {
    id: 'accounts',
    label: 'Accounts',
    resources: [
      { id: 'accounts.sales_invoices', label: 'Sales invoices', actions: ['fetch', 'create', 'approve'] },
      { id: 'accounts.invoice_requests', label: 'Invoice requests', actions: ['fetch', 'create', 'approve', 'reject'] },
      { id: 'accounts.purchase_invoices', label: 'Purchase invoices', actions: ['fetch', 'create', 'update'] },
      { id: 'accounts.payment_entries', label: 'Payment entries', actions: ['fetch', 'create'] },
      { id: 'accounts.payments', label: 'Payments', actions: ['fetch', 'create'] },
      { id: 'accounts.general_entries', label: 'General entries', actions: ['fetch', 'create'] },
      { id: 'accounts.journal_entries', label: 'Journal entries', actions: ['fetch', 'create'] },
      { id: 'accounts.credit_notes', label: 'Credit notes', actions: ['fetch', 'create'] },
      { id: 'accounts.debit_notes', label: 'Debit notes', actions: ['fetch', 'create'] },
      { id: 'accounts.statement_of_account', label: 'Statement of account', actions: ['fetch', 'export'] },
      { id: 'accounts.payment_reminders', label: 'Payment reminders', actions: ['fetch'] },
      { id: 'accounts.invoice_settings', label: 'Invoice settings', actions: ['fetch', 'settings'] },
    ],
  },
  {
    id: 'dispatch',
    label: 'Dispatch',
    resources: [
      { id: 'dispatch.orders', label: 'Dispatch orders', actions: ['fetch', 'create', 'approve', 'reject', 'dispatch'] },
      { id: 'dispatch.sales_invoice_precheck', label: 'Sales invoice precheck', actions: ['fetch'] },
      { id: 'dispatch.sales_invoice_pdf', label: 'Sales invoice PDF', actions: ['fetch'] },
    ],
  },
  {
    id: 'hr',
    label: 'HR / People',
    resources: [
      { id: 'hr.employees', label: 'Employees', actions: ['fetch', 'create', 'update', 'delete'] },
      { id: 'hr.employee_invite', label: 'Invite to ERP', actions: ['create'], adminOnly: true },
      { id: 'hr.employee_revoke_login', label: 'Revoke login', actions: ['delete'], adminOnly: true },
      { id: 'hr.deboard_requests', label: 'Deboard requests', actions: ['fetch', 'create', 'approve', 'reject'] },
      { id: 'hr.edit_logs', label: 'Edit logs', actions: ['fetch'] },
      { id: 'hr.import', label: 'HR import', actions: ['import'], adminOnly: true },
    ],
  },
  {
    id: 'data',
    label: 'Data tools',
    resources: [
      { id: 'data.templates', label: 'Import templates', actions: ['fetch'] },
      { id: 'data.export', label: 'Data export', actions: ['export'] },
      { id: 'data.import', label: 'Data import', actions: ['import'] },
    ],
  },
  {
    id: 'assistant',
    label: 'AI Assistant',
    resources: [{ id: 'assistant.chat', label: 'Assistant chat', actions: ['create'] }],
  },
  {
    id: 'settings',
    label: 'Settings',
    resources: [
      { id: 'settings.app', label: 'App settings', actions: ['fetch', 'settings'] },
      { id: 'admin.panel', label: 'Admin panel', actions: ['fetch', 'settings'], adminOnly: true },
      { id: 'admin.permissions', label: 'Manage permissions', actions: ['fetch', 'settings'], adminOnly: true },
    ],
  },
  {
    id: 'home',
    label: 'Home',
    resources: [{ id: 'home.dashboard', label: 'Dashboard', actions: ['fetch'] }],
  },
]

export const ALL_PERMISSION_KEYS: string[] = PERMISSION_MODULES.flatMap((mod) =>
  mod.resources.flatMap((r) => r.actions.map((a) => buildPermissionKey(r.id, a))),
)

export const ALL_PERMISSION_KEYS_SET = new Set(ALL_PERMISSION_KEYS)

/** Member-editable keys (excludes adminOnly resources). */
export const MEMBER_GRANTABLE_KEYS = new Set(
  PERMISSION_MODULES.flatMap((mod) =>
    mod.resources
      .filter((r) => !r.adminOnly)
      .flatMap((r) => r.actions.map((a) => buildPermissionKey(r.id, a))),
  ),
)

export function isValidPermissionKey(key: string): boolean {
  return ALL_PERMISSION_KEYS_SET.has(key)
}

export function isMemberGrantable(key: string): boolean {
  return MEMBER_GRANTABLE_KEYS.has(key)
}

export function catalogForApi() {
  return PERMISSION_MODULES.map((mod) => ({
    id: mod.id,
    label: mod.label,
    resources: mod.resources.map((r) => ({
      id: r.id,
      label: r.label,
      adminOnly: !!r.adminOnly,
      actions: r.actions,
      permissions: r.actions.map((a) => ({
        key: buildPermissionKey(r.id, a),
        action: a,
        adminOnly: !!r.adminOnly,
      })),
    })),
  }))
}

/** Map module id → nav prefix for sidebar gating. */
export const MODULE_NAV_PREFIX: Record<string, string> = {
  home: '/dashboard',
  sales: '/dashboard/sales',
  purchase: '/dashboard/purchase',
  inventory: '/dashboard/inventory',
  manufacturing: '/dashboard/manufacturing',
  accounts: '/dashboard/finance',
  dispatch: '/dashboard/dispatch',
  hr: '/dashboard/hr',
  settings: '/dashboard/settings',
  organization: '/dashboard/settings',
  data: '/dashboard/import-export',
  assistant: '/dashboard',
  admin: '/dashboard/admin',
}
