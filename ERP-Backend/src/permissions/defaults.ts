import type { ErpModuleRole } from '../middleware/organization.js'
import { buildPermissionKey } from './catalog.js'

function p(resource: string, action: Parameters<typeof buildPermissionKey>[1]): string {
  return buildPermissionKey(resource, action)
}

/** Baseline fetch permissions every member gets. */
const BASE_MEMBER: string[] = [
  p('organization.view', 'fetch'),
  p('home.dashboard', 'fetch'),
  p('settings.app', 'fetch'),
]

const SALES_FETCH = [
  p('sales.customers', 'fetch'),
  p('sales.orders', 'fetch'),
  p('sales.proforma', 'fetch'),
  p('sales.analytics', 'fetch'),
  p('purchase.orders', 'fetch'),
  p('purchase.receipts', 'fetch'),
  p('purchase.suppliers', 'fetch'),
  p('inventory.balances', 'fetch'),
  p('inventory.shortages', 'fetch'),
  p('inventory.items', 'fetch'),
  p('manufacturing.work_orders', 'fetch'),
  p('data.templates', 'fetch'),
]

const SALES_WRITE = [
  p('sales.customers', 'create'),
  p('sales.customers', 'update'),
  p('sales.orders', 'create'),
  p('sales.orders', 'update'),
  p('sales.proforma', 'create'),
  p('sales.orders', 'update'), // PO upload uses update path
]

const PRODUCTION_FETCH = [
  ...SALES_FETCH,
  p('inventory.bom', 'fetch'),
  p('inventory.scrap', 'fetch'),
  p('inventory.stock_entries', 'fetch'),
  p('inventory.material_issue_requests', 'fetch'),
  p('inventory.material_deposit_requests', 'fetch'),
  p('manufacturing.material_entries', 'fetch'),
  p('manufacturing.production_lines', 'fetch'),
  p('manufacturing.planning', 'fetch'),
  p('manufacturing.analytics', 'fetch'),
  p('hr.employees', 'fetch'),
  p('hr.edit_logs', 'fetch'),
]

const PRODUCTION_WRITE = [
  p('manufacturing.work_orders', 'create'),
  p('manufacturing.work_orders', 'update'),
  p('manufacturing.material_entries', 'create'),
  p('inventory.material_issue_requests', 'create'),
  p('inventory.material_deposit_requests', 'create'),
  p('manufacturing.production_lines', 'create'),
  p('manufacturing.production_lines', 'update'),
  p('manufacturing.planning', 'create'),
  p('manufacturing.planning', 'update'),
  p('manufacturing.planning', 'delete'),
  p('hr.deboard_requests', 'create'),
  p('hr.deboard_requests', 'fetch'),
]

const STORE_FETCH = [
  ...SALES_FETCH,
  p('inventory.bom', 'fetch'),
  p('inventory.scrap', 'fetch'),
  p('inventory.stock_entries', 'fetch'),
  p('inventory.material_issue_requests', 'fetch'),
  p('inventory.material_deposit_requests', 'fetch'),
  p('dispatch.orders', 'fetch'),
  p('dispatch.sales_invoice_precheck', 'fetch'),
  p('purchase.settings', 'fetch'),
]

const STORE_WRITE = [
  p('purchase.orders', 'create'),
  p('purchase.orders', 'update'),
  p('purchase.receipts', 'create'),
  p('purchase.receipts', 'update'),
  p('inventory.items', 'create'),
  p('inventory.items', 'update'),
  p('inventory.stock_entries', 'create'),
  p('inventory.material_issue_requests', 'approve'),
  p('inventory.material_issue_requests', 'reject'),
  p('inventory.material_deposit_requests', 'approve'),
  p('inventory.material_deposit_requests', 'reject'),
  p('manufacturing.work_orders', 'update'),
  p('dispatch.orders', 'create'),
  p('dispatch.orders', 'dispatch'),
  p('data.import', 'import'),
  p('data.export', 'export'),
]

