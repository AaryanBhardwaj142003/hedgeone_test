import { Router } from 'express'
import { z } from 'zod'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId } from '../lib/org-scope.js'
import {
  dismissOnboardingChecklist,
  getOnboardingState,
  markChecklistIntroSeen,
  ONBOARDING_TASK_KEYS,
  skipOnboardingTask,
  type OnboardingTaskKey,
} from '../services/onboarding.js'

export const onboardingRouter = Router()

onboardingRouter.get('/', async (req: OrgAuthedRequest, res) => {
  try {
    const orgId = requireOrgId(req)
    const state = await getOnboardingState(orgId)
    res.json(state)
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to load onboarding'
    res.status(500).json({ error: message })
  }
})

onboardingRouter.post('/sync', async (req: OrgAuthedRequest, res) => {
  try {
    const orgId = requireOrgId(req)
    const state = await getOnboardingState(orgId)
    res.json(state)
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to sync onboarding'
    res.status(500).json({ error: message })
  }
})

const taskKeySchema = z.enum(ONBOARDING_TASK_KEYS)

onboardingRouter.patch('/tasks/:taskKey', async (req: OrgAuthedRequest, res) => {
  const parsed = taskKeySchema.safeParse(req.params.taskKey)
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid task key' })
    return
  }

  try {
    const orgId = requireOrgId(req)
    const state = await skipOnboardingTask(orgId, parsed.data as OnboardingTaskKey)
    res.json(state)
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to update task'
    res.status(500).json({ error: message })
  }
})

onboardingRouter.patch('/progress', async (req: OrgAuthedRequest, res) => {
  const body = z
    .object({
      checklistDismissed: z.boolean().optional(),
      checklistIntroSeen: z.boolean().optional(),
    })
    .safeParse(req.body)

  if (!body.success) {
    res.status(400).json({ error: body.error.flatten() })
    return
  }

  try {
    const orgId = requireOrgId(req)
    if (body.data.checklistIntroSeen) {
      const state = await markChecklistIntroSeen(orgId)
      res.json(state)
      return
    }
    if (body.data.checklistDismissed) {
      const state = await dismissOnboardingChecklist(orgId)
      res.json(state)
      return
    }
    const state = await getOnboardingState(orgId)
    res.json(state)
  } catch (e) {
    const message = e instanceof Error ? e.message : 'Failed to update progress'
    res.status(500).json({ error: message })
  }
})
