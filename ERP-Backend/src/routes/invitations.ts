import { Router } from 'express'
import type { OrgAuthedRequest } from '../middleware/organization.js'

export const invitationsRouter = Router()

/** Accept org invitation by token (handler implemented in organizations flow). */
invitationsRouter.post('/:token/accept', async (_req: OrgAuthedRequest, res) => {
  res.status(501).json({ error: 'Invitation accept not implemented on this route' })
})
