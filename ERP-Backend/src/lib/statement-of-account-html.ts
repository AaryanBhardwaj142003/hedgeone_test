import { escapeHtml } from './escape-html.js'

export type StatementOfAccountLine = {
  objectType: string
  number: string
  date: string
  status: string | null
  amount: number
  signedAmount: number
  runningBalance: number
}

function fmtAmount(value: number): string {
  return value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function fmtSignedAmount(value: number): string {
  if (value > 0) return `+₹ ${fmtAmount(value)}`
  if (value < 0) return `−₹ ${fmtAmount(Math.abs(value))}`
  return `₹ ${fmtAmount(0)}`
}

function formatPeriod(from: string | null, to: string | null): string {
  if (from && to) return `${from} to ${to}`
  if (from) return `From ${from}`
  if (to) return `Up to ${to}`
  return 'All dates'
}

export function buildStatementOfAccountHtml(input: {
  entityType: 'supplier' | 'customer'
  entityName: string
  entityCode: string | null
  from: string | null
  to: string | null
  balance: number
  lines: StatementOfAccountLine[]
}): string {
  const entityLabel = input.entityType === 'supplier' ? 'Supplier' : 'Customer'
  const entityHeading = input.entityCode ? `${input.entityName} (${input.entityCode})` : input.entityName
  const rows = input.lines
    .map(
      (line) => `
        <tr>
          <td>${escapeHtml(line.date || '—')}</td>
          <td>${escapeHtml(line.objectType)}</td>
          <td>${escapeHtml(line.number)}</td>
          <td>${escapeHtml(line.status ?? '—')}</td>
          <td class="num">₹ ${fmtAmount(line.amount)}</td>
          <td class="num">${escapeHtml(fmtSignedAmount(line.signedAmount))}</td>
          <td class="num">${escapeHtml(fmtSignedAmount(line.runningBalance))}</td>
        </tr>
      `,
    )
    .join('')

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Statement of Account - ${escapeHtml(entityHeading)}</title>
  <style>
  body { font-family: Arial, sans-serif; color: #111827; margin: 24px; font-size: 12px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .meta { color: #4b5563; margin-bottom: 20px; }
  .summary { margin: 16px 0 24px; padding: 12px 16px; border: 1px solid #d1d5db; background: #f9fafb; }
  .summary strong { font-size: 18px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border: 1px solid #d1d5db; padding: 8px; text-align: left; vertical-align: top; }
  th { background: #f3f4f6; font-weight: 600; }
  td.num, th.num { text-align: right; white-space: nowrap; }
  </style>
</head>
<body>
  <h1>Statement of Account</h1>
  <div class="meta">
    <div>${escapeHtml(entityLabel)}: ${escapeHtml(entityHeading)}</div>
    <div>Period: ${escapeHtml(formatPeriod(input.from, input.to))}</div>
    <div>Generated: ${escapeHtml(new Date().toLocaleString('en-IN'))}</div>
  </div>
  <div class="summary">
    <div>Net balance</div>
    <strong>${escapeHtml(fmtSignedAmount(input.balance))}</strong>
  </div>
  <table>
    <thead>
      <tr>
        <th>Date</th>
        <th>Type</th>
        <th>Number</th>
        <th>Status</th>
        <th class="num">Amount</th>
        <th class="num">Effect</th>
        <th class="num">Running balance</th>
      </tr>
    </thead>
    <tbody>
      ${
        rows ||
        `<tr><td colspan="7" style="text-align:center;color:#6b7280;">No transactions found for this entity.</td></tr>`
      }
    </tbody>
  </table>
</body>
</html>`
}
