import { Router } from 'express'
import { z } from 'zod'
import { runAssistantChat, runAssistantChatStream } from '../assistant/agent-manager.js'
import { LlmRateLimitError } from '../assistant/llm-provider.js'
import { checkRateLimit } from '../assistant/rate-limit.js'
import { requirePermission } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'

function assistantErrorStatus(e: unknown): number {
  if (e instanceof LlmRateLimitError) return 429
  const msg = e instanceof Error ? e.message : ''
  if (msg.includes('LLM_API_KEY')) return 503
  return 500
}

export const assistantRouter = Router()

const chatSchema = z.object({
  message: z.string().min(1).max(8000),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().max(16000),
      }),
    )
    .max(40)
    .optional(),
  pageContext: z
    .object({
      pathname: z.string().max(500).optional(),
      entityType: z.string().max(64).optional(),
      entityId: z.string().uuid().optional(),
      documentNumber: z.string().max(64).optional(),
    })
    .optional(),
})

assistantRouter.post('/chat', requirePermission('assistant.chat'), async (req: OrgAuthedRequest, res) => {
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const parsed = chatSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const limit = checkRateLimit(req.appUser.id)
  if (!limit.ok) {
    res.status(429).json({
      error: 'Assistant rate limit exceeded',
      retryAfterSec: limit.retryAfterSec,
    })
    return
  }

  try {
    const data = await runAssistantChat(req, parsed.data)
    res.json({ data })
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Assistant failed'
    const status = assistantErrorStatus(e)
    const payload: Record<string, unknown> = { error: msg }
    if (e instanceof LlmRateLimitError && e.retryAfterSec) {
      payload.retryAfterSec = e.retryAfterSec
    }
    res.status(status).json(payload)
  }
})

assistantRouter.post('/chat/stream', requirePermission('assistant.chat'), async (req: OrgAuthedRequest, res) => {
  if (!req.appUser) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const parsed = chatSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  const limit = checkRateLimit(req.appUser.id)
  if (!limit.ok) {
    res.status(429).json({
      error: 'Assistant rate limit exceeded',
      retryAfterSec: limit.retryAfterSec,
    })
    return
  }

  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders?.()

  const send = (event: Record<string, unknown>) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`)
  }

  try {
    await runAssistantChatStream(req, parsed.data, send)
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Assistant failed'
    send({ type: 'error', error: msg })
  } finally {
    res.end()
  }
})
