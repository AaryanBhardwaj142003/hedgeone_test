import { Router } from 'express'
import { requireRole } from '../middleware/auth.js'
import { requireOrgId } from '../lib/org-scope.js'
import { getDashboardSummary } from '../services/analytics/dashboard-summary.js'
import { getProductionPipeline } from '../services/analytics/production-pipeline.js'
import { getCashPosition } from '../services/analytics/cash-position.js'
import { getInventoryHealth } from '../services/analytics/inventory-health.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'

export const analyticsRouter = Router()

analyticsRouter.get('/dashboard-summary', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  try {
    const data = await getDashboardSummary(req.appUser!.role, orgId)
    res.json({ data })
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed' })
  }
})

analyticsRouter.get('/production-pipeline', async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  try {
    const data = await getProductionPipeline(orgId)
    res.json({ data })
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : 'Failed' })
  }
})

analyticsRouter.get(
  '/cash-position',
  requireRole('admin', 'accountant', 'sales'),
  async (req: OrgAuthedRequest, res) => {
    const orgId = requireOrgId(req)
    try {
      const data = await getCashPosition(orgId)
      res.json({ data })
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : 'Failed' })
    }
  },
)

analyticsRouter.get(
  '/inventory-health',
  requireRole('admin', 'store', 'production', 'accountant'),
  async (req: OrgAuthedRequest, res) => {
    const orgId = requireOrgId(req)
    try {
      const data = await getInventoryHealth(orgId)
      res.json({ data })
    } catch (e) {
      res.status(500).json({ error: e instanceof Error ? e.message : 'Failed' })
    }
  },
)
