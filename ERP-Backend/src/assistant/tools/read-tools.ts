import { getSupabaseAdmin } from '../../lib/supabase.js'
import { computeMaterialShortages } from '../../services/shortage.js'
import { buildStatementOfAccount } from '../../services/statementOfAccount.js'
import { buildPaymentReminders } from '../../services/paymentReminders.js'
import { getDashboardSummary } from '../../services/analytics/dashboard-summary.js'
import { getProductionPipeline } from '../../services/analytics/production-pipeline.js'
import { getCashPosition } from '../../services/analytics/cash-position.js'
import { getInventoryHealth } from '../../services/analytics/inventory-health.js'
import type { RegisteredTool, ToolContext } from '../types.js'
import { TOOL_ROLE_MATRIX } from '../catalog.js'
import type { AppRole } from '../../middleware/auth.js'

function rolesFor(name: keyof typeof TOOL_ROLE_MATRIX): AppRole[] | 'all' {
  return TOOL_ROLE_MATRIX[name]
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function num(v: unknown, fallback: number): number {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.min(n, 100) : fallback
}

export const readTools: RegisteredTool[] = [
  {
    name: 'list_sales_orders',
    description: 'List sales orders. Optional status filter (e.g. pending_approval, approved).',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Filter by status' },
        limit: { type: 'number', description: 'Max rows (default 25)' },
      },
    },
    roles: rolesFor('list_sales_orders'),
    async execute(args, ctx) {
      const supabase = getSupabaseAdmin()
      const limit = num(args.limit, 25)
      let q = supabase
        .from('sales_orders')
        .select('id, so_number, status, order_date, customer_id, customers(name, code)').eq('organization_id', ctx.organizationId)
        .order('created_at', { ascending: false })
        .limit(limit)
      const status = str(args.status)
      if (status) q = q.eq('status', status)
      const { data, error } = await q
      if (error) throw new Error(error.message)
      return { orders: data ?? [] }
    },
  },
  {
    name: 'get_sales_order',
    description: 'Get one sales order by UUID id or document number (so_number like SL-2026-00001).',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        so_number: { type: 'string' },
      },
    },
    roles: rolesFor('get_sales_order'),
    async execute(args, ctx) {
      const supabase = getSupabaseAdmin()
      const id = str(args.id)
      const soNumber = str(args.so_number)
      let q = supabase
        .from('sales_orders')
        .select('*, customers(*), sales_order_lines(*, items(sku, name))').eq('organization_id', ctx.organizationId)
      if (id) q = q.eq('id', id)
      else if (soNumber) q = q.eq('so_number', soNumber)
      else throw new Error('Provide id or so_number')
      const { data, error } = await q.maybeSingle()
      if (error) throw new Error(error.message)
      if (!data) throw new Error('Sales order not found')
      return { order: data }
    },
  },
  {
    name: 'list_work_orders',
    description: 'List work orders. Optional sales_order_id filter.',
    parameters: {
      type: 'object',
      properties: {
        sales_order_id: { type: 'string' },
        status: { type: 'string' },
        limit: { type: 'number' },
      },
    },
    roles: rolesFor('list_work_orders'),
    async execute(args, ctx) {
      const supabase = getSupabaseAdmin()
      const limit = num(args.limit, 25)
      let q = supabase
        .from('work_orders')
        .select(
          'id, wo_number, status, sales_order_id, sales_orders(so_number), work_order_lines(qty_ordered, qty_produced, items(sku, name))',
        ).eq('organization_id', ctx.organizationId)
        .order('created_at', { ascending: false })
        .limit(limit)
      const soId = str(args.sales_order_id)
      const status = str(args.status)
      if (soId) q = q.eq('sales_order_id', soId)
      if (status) q = q.eq('status', status)
      const { data, error } = await q
      if (error) throw new Error(error.message)
      return { work_orders: data ?? [] }
    },
  },
  {
    name: 'get_work_order',
    description: 'Get work order by UUID or wo_number.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        wo_number: { type: 'string' },
      },
    },
    roles: rolesFor('get_work_order'),
    async execute(args, ctx) {
      const supabase = getSupabaseAdmin()
      const id = str(args.id)
      const woNumber = str(args.wo_number)
      let q = supabase
        .from('work_orders')
        .select(
          '*, sales_orders(so_number, status), work_order_lines(*, items(sku, name))',
        ).eq('organization_id', ctx.organizationId)
      if (id) q = q.eq('id', id)
      else if (woNumber) q = q.eq('wo_number', woNumber)
      else throw new Error('Provide id or wo_number')
      const { data, error } = await q.maybeSingle()
      if (error) throw new Error(error.message)
      if (!data) throw new Error('Work order not found')
      return { work_order: data }
    },
  },
  {
    name: 'get_material_shortages',
    description: 'Computed RM shortages for open work orders (on-hand vs required).',
    parameters: { type: 'object', properties: {} },
    roles: rolesFor('get_material_shortages'),
    async execute(_args, ctx) {
      const supabase = getSupabaseAdmin()
      const shortages = await computeMaterialShortages(supabase, ctx.organizationId)
      const top = shortages.filter((s) => s.shortage > 0).slice(0, 50)
      return { shortages: top, total_with_shortage: shortages.filter((s) => s.shortage > 0).length }
    },
  },
  {
    name: 'list_inventory_balances',
    description: 'On-hand inventory balances with item sku/name.',
    parameters: {
      type: 'object',
      properties: {
        sku_contains: { type: 'string', description: 'Filter by SKU substring' },
        limit: { type: 'number' },
      },
    },
    roles: rolesFor('list_inventory_balances'),
    async execute(args, ctx) {
      const supabase = getSupabaseAdmin()
      const { data: balances, error: bErr } = await supabase
        .from('inventory_balances')
        .select('item_id, qty_on_hand').eq('organization_id', ctx.organizationId)
      if (bErr) throw new Error(bErr.message)
      const ids = [...new Set((balances ?? []).map((r) => r.item_id as string))]
      if (ids.length === 0) return { balances: [] }
      const { data: items, error: iErr } = await supabase
        .from('items')
        .select('id, sku, name, reorder_level').eq('organization_id', ctx.organizationId)
        .in('id', ids)
      if (iErr) throw new Error(iErr.message)
      const skuFilter = str(args.sku_contains)?.toLowerCase()
      const itemMap = new Map((items ?? []).map((it) => [it.id, it]))
      let rows = (balances ?? []).map((row) => ({
        ...row,
        item: itemMap.get(row.item_id as string) ?? null,
      }))
      if (skuFilter) {
        rows = rows.filter((r) => String(r.item?.sku ?? '').toLowerCase().includes(skuFilter))
      }
      return { balances: rows.slice(0, num(args.limit, 50)) }
    },
  },
  {
    name: 'get_item',
    description: 'Get item master by id or sku.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' }, sku: { type: 'string' } },
    },
    roles: rolesFor('get_item'),
    async execute(args, ctx) {
      const supabase = getSupabaseAdmin()
      const id = str(args.id)
      const sku = str(args.sku)
      let q = supabase.from('items').select('*').eq('organization_id', ctx.organizationId)
      if (id) q = q.eq('id', id)
      else if (sku) q = q.eq('sku', sku)
      else throw new Error('Provide id or sku')
      const { data, error } = await q.maybeSingle()
      if (error) throw new Error(error.message)
      if (!data) throw new Error('Item not found')
      return { item: data }
    },
  },
  {
    name: 'list_items',
    description: 'Search items by sku or name substring.',
    parameters: {
      type: 'object',
      properties: {
        search: { type: 'string' },
        limit: { type: 'number' },
      },
    },
    roles: rolesFor('list_items'),
    async execute(args, ctx) {
      const supabase = getSupabaseAdmin()
      const search = str(args.search)
      const limit = num(args.limit, 20)
      let q = supabase.from('items').select('id, sku, name, uom').eq('organization_id', ctx.organizationId).order('sku').limit(limit)
      if (search) {
        q = q.or(`sku.ilike.%${search}%,name.ilike.%${search}%`)
      }
      const { data, error } = await q
      if (error) throw new Error(error.message)
      return { items: data ?? [] }
    },
  },
  {
    name: 'get_statement_of_account',
    description: 'Statement of account for a customer or supplier (admin/accountant only).',
    parameters: {
      type: 'object',
      properties: {
        entity_type: { type: 'string', enum: ['customer', 'supplier'] },
        entity_id: { type: 'string' },
        from: { type: 'string', description: 'YYYY-MM-DD' },
        to: { type: 'string', description: 'YYYY-MM-DD' },
      },
      required: ['entity_type', 'entity_id'],
    },
    roles: rolesFor('get_statement_of_account'),
    async execute(args, ctx) {
      const entityType = str(args.entity_type) as 'customer' | 'supplier' | undefined
      const entityId = str(args.entity_id)
      if (!entityType || !entityId) throw new Error('entity_type and entity_id required')
      const data = await buildStatementOfAccount(ctx.organizationId, {
        entityType,
        entityId,
        from: str(args.from) ?? null,
        to: str(args.to) ?? null,
      })
      return { statement: data }
    },
  },
  {
    name: 'get_payment_reminders',
    description: 'Overdue purchase invoices (payables) and sales invoices (receivables).',
    parameters: { type: 'object', properties: {} },
    roles: rolesFor('get_payment_reminders'),
    async execute(_args, ctx) {
      const data = await buildPaymentReminders(ctx.organizationId)
      return data
    },
  },
  {
    name: 'list_purchase_orders',
    description: 'List purchase orders with optional status filter.',
    parameters: {
      type: 'object',
      properties: { status: { type: 'string' }, limit: { type: 'number' } },
    },
    roles: rolesFor('list_purchase_orders'),
    async execute(args, ctx) {
      const supabase = getSupabaseAdmin()
      let q = supabase
        .from('purchase_orders')
        .select('id, po_number, status, order_date, suppliers(name, code)').eq('organization_id', ctx.organizationId)
        .order('created_at', { ascending: false })
        .limit(num(args.limit, 25))
      const status = str(args.status)
      if (status) q = q.eq('status', status)
      const { data, error } = await q
      if (error) throw new Error(error.message)
      return { purchase_orders: data ?? [] }
    },
  },
  {
    name: 'get_purchase_order',
    description: 'Get purchase order by id or po_number.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string' }, po_number: { type: 'string' } },
    },
    roles: rolesFor('get_purchase_order'),
    async execute(args, ctx) {
      const supabase = getSupabaseAdmin()
      const id = str(args.id)
      const poNumber = str(args.po_number)
      let q = supabase
        .from('purchase_orders')
        .select('*, suppliers(*), purchase_order_lines(*, items(sku, name))').eq('organization_id', ctx.organizationId)
      if (id) q = q.eq('id', id)
      else if (poNumber) q = q.eq('po_number', poNumber)
      else throw new Error('Provide id or po_number')
      const { data, error } = await q.maybeSingle()
      if (error) throw new Error(error.message)
      if (!data) throw new Error('Purchase order not found')
      return { purchase_order: data }
    },
  },
  {
    name: 'list_customers',
    description: 'List customers; optional name/code search.',
    parameters: {
      type: 'object',
      properties: { search: { type: 'string' }, limit: { type: 'number' } },
    },
    roles: rolesFor('list_customers'),
    async execute(args, ctx) {
      const supabase = getSupabaseAdmin()
      const search = str(args.search)
      let q = supabase.from('customers').select('id, code, name').eq('organization_id', ctx.organizationId).order('name').limit(num(args.limit, 30))
      if (search) q = q.or(`name.ilike.%${search}%,code.ilike.%${search}%`)
      const { data, error } = await q
      if (error) throw new Error(error.message)
      return { customers: data ?? [] }
    },
  },
  {
    name: 'list_suppliers',
    description: 'List suppliers; optional name/code search.',
    parameters: {
      type: 'object',
      properties: { search: { type: 'string' }, limit: { type: 'number' } },
    },
    roles: rolesFor('list_suppliers'),
    async execute(args, ctx) {
      const supabase = getSupabaseAdmin()
      const search = str(args.search)
      let q = supabase.from('suppliers').select('id, code, name').eq('organization_id', ctx.organizationId).order('name').limit(num(args.limit, 30))
      if (search) q = q.or(`name.ilike.%${search}%,code.ilike.%${search}%`)
      const { data, error } = await q
      if (error) throw new Error(error.message)
      return { suppliers: data ?? [] }
    },
  },
  {
    name: 'get_dashboard_summary',
    description: 'High-level counts: pending SO approvals, open WOs, overdue invoices.',
    parameters: { type: 'object', properties: {} },
    roles: rolesFor('get_dashboard_summary'),
    async execute(_args, ctx: ToolContext) {
      return getDashboardSummary(ctx.role, ctx.organizationId)
    },
  },
  {
    name: 'get_production_pipeline',
    description: 'Sales order → work order pipeline snapshot.',
    parameters: { type: 'object', properties: {} },
    roles: rolesFor('get_production_pipeline'),
    async execute(_args, ctx) {
      return getProductionPipeline(ctx.organizationId)
    },
  },
  {
    name: 'get_cash_position',
    description: 'AR/AP totals and overdue buckets.',
    parameters: { type: 'object', properties: {} },
    roles: rolesFor('get_cash_position'),
    async execute(_args, ctx) {
      return getCashPosition(ctx.organizationId)
    },
  },
  {
    name: 'get_inventory_health',
    description: 'Items below reorder, top shortages summary.',
    parameters: { type: 'object', properties: {} },
    roles: rolesFor('get_inventory_health'),
    async execute(_args, ctx) {
      return getInventoryHealth(ctx.organizationId)
    },
  },
]

export function getToolByName(name: string): RegisteredTool | undefined {
  return readTools.find((t) => t.name === name)
}
