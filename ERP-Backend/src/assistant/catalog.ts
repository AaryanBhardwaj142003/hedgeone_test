/**
 * Read-only tool catalog for the AI assistant.
 * Maps tool names to allowed roles (mirrors route requireRole patterns).
 */
import type { AppRole } from '../middleware/auth.js'

export const TOOL_NAMES = [
  'list_sales_orders',
  'get_sales_order',
  'list_work_orders',
  'get_work_order',
  'get_material_shortages',
  'list_inventory_balances',
  'get_item',
  'list_items',
  'get_statement_of_account',
  'get_payment_reminders',
  'list_purchase_orders',
  'get_purchase_order',
  'list_customers',
  'list_suppliers',
  'get_dashboard_summary',
  'get_production_pipeline',
  'get_cash_position',
  'get_inventory_health',
] as const

export type ToolName = (typeof TOOL_NAMES)[number]

type RoleSpec = AppRole[] | 'all'

export const TOOL_ROLE_MATRIX: Record<ToolName, RoleSpec> = {
  list_sales_orders: 'all',
  get_sales_order: 'all',
  list_work_orders: 'all',
  get_work_order: 'all',
  get_material_shortages: ['admin', 'store', 'production', 'sales', 'accountant'],
  list_inventory_balances: 'all',
  get_item: 'all',
  list_items: 'all',
  get_statement_of_account: ['admin', 'accountant'],
  get_payment_reminders: ['admin', 'accountant'],
  list_purchase_orders: 'all',
  get_purchase_order: 'all',
  list_customers: 'all',
  list_suppliers: 'all',
  get_dashboard_summary: 'all',
  get_production_pipeline: 'all',
  get_cash_position: ['admin', 'accountant', 'sales'],
  get_inventory_health: ['admin', 'store', 'production', 'accountant'],
}

/** Granular permission keys required to invoke each tool (any one match). */
export const TOOL_PERMISSION_MATRIX: Record<ToolName, string[]> = {
  list_sales_orders: ['sales.orders.fetch'],
  get_sales_order: ['sales.orders.fetch'],
  list_work_orders: ['manufacturing.work_orders.fetch'],
  get_work_order: ['manufacturing.work_orders.fetch'],
  get_material_shortages: ['inventory.shortages.fetch'],
  list_inventory_balances: ['inventory.balances.fetch'],
  get_item: ['inventory.items.fetch'],
  list_items: ['inventory.items.fetch'],
  get_statement_of_account: ['accounts.statement_of_account.fetch'],
  get_payment_reminders: ['accounts.payment_reminders.fetch'],
  list_purchase_orders: ['purchase.orders.fetch'],
  get_purchase_order: ['purchase.orders.fetch'],
  list_customers: ['sales.customers.fetch'],
  list_suppliers: ['purchase.suppliers.fetch'],
  get_dashboard_summary: ['home.dashboard.fetch'],
  get_production_pipeline: ['manufacturing.analytics.fetch'],
  get_cash_position: ['sales.analytics.fetch'],
  get_inventory_health: ['manufacturing.analytics.fetch', 'inventory.shortages.fetch'],
}

export function isKnownToolName(name: string): name is ToolName {
  return (TOOL_NAMES as readonly string[]).includes(name)
}

export function toolRequiredPermissions(name: ToolName): string[] {
  return TOOL_PERMISSION_MATRIX[name]
}
