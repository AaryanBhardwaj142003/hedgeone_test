import { Router } from 'express'
import { z } from 'zod'
import { buildStatementOfAccountHtml } from '../lib/statement-of-account-html.js'
import { htmlToPdfBuffer } from '../lib/render-proforma-pdf.js'
import { buildStatementOfAccount, STATEMENT_OBJECT_TYPE_LABELS } from '../services/statementOfAccount.js'
import { buildPaymentReminders } from '../services/paymentReminders.js'
import { requireRole } from '../middleware/auth.js'
import type { OrgAuthedRequest } from '../middleware/organization.js'
import { requireOrgId } from '../lib/org-scope.js'

export const accountsRouter = Router()

const optionalDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .optional()

const statementQuerySchema = z
  .object({
    entity_type: z.enum(['supplier', 'customer']),
    entity_id: z.string().uuid(),
    from: optionalDate,
    to: optionalDate,
  })
  .superRefine((value, ctx) => {
    if (value.from && value.to && value.from > value.to) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'From date must be on or before to date',
        path: ['from'],
      })
    }
  })

function parseStatementQuery(query: unknown) {
  return statementQuerySchema.safeParse(query)
}

accountsRouter.get('/statement-of-account', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = parseStatementQuery(req.query)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  try {
    const data = await buildStatementOfAccount(orgId, {
      entityType: parsed.data.entity_type,
      entityId: parsed.data.entity_id,
      from: parsed.data.from ?? null,
      to: parsed.data.to ?? null,
    })
    res.json({ data })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to build statement of account'
    if (message.endsWith('not found')) {
      res.status(404).json({ error: message })
      return
    }
    res.status(500).json({ error: message })
  }
})

accountsRouter.get('/statement-of-account/pdf', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  const parsed = parseStatementQuery(req.query)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.flatten() })
    return
  }

  try {
    const data = await buildStatementOfAccount(orgId, {
      entityType: parsed.data.entity_type,
      entityId: parsed.data.entity_id,
      from: parsed.data.from ?? null,
      to: parsed.data.to ?? null,
    })
    const html = buildStatementOfAccountHtml({
      entityType: data.entity.type,
      entityName: data.entity.name,
      entityCode: data.entity.code,
      from: data.period.from,
      to: data.period.to,
      balance: data.balance,
      lines: data.lines.map((line) => ({
        objectType: STATEMENT_OBJECT_TYPE_LABELS[line.object_type],
        number: line.number,
        date: line.date,
        status: line.status,
        amount: line.amount,
        signedAmount: line.signed_amount,
        runningBalance: line.running_balance,
      })),
    })
    const pdf = await htmlToPdfBuffer(html)
    const safeName = `${data.entity.name}-${data.entity.type}-statement`.replace(/[^a-zA-Z0-9._-]/g, '_')
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `inline; filename="${safeName}.pdf"`)
    res.send(pdf)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to render statement of account PDF'
    if (message.endsWith('not found')) {
      res.status(404).json({ error: message })
      return
    }
    res.status(500).json({ error: message })
  }
})

accountsRouter.get('/payment-reminders', requireRole('admin', 'accountant'), async (req: OrgAuthedRequest, res) => {
  const orgId = requireOrgId(req)
  try {
    const data = await buildPaymentReminders(orgId)
    res.json({ data })
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load payment reminders' })
  }
})