const ACCOUNTANT_FETCH = [
  p('sales.customers', 'fetch'),
  p('sales.orders', 'fetch'),
  p('sales.proforma', 'fetch'),
  p('sales.analytics', 'fetch'),
  p('purchase.suppliers', 'fetch'),
  p('purchase.orders', 'fetch'),
  p('purchase.receipts', 'fetch'),
  p('purchase.invoices', 'fetch'),
  p('purchase.settings', 'fetch'),
  p('inventory.balances', 'fetch'),
  p('inventory.shortages', 'fetch'),
  p('accounts.sales_invoices', 'fetch'),
  p('accounts.invoice_requests', 'fetch'),
  p('accounts.purchase_invoices', 'fetch'),
  p('accounts.payment_entries', 'fetch'),
  p('accounts.payments', 'fetch'),
  p('accounts.general_entries', 'fetch'),
  p('accounts.journal_entries', 'fetch'),
  p('accounts.credit_notes', 'fetch'),
  p('accounts.debit_notes', 'fetch'),
  p('accounts.statement_of_account', 'fetch'),
  p('accounts.payment_reminders', 'fetch'),
  p('accounts.invoice_settings', 'fetch'),
  p('dispatch.orders', 'fetch'),
  p('dispatch.sales_invoice_precheck', 'fetch'),
  p('dispatch.sales_invoice_pdf', 'fetch'),
  p('data.templates', 'fetch'),
  p('hr.employees', 'fetch'),
  p('hr.edit_logs', 'fetch'),
]

const ACCOUNTANT_WRITE = [
  p('sales.orders', 'update'),
  p('purchase.receipts', 'create'),
  p('purchase.receipts', 'update'),
  p('purchase.invoices', 'create'),
  p('purchase.invoices', 'update'),
  p('accounts.sales_invoices', 'create'),
  p('accounts.invoice_requests', 'create'),
  p('accounts.payment_entries', 'create'),
  p('accounts.payments', 'create'),
  p('accounts.general_entries', 'create'),
  p('accounts.journal_entries', 'create'),
  p('accounts.credit_notes', 'create'),
  p('accounts.debit_notes', 'create'),
  p('accounts.statement_of_account', 'export'),
  p('accounts.invoice_settings', 'settings'),
  p('data.export', 'export'),
  p('assistant.chat', 'create'),
]

const ROLE_DEFAULTS: Record<ErpModuleRole, string[]> = {
  sales: [...BASE_MEMBER, ...SALES_FETCH, ...SALES_WRITE, p('assistant.chat', 'create')],
  production: [...BASE_MEMBER, ...PRODUCTION_FETCH, ...PRODUCTION_WRITE, p('assistant.chat', 'create')],
  store: [...BASE_MEMBER, ...STORE_FETCH, ...STORE_WRITE, p('assistant.chat', 'create')],
  accountant: [...BASE_MEMBER, ...ACCOUNTANT_FETCH, ...ACCOUNTANT_WRITE],
  erp_admin: [], // members with erp_admin use bypass; if seeded, treat as full set
}

/** Full grant set for erp_admin module role on members (rare). */
export function getErpAdminMemberDefaults(allKeys: string[]): string[] {
  return allKeys.filter((k) => !k.includes('platform.admin') && !k.includes('organization.invite'))
}

export function getDefaultPermissions(role: ErpModuleRole, allKeys?: string[]): string[] {
  if (role === 'erp_admin' && allKeys) {
    return getErpAdminMemberDefaults(allKeys)
  }
  const list = ROLE_DEFAULTS[role] ?? ROLE_DEFAULTS.sales
  return [...new Set(list)]
}

export function diffPermissions(defaults: string[], current: string[]) {
  const defSet = new Set(defaults)
  const curSet = new Set(current)
  const added = current.filter((k) => !defSet.has(k))
  const removed = defaults.filter((k) => !curSet.has(k))
  return { added, removed }
}
