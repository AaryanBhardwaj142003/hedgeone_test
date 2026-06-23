import { escapeHtml } from './escape-html.js'
import type { ProformaCompanyBlock } from './default-invoice-profiles.js'
import { inrRupeesToWords } from './inr-words.js'

const GST_RATE = 0.18
const GST_PCT = '18.0%'

export type ProformaLineIn = {
  sku: string
  name: string
  hsn: string | null
  uom: string | null
  quantity: number
  unit_price: number | null
  line_total: number | null
}

function formatPiDate(d: Date): string {
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

function fmtInr(n: number, minFrac = 2): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: minFrac, maximumFractionDigits: 2 })
}

/**
 * Self-contained HTML with inline CSS only — Chromium prints this 1:1 (no Tailwind / theme).
 */
export function buildProformaInvoiceHtml(input: {
  salesOrderNumber: string
  documentDate: Date
  validUntil: Date
  customerName: string
  billingAddress: string | null
  gstNumber: string | null
  phone: string | null
  lines: ProformaLineIn[]
  company: ProformaCompanyBlock
}): string {
  const company = input.company
  const lines = input.lines

  const subtotal = lines.reduce((s, l) => s + (Number(l.line_total) || 0), 0)
  const igstTotal = Math.round(subtotal * GST_RATE * 100) / 100
  const grandTotal = Math.round((subtotal + igstTotal) * 100) / 100
  const roundedTotal = Math.round(grandTotal)

  const hsnBreakup = new Map<string, number>()
  for (const l of lines) {
    const key = l.hsn?.trim() || '—'
    hsnBreakup.set(key, (hsnBreakup.get(key) ?? 0) + (Number(l.line_total) || 0))
  }

  const totalQty = lines.reduce((s, l) => s + Number(l.quantity || 0), 0)
  const uoms = new Set(lines.map((l) => (l.uom?.trim() ? l.uom.trim() : 'Pcs.')))
  const uniqueUom = uoms.size === 1 ? [...uoms][0] : null

  const lineRows = lines
    .map((line) => {
      const sku = escapeHtml(line.sku)
      const name = escapeHtml(line.name)
      const hsn = escapeHtml(line.hsn?.trim() ? line.hsn.trim() : '—')
      const qty = Number(line.quantity).toLocaleString('en-IN', { maximumFractionDigits: 2 })
      const uom = escapeHtml(line.uom ?? 'Pcs.')
      const up = Number(line.unit_price ?? 0).toFixed(2)
      const lt = fmtInr(Number(line.line_total ?? 0))
      return `<tr>
  <td style="border:1px solid #000;padding:2px 4px;font-family:ui-monospace,monospace;font-size:9px;vertical-align:top;">${sku}</td>
  <td style="border:1px solid #000;padding:2px 4px;font-size:9px;vertical-align:top;">${name}</td>
  <td style="border:1px solid #000;padding:2px 4px;font-family:ui-monospace,monospace;font-size:9px;text-align:center;vertical-align:top;">${hsn}</td>
  <td style="border:1px solid #000;padding:2px 4px;font-size:9px;text-align:center;vertical-align:top;">${GST_PCT}</td>
  <td style="border:1px solid #000;padding:2px 4px;font-size:9px;text-align:right;font-variant-numeric:tabular-nums;vertical-align:top;">${qty}</td>
  <td style="border:1px solid #000;padding:2px 4px;font-size:9px;text-transform:capitalize;vertical-align:top;">${uom}</td>
  <td style="border:1px solid #000;padding:2px 4px;font-size:9px;text-align:right;font-variant-numeric:tabular-nums;vertical-align:top;">&#8377;${up}</td>
  <td style="border:1px solid #000;padding:2px 4px;font-size:9px;text-align:right;font-variant-numeric:tabular-nums;font-weight:500;vertical-align:top;">&#8377;${lt}</td>
</tr>`
    })
    .join('\n')

  const gstRows = [...hsnBreakup.entries()]
    .map(([hsn, taxable]) => {
      const ig = Math.round(taxable * GST_RATE * 100) / 100
      const h = escapeHtml(hsn)
      return `<tr>
  <td style="border:1px solid #ccc;padding:2px 4px;font-family:ui-monospace,monospace;font-size:9px;">${h}</td>
  <td style="border:1px solid #ccc;padding:2px 4px;font-size:9px;text-align:right;">&#8377; ${fmtInr(taxable)} (${GST_PCT})</td>
  <td style="border:1px solid #ccc;padding:2px 4px;font-size:9px;text-align:right;">&#8377; ${fmtInr(ig)}</td>
</tr>`
    })
    .join('\n')

  const addrHtml = input.billingAddress
    ? `<p style="margin:4px 0 0 0;font-size:10px;white-space:pre-wrap;">${escapeHtml(input.billingAddress)}</p>`
    : ''

  const gstLine = input.gstNumber ? `<p style="margin:2px 0;font-size:10px;">GSTIN: ${escapeHtml(input.gstNumber)}</p>` : ''
  const phoneLine = input.phone ? `<p style="margin:2px 0;font-size:10px;">Mobile No.: ${escapeHtml(input.phone)}</p>` : ''

  const addrLines = company.addressLines.map((l) => `<p style="margin:2px 0;font-size:10px;">${escapeHtml(l)}</p>`).join('')
  const bankLines = company.bankLines.map((l) => `<p style="margin:2px 0;">${escapeHtml(l)}</p>`).join('')

  const uomNote =
    uniqueUom == null && lines.length > 0
      ? ` <span style="color:#4b5563;font-size:10px;">(units vary per line)</span>`
      : ''

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Proforma ${escapeHtml(input.salesOrderNumber)}</title>
</head>
<body style="margin:0;padding:12px;background:#fff;color:#000;font-family:Arial,Helvetica,sans-serif;font-size:11px;line-height:1.35;-webkit-print-color-adjust:exact;print-color-adjust:exact;">
<div style="max-width:210mm;margin:0 auto;box-sizing:border-box;padding:12px 12px 40px;">
  <div style="text-align:center;border-bottom:1px solid #000;padding-bottom:8px;margin-bottom:12px;">
    <h1 style="margin:0;font-size:14px;font-weight:bold;letter-spacing:0.05em;">PROFORMA INVOICE</h1>
    <p style="margin:8px 0 0;font-size:13px;font-weight:bold;">${escapeHtml(company.legalName)}</p>
    ${addrLines}
    <p style="margin:4px 0 0;font-size:10px;">${escapeHtml(company.panCinLine)}</p>
    <p style="margin:2px 0;font-size:10px;">${escapeHtml(company.telEmailLine)}</p>
  </div>

  <table style="width:100%;border-collapse:collapse;border:1px solid #000;margin-bottom:12px;table-layout:fixed;">
    <tr>
      <td style="vertical-align:top;padding:8px;border-right:1px solid #000;width:50%;">
        <p style="margin:0 0 4px;font-size:10px;font-weight:600;">Party Details:</p>
        <p style="margin:0;font-weight:500;">${escapeHtml(input.customerName)}</p>
        ${addrHtml}
        <div style="margin-top:4px;">${gstLine}${phoneLine}</div>
      </td>
      <td style="vertical-align:top;padding:8px;width:50%;font-size:10px;">
        <p style="margin:0 0 6px;"><span style="font-weight:600;">Quo No.: </span><span style="font-family:ui-monospace,monospace;">${escapeHtml(input.salesOrderNumber)}</span></p>
        <p style="margin:0 0 6px;"><span style="font-weight:600;">Date: </span>${escapeHtml(formatPiDate(input.documentDate))}</p>
        <p style="margin:0;"><span style="font-weight:600;">Valid Till: </span>${escapeHtml(formatPiDate(input.validUntil))}</p>
      </td>
    </tr>
  </table>

  <table style="width:100%;border-collapse:collapse;border:1px solid #000;margin-bottom:8px;font-size:9px;">
    <thead>
      <tr style="background:#f3f4f6;">
        <th style="border:1px solid #000;padding:4px 2px;text-align:left;font-weight:600;">Item Code</th>
        <th style="border:1px solid #000;padding:4px 2px;text-align:left;font-weight:600;">Item Name</th>
        <th style="border:1px solid #000;padding:4px 2px;font-weight:600;">HSN Code</th>
        <th style="border:1px solid #000;padding:4px 2px;font-weight:600;">GST Rate</th>
        <th style="border:1px solid #000;padding:4px 2px;text-align:right;font-weight:600;">Qty</th>
        <th style="border:1px solid #000;padding:4px 2px;text-align:left;font-weight:600;">Unit</th>
        <th style="border:1px solid #000;padding:4px 2px;text-align:right;font-weight:600;">Price</th>
        <th style="border:1px solid #000;padding:4px 2px;text-align:right;font-weight:600;">Amount (&#8377;)</th>
      </tr>
    </thead>
    <tbody>${lineRows}</tbody>
  </table>

  <p style="font-size:10px;margin:0 0 8px;">
    <span style="font-weight:600;">Total Quantity: </span>
    ${totalQty.toLocaleString('en-IN', { maximumFractionDigits: 2 })}${uniqueUom != null ? ` ${escapeHtml(uniqueUom)}` : ''}${uomNote}
  </p>

  <div style="font-size:10px;margin-bottom:12px;">
    <div style="display:flex;justify-content:space-between;margin:4px 0;"><span>Total:</span><span style="font-variant-numeric:tabular-nums;font-weight:500;">&#8377; ${fmtInr(subtotal)}</span></div>
    <div style="display:flex;justify-content:space-between;margin:4px 0;"><span>IGST @ ${GST_PCT}:</span><span style="font-variant-numeric:tabular-nums;">&#8377; ${fmtInr(igstTotal)}</span></div>
    <div style="display:flex;justify-content:space-between;margin:4px 0;padding-top:4px;border-top:1px solid #000;font-weight:600;"><span>Grand Total:</span><span style="font-variant-numeric:tabular-nums;">&#8377; ${fmtInr(grandTotal)}</span></div>
  </div>

  <div style="border:1px solid #000;margin-bottom:12px;max-width:50%;box-sizing:border-box;">
    <p style="margin:0;padding:4px 4px;font-size:10px;font-weight:600;border-bottom:1px solid #000;background:#fff;">GST Breakup:</p>
    <table style="width:100%;border-collapse:collapse;font-size:9px;">
      <thead>
        <tr style="background:#f9fafb;">
          <th style="border:1px solid #ccc;padding:4px;text-align:left;">HSN/SAC</th>
          <th style="border:1px solid #ccc;padding:4px;text-align:right;">Taxable Amount</th>
          <th style="border:1px solid #ccc;padding:4px;text-align:right;">IGST</th>
        </tr>
      </thead>
      <tbody>${gstRows}</tbody>
    </table>
  </div>

  <div style="font-size:10px;margin-bottom:12px;">
    <div style="display:flex;justify-content:space-between;"><span>Rounded Total:</span><span style="font-variant-numeric:tabular-nums;font-weight:600;">&#8377; ${fmtInr(roundedTotal, 2)}</span></div>
    <p style="margin:8px 0 0;font-size:9px;line-height:1.3;">${escapeHtml(inrRupeesToWords(roundedTotal))}</p>
  </div>

  <div style="font-size:9px;border-top:1px solid #9ca3af;padding-top:8px;">
    <p style="margin:0 0 4px;font-weight:600;">Bank Details:</p>
    ${bankLines}
    <div style="padding-top:16px;text-align:right;">
      <p style="margin:0;font-weight:500;">For ${escapeHtml(company.legalName)}</p>
      <div style="height:56px;" aria-hidden="true"></div>
      <p style="margin:0;font-size:9px;">Authorized Signatory</p>
    </div>
  </div>
</div>
</body>
</html>`
}
