import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getDefaultPermissions } from './defaults.js'
import { ALL_PERMISSION_KEYS } from './catalog.js'

describe('getDefaultPermissions', () => {
  it('sales role includes sales order create but not approve', () => {
    const perms = getDefaultPermissions('sales')
    assert.ok(perms.includes('sales.orders.create'))
    assert.ok(perms.includes('sales.orders.fetch'))
    assert.ok(!perms.includes('sales.orders.approve'))
  })

  it('accountant role includes finance create but not sales invoice approve', () => {
    const perms = getDefaultPermissions('accountant')
    assert.ok(perms.includes('accounts.sales_invoices.create'))
    assert.ok(!perms.includes('accounts.sales_invoices.approve'))
  })

  it('store role includes stock entry create', () => {
    const perms = getDefaultPermissions('store')
    assert.ok(perms.includes('inventory.stock_entries.create'))
  })

  it('erp_admin member defaults exclude platform admin', () => {
    const perms = getDefaultPermissions('erp_admin', ALL_PERMISSION_KEYS)
    assert.ok(perms.length > 50)
    assert.ok(!perms.includes('platform.admin.fetch'))
    assert.ok(!perms.includes('organization.invite.create'))
  })
})
