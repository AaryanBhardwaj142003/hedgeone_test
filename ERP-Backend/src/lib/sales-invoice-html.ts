import { escapeHtml } from './escape-html.js'
import { getProformaCompanyEnvFallback } from './default-invoice-profiles.js'
import { inrRupeesToWords } from './inr-words.js'

const GST_RATE = 0.18
const HALF_GST_RATE = GST_RATE / 2

type SalesInvoiceLine = {
  sku: string
  name: string
  hsn: string | null
  uom: string | null
  quantity: number
  mrp: number | null
  unitPrice: number
  lineTotal: number
}

function fmtDate(d: Date): string {
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

function fmtAmount(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function compactCode(s: string): string {
  return s
    .replace(/jagan|im|imp|oem|rolmar|premium|local|export|minda|osram|philips/gi, '')
    .trim()
}

export function buildSalesInvoiceHtml(input: {
  invoiceNumber: string
  documentDate: Date
  customerName: string
  billingAddress: string | null
  shippingAddress: string | null
  gstNumber: string | null
  panNumber: string | null
  phone: string | null
  poNo: string | null
  poDate: string | null
  placeOfSupply: string | null
  termsText?: string | null
  companyData?: {
    name?: string | null
    address?: string | null
    gstin?: string | null
    pan?: string | null
    cin?: string | null
    tel?: string | null
    email?: string | null
  } | null
  bankData?: {
    account_name?: string | null
    bank_branch?: string | null
    account_number?: string | null
    ifsc_code?: string | null
  } | null
  lines: SalesInvoiceLine[]
}): string {
  const company = getProformaCompanyEnvFallback()
  const companyName = input.companyData?.name?.trim() || company.legalName
  const companyAddress = input.companyData?.address?.trim()
  const companyGstin = input.companyData?.gstin?.trim() || input.gstNumber || ''
  const companyPan = input.companyData?.pan?.trim()
  const companyCin = input.companyData?.cin?.trim()
  const companyTel = input.companyData?.tel?.trim()
  const companyEmail = input.companyData?.email?.trim()
  const bankLine1 = input.bankData?.bank_branch?.trim() || company.bankLines[0] || ''
  const bankLine2 = input.bankData
    ? `A/C No-${input.bankData.account_number ?? ''}, IFSC Code No - ${input.bankData.ifsc_code ?? ''}`.trim()
    : company.bankLines[1] || ''
  const termsHtml = (input.termsText?.trim() || '')
    .replace(/\n/g, '<br/>')
    .replace(/<li>/g, '<li>')
  const subtotal = input.lines.reduce((s, l) => s + l.lineTotal, 0)
  const cgst = Math.round(subtotal * HALF_GST_RATE * 100) / 100
  const sgst = Math.round(subtotal * HALF_GST_RATE * 100) / 100
  const grandTotal = Math.round((subtotal + cgst + sgst) * 100) / 100
  const roundedTotal = Math.round(grandTotal)
  const totalQty = input.lines.reduce((s, l) => s + Number(l.quantity || 0), 0)

  const hsnBreakup = new Map<string, { taxable: number; cgst: number; sgst: number }>()
  for (const l of input.lines) {
    const hsn = l.hsn?.trim() || '—'
    const current = hsnBreakup.get(hsn) ?? { taxable: 0, cgst: 0, sgst: 0 }
    current.taxable += l.lineTotal
    current.cgst += Math.round(l.lineTotal * HALF_GST_RATE * 100) / 100
    current.sgst += Math.round(l.lineTotal * HALF_GST_RATE * 100) / 100
    hsnBreakup.set(hsn, current)
  }

  const linesHtml = input.lines
    .map((line) => {
      const gstPct = '18.0%'
      return `<tr>
  <td>${escapeHtml(compactCode(line.sku || '—'))}</td>
  <td>${escapeHtml(compactCode(line.name || '—'))}</td>
  <td>${escapeHtml(line.hsn?.trim() || '—')}</td>
  <td style="text-align:center;">${gstPct}</td>
  <td style="text-align:right;">${Number(line.quantity).toLocaleString('en-IN', { maximumFractionDigits: 2 })}</td>
  <td>${escapeHtml((line.uom?.trim() || 'Pcs.').replace(/^pcs$/i, 'Pcs.'))}</td>
  <td style="text-align:right;">&#8377; ${fmtAmount(Number(line.mrp ?? line.unitPrice))}</td>
  <td style="text-align:right;">&#8377; ${fmtAmount(line.unitPrice)}</td>
  <td style="text-align:right;">&#8377; ${fmtAmount(line.lineTotal)}</td>
</tr>`
    })
    .join('\n')

  const gstRows = [...hsnBreakup.entries()]
    .map(
      ([hsn, v]) => `<tr>
  <td>${escapeHtml(hsn)}</td>
  <td style="text-align:right;">&#8377; ${fmtAmount(v.taxable)} (9.0%)</td>
  <td style="text-align:right;">&#8377; ${fmtAmount(v.cgst)}</td>
  <td style="text-align:right;">&#8377; ${fmtAmount(v.sgst)}</td>
</tr>`,
    )
    .join('\n')

  const addressHtml = input.billingAddress ? escapeHtml(input.billingAddress).replace(/\n/g, '<br/>') : ''
  const shippingHtml = input.shippingAddress ? escapeHtml(input.shippingAddress).replace(/\n/g, '<br/>') : ''
  const copies: Array<'Original Copy' | 'Duplicate Copy' | 'Triplicate Copy'> = [
    'Original Copy',
    'Duplicate Copy',
    'Triplicate Copy',
  ]

  const copyPages = copies
    .map(
      (heading) => `<section class="copy-page">
  <div class="section">
    <div class="head-row"><div><b>GSTIN: ${escapeHtml(companyGstin)}</b></div><div><i>${heading}</i></div></div>
    <h3 class="center no-margin"><u>TAX INVOICE</u></h3>
    <h2 class="center no-margin">${escapeHtml(companyName)}</h2>
    ${
      companyAddress
        ? companyAddress
            .split('\n')
            .map((line) => `<div class="center small">${escapeHtml(line)}</div>`)
            .join('')
        : company.addressLines.map((line) => `<div class="center small">${escapeHtml(line)}</div>`).join('')
    }
    <div class="center small">${escapeHtml(`PAN: ${companyPan ?? ''}, CIN: ${companyCin ?? ''}`.trim())}</div>
    <div class="center small">${escapeHtml(`Tel.: ${companyTel ?? ''}${companyEmail ? `, Email: ${companyEmail}` : ''}`.trim())}</div>
  </div>

  <div class="section split">
    <div class="left-col">
      <p><b><i>Party Details:</i></b></p>
      <p><b>${escapeHtml(input.customerName || '—')}</b></p>
      <p>${addressHtml}</p>
      ${shippingHtml && shippingHtml !== addressHtml ? `<p style="padding-top:8px;"><b>Shipped To</b></p><p>${shippingHtml}</p>` : ''}
      <p>PAN: ${escapeHtml(input.panNumber ?? '')}</p>
      <p>Mobile No.: ${escapeHtml(input.phone ?? '')}</p>
    </div>
    <div class="right-col">
      <p>Invoice No.: ${escapeHtml(input.invoiceNumber)}&nbsp;&nbsp;&nbsp;&nbsp;Date: ${fmtDate(input.documentDate)}</p>
      <p>PO No: ${escapeHtml(input.poNo ?? '')}&nbsp;&nbsp;&nbsp;&nbsp;Date: ${escapeHtml(input.poDate ?? '')}</p>
      <p>Place of Supply: ${escapeHtml(input.placeOfSupply ?? '')}</p>
      <p>Transport:</p>
      <p>Vehicle No.:</p>
      <p>No of Cartons: ______________&nbsp;&nbsp;&nbsp;&nbsp;Payment Terms:</p>
      <p>Other Ref No.:</p>
      <p>E-Way Bill No.:</p>
    </div>
  </div>

  <div class="section small">
    <strong>IRN:</strong> &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
    <strong>Ack. No:</strong> &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;
    <strong>Ack. Date:</strong>
  </div>

  <div class="section">
    <table>
      <thead>
        <tr>
          <th>Item Code</th>
          <th>Item Name</th>
          <th>HSN Code</th>
          <th>GST Rate</th>
          <th>Quantity</th>
          <th>Unit</th>
          <th>MRP</th>
          <th>Price</th>
          <th>Amount (&#8377;)</th>
        </tr>
      </thead>
      <tbody>${linesHtml}</tbody>
    </table>
  </div>

  <div class="section totals">
    <div class="totals-left">
      <p><b>Total Quantity: ${fmtAmount(totalQty)} Pcs.</b></p>
      <table class="compact">
        <thead>
          <tr><th>HSN/SAC</th><th>Taxable Amount</th><th>CGST</th><th>SGST</th></tr>
        </thead>
        <tbody>${gstRows}</tbody>
      </table>
    </div>
    <div class="totals-right">
      <p>Total: <b>&#8377; ${fmtAmount(subtotal)}</b></p>
      <p>SGST @ 9.0%: &#8377; ${fmtAmount(sgst)}</p>
      <p>CGST @ 9.0%: &#8377; ${fmtAmount(cgst)}</p>
      <p>Grand Total: &#8377; ${fmtAmount(grandTotal)}</p>
      <p><b>Rounded Total: &#8377; ${fmtAmount(roundedTotal)}</b></p>
    </div>
  </div>

  <div class="section">
    <p><b>${escapeHtml(inrRupeesToWords(roundedTotal))}</b></p>
    <p><b>Bank Details</b>: ${escapeHtml(bankLine1)}<br/>${escapeHtml(bankLine2)}</p>
  </div>

  <div class="section footer-grid">
    <div>
      <h6><u>Terms &amp; Conditions</u></h6>
      ${termsHtml || '<p>E. &amp; O. E.</p>'}
    </div>
    <div class="qr">
      <h6>E-Invoice QR Code</h6>
      <div class="qr-box"></div>
    </div>
    <div>
      <p class="sig"><b>Receiver's Signature :</b></p>
      <p style="text-align:right;"><b>For ${escapeHtml(companyName)}</b></p>
      <div style="height:56px"></div>
      <p style="text-align:right;"><b>Authorized Signatory</b></p>
    </div>
  </div>
</section>`,
    )
    .join('')

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Sales Invoice ${escapeHtml(input.invoiceNumber)}</title>
  <style>
    body { font-family: Arial, Helvetica, sans-serif; color: #000; font-size: 11px; margin: 0; padding: 0; }
    .copy-page { page-break-after: always; box-sizing: border-box; }
    .copy-page:last-child { page-break-after: auto; }
    .section { border-top: 1px solid #000; border-left: 1px solid #000; border-right: 1px solid #000; padding: 8px; margin: 0; }
    .head-row { display: flex; justify-content: space-between; }
    .center { text-align: center; }
    .small { font-size: 10px; }
    .no-margin { margin: 0; }
    .split { display: flex; padding: 0; }
    .left-col, .right-col { width: 50%; padding: 8px; box-sizing: border-box; }
    .left-col { border-right: 1px solid #000; }
    .left-col p, .right-col p { margin: 3px 0; }
    table { width: 100%; border-collapse: collapse; font-size: 10px; }
    th, td { border: 1px solid #000; padding: 4px; vertical-align: top; }
    .totals { display: flex; justify-content: space-between; gap: 12px; }
    .totals-left { width: 55%; }
    .totals-right { width: 45%; text-align: right; }
    .totals-right p { margin: 4px 0; }
    .compact th, .compact td { border: 1px solid #ddd; font-size: 9px; }
    .footer-grid { display: grid; grid-template-columns: 1fr 1fr 1fr; border-bottom: 1px solid #000; gap: 0; }
    .footer-grid > div { padding: 8px; box-sizing: border-box; border-right: 1px solid #000; }
    .footer-grid > div:last-child { border-right: 0; }
    .qr { text-align: center; }
    .qr-box { height: 100px; border: 1px dashed #bbb; }
    .sig { border-bottom: 1px solid #000; padding-bottom: 14px; }
    ol { margin: 4px 0 0 16px; padding: 0; }
    p { margin: 3px 0; }
  </style>
</head>
<body>${copyPages}</body>
</html>`
}
