import { Router } from 'express'
import { z } from 'zod'
import {
  acceptEmployeeInvitation,
  getInvitationByToken,
} from '../services/employee-invitation.js'

export const invitationsPublicRouter = Router()

invitationsPublicRouter.get('/:token', async (req, res) => {
  try {
    const preview = await getInvitationByToken(req.params.token)
    if (!preview) {
      res.status(404).json({ error: 'Invitation not found' })
      return
    }
    res.json({ invitation: preview })
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to load invitation'
    res.status(500).json({ error: message })
  }
})

const acceptSchema = z.object({
  password: z.string().min(8).max(128),
  confirmPassword: z.string().min(8).max(128),
})

invitationsPublicRouter.post('/:token/accept', async (req, res) => {
  const parsed = acceptSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  if (parsed.data.password !== parsed.data.confirmPassword) {
    res.status(400).json({ error: 'Passwords do not match' })
    return
  }

  try {
    const result = await acceptEmployeeInvitation(req.params.token, parsed.data.password)
    res.json(result)
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to accept invitation'
    const status =
      message.includes('expired') ||
      message.includes('already') ||
      message.includes('not found')
        ? 400
        : 500
    res.status(status).json({ error: message })
  }
})
