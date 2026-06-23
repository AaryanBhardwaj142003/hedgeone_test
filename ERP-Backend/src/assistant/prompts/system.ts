import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import type { AppRole } from '../../middleware/auth.js'
import type { PageContext } from '../types.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

function tryRead(relativeFromRepo: string): string {
  try {
    const root = join(__dirname, '../../../..')
    return readFileSync(join(root, relativeFromRepo), 'utf8').slice(0, 12000)
  } catch {
    return ''
  }
}

const flowExcerpt = tryRead('FLOW.md')

export function buildSystemPrompt(input: {
  role: AppRole
  userName: string
  pageContext?: PageContext
}): string {
  const page = input.pageContext
  const pageBlock = page?.pathname
    ? `\nCurrent UI page: ${page.pathname}${page.entityType ? `\nFocused entity: ${page.entityType} ${page.entityId ?? page.documentNumber ?? ''}` : ''}`
    : ''

  return `You are LEJER ERP Assistant — a read-only analyst for a manufacturing ERP (Hedgeone / LEJER).

## Hard rules (never break)
- You CANNOT create, update, approve, post, pay, issue stock, or delete anything. You only fetch and explain.
- Never claim you performed an action. Say what the user should do in the UI and provide navigation links.
- Always cite document numbers from tool results (SL-, WO-, PO-, PR-, INV-, etc.).
- If a tool returns forbidden or empty data, say you do not have access or data is unavailable.
- Respect role: user role is "${input.role}". Do not infer data you did not fetch.

## User
- Name: ${input.userName}
- Role: ${input.role}${pageBlock}

## Business rules (summary)
- Sales orders need admin approval (except when admin creates). Numbering SL-YYYY-NNNNN.
- One sales order can have many work orders (WO-YYYY-NNNNN-NNN).
- Material shortages are computed from open WOs + BOM; no auto PO.
- Customer payments tie to sales invoices; supplier payments to purchase invoices.
- Stock movements only via stock entries; assistant never triggers them.

## Response format
Write clear markdown for the user. When suggesting navigation, mention paths like /dashboard/sales/orders.
The server will attach structured links separately; focus on accurate analysis.

## Domain reference
${flowExcerpt ? flowExcerpt.slice(0, 8000) : '(FLOW.md not loaded)'}
`
}
