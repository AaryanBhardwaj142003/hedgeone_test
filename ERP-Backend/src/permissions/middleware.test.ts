import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { isPermissionBypass, requirePermission } from '../middleware/organization.js'

function mockReq(partial: Partial<OrgAuthedRequest>): OrgAuthedRequest {
  return {
    appUser: {
      id: 'u1',
      authId: 'a1',
      email: 'a@b.com',
      role: 'sales',
      firstName: null,
      lastName: null,
    },
    ...partial,
  } as OrgAuthedRequest
}

describe('permission middleware', () => {
  it('isPermissionBypass for owner membership', () => {
    const req = mockReq({
      organization: { id: 'o1', name: 'O', slug: 'o', membershipRole: 'owner' },
      organizationRoles: [],
      userPermissions: [],
    })
    assert.equal(isPermissionBypass(req), true)
  })

  it('requirePermission allows when key is granted', () => {
    const req = mockReq({
      organization: { id: 'o1', name: 'O', slug: 'o', membershipRole: 'member' },
      organizationRoles: ['sales'],
      userPermissions: ['sales.customers.create'],
    })
    let called = false
    const next = () => {
      called = true
    }
    const res = {
      status: () => res,
      json: () => res,
    } as unknown as import('express').Response
    requirePermission('sales.customers.create')(req, res, next)
    assert.equal(called, true)
  })

  it('requirePermission denies member without key', () => {
    const req = mockReq({
      organization: { id: 'o1', name: 'O', slug: 'o', membershipRole: 'member' },
      organizationRoles: ['sales'],
      userPermissions: ['sales.customers.fetch'],
    })
    let called = false
    let statusCode = 0
    const next = () => {
      called = true
    }
    const res = {
      status: (code: number) => {
        statusCode = code
        return res
      },
      json: () => res,
    } as unknown as import('express').Response
    requirePermission('sales.customers.create')(req, res, next)
    assert.equal(called, false)
    assert.equal(statusCode, 403)
  })
})
