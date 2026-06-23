import { escapeHtml } from './escape-html.js'
import { getProformaCompanyEnvFallback } from './default-invoice-profiles.js'

const HALF_GST_RATE = 0.025

export type DebitNoteLine = {
  itemName: string
  quantity: number
  uom: string | null
  unitPrice: number
  lineTotal: number
  hsn: string | null
}

function fmtDate(d: Date): string {
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' })
}

function fmtAmount(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function fmtMoney(n: number): string {
  return `₹ ${fmtAmount(n)}`
}

function displayUom(uom: string | null): string {
  const value = (uom ?? 'Pcs.').trim()
  if (/^pcs?\.?$/i.test(value)) return 'Pcs.'
  return value
}

export function buildDebitNoteHtml(input: {
  dnNumber: string
  debitNoteDate: Date
  supplierName: string
  supplierAddress: string | null
  supplierGstin: string | null
  supplierState: string | null
  supplierStateCode: string | null
  supplierMobile: string | null
  originalInvoiceNumber: string | null
  originalInvoiceDate: string | null
  transport: string | null
  vehicleNo: string | null
  cartonCount: string | null
  ewayBillNumber: string | null
  companyData?: {
    name?: string | null
    address?: string | null
    gstin?: string | null
    pan?: string | null
    cin?: string | null
    tel?: string | null
    email?: string | null
  } | null
  lines: DebitNoteLine[]
  subtotal: number
  cgstAmount: number
  sgstAmount: number
  grandTotal: number
  roundedTotal: number
  totalQty: number
  amountInWords: string
}): string {
  const company = getProformaCompanyEnvFallback()
  const companyName = input.companyData?.name?.trim() || company.legalName
  const companyAddress = input.companyData?.address?.trim()
  const companyPan = input.companyData?.pan?.trim()
  const companyCin = input.companyData?.cin?.trim()
  const companyTel = input.companyData?.tel?.trim()
  const companyEmail = input.companyData?.email?.trim()

  const hsnBreakup = new Map<string, { taxable: number; cgst: number; sgst: number }>()
  for (const line of input.lines) {
    const hsn = line.hsn?.trim() || '—'
    const taxable = Math.abs(line.lineTotal)
    const current = hsnBreakup.get(hsn) ?? { taxable: 0, cgst: 0, sgst: 0 }
    current.taxable += taxable
    current.cgst += Math.round(taxable * HALF_GST_RATE * 100) / 100
    current.sgst += Math.round(taxable * HALF_GST_RATE * 100) / 100
    hsnBreakup.set(hsn, current)
  }

  const linesHtml = input.lines
    .map((line) => {
      const qty = -Math.abs(Number(line.quantity || 0))
      const amount = -Math.abs(Number(line.lineTotal || 0))
      return `<tr>
  <td>${escapeHtml(line.itemName)}</td>
  <td style="text-align:right;">${qty.toLocaleString('en-IN', { maximumFractionDigits: 2 })}</td>
  <td>${escapeHtml(displayUom(line.uom))}</td>
  <td style="text-align:right;">${fmtMoney(Math.abs(line.unitPrice))}</td>
  <td style="text-align:right;">${fmtMoney(amount)}</td>
</tr>`
    })
    .join('\n')

  const gstRows = [...hsnBreakup.entries()]
    .map(
      ([hsn, value]) => `<tr>
  <td>${escapeHtml(hsn)}</td>
  <td style="text-align:right;">${fmtMoney(value.taxable)} (2.5%) ${fmtMoney(value.cgst)}</td>
  <td style="text-align:right;">(2.5%) ${fmtMoney(value.sgst)}</td>
</tr>`,
    )
    .join('\n')

  const addressHtml = input.supplierAddress ? escapeHtml(input.supplierAddress).replace(/\n/g, '<br/>') : ''
  const stateLine = [input.supplierState, input.supplierStateCode ? `State Code: ${input.supplierStateCode}` : null]
    .filter(Boolean)
    .join(', ')

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    body { font-family: Helvetica, Arial, sans-serif; margin: 0; color: #111; }
    .compact-table { width: 100%; border-collapse: collapse; font-size: 12px; }
    .compact-table th, .compact-table td { padding: 3px 5px !important; border: 2px solid #ddd !important; }
    .section-break { border-top: 1px solid #000; border-right: 1px solid #000; border-left: 1px solid #000; margin: 0; padding: 10px; box-sizing: border-box; }
    .custom-grid { display: grid; grid-template-columns: repeat(2, 1fr); border-bottom: 1px solid #000; }
    .data-field { font-size: 11px; }
    h1, h3, h5, h6, p { margin: 0; }
    table { width: 100%; border-collapse: collapse; }
    th, td { border: 1px solid #000; padding: 5px; vertical-align: top; }
    th { font-weight: 700; }
    .totals-right { text-align: right; }
  </style>
</head>
<body>
  <div class="section-break">
    <center>
      <h3><u>DEBIT NOTE</u></h3>
      <h1><b>${escapeHtml(companyName)}</b></h1>
      <h5>
        ${
          companyAddress
            ? companyAddress
                .split('\n')
                .map((line) => `${escapeHtml(line)}<br/>`)
                .join('')
            : company.addressLines.map((line) => `${escapeHtml(line)}<br/>`).join('')
        }
        PAN: ${escapeHtml(companyPan ?? '')}, CIN: ${escapeHtml(companyCin ?? '')}<br/>
        Tel.: ${escapeHtml(companyTel ?? '')}${companyEmail ? `, Email: ${escapeHtml(companyEmail)}` : ''}
      </h5>
    </center>
  </div>

  <div class="section-break" style="display:flex; font-size:14px;">
    <div style="width:50%; border-right:1px solid #000;">
      <p><b><i>Party Details:</i></b></p>
      <p><b>${escapeHtml(input.supplierName)}</b></p>
      <p>${addressHtml}</p>
      ${stateLine ? `<p>${escapeHtml(stateLine)}</p>` : ''}
      ${input.supplierGstin ? `<p>GSTIN: ${escapeHtml(input.supplierGstin)}</p>` : ''}
      <p>Mobile No.: ${escapeHtml(input.supplierMobile ?? '')}</p>
    </div>
    <div style="width:50%; padding-left:10px;">
      <p>Dr. Note No.: ${escapeHtml(input.dnNumber)}</p>
      <p>Dr. Note Date: ${fmtDate(input.debitNoteDate)}</p>
      <p>Org. Inv. No.: ${escapeHtml(input.originalInvoiceNumber ?? '______________')}</p>
      <p>Org. Inv. Date.: ${escapeHtml(input.originalInvoiceDate ?? '______________')}</p>
      <p>Transport: ${escapeHtml(input.transport ?? '______________')}</p>
      <p>Vehicle No.: ${escapeHtml(input.vehicleNo ?? '______________')}</p>
      <p>No. of Carton: ${escapeHtml(input.cartonCount ?? 'None')}</p>
      <p>E-Way Bill No.: ${escapeHtml(input.ewayBillNumber ?? '______________')}</p>
    </div>
  </div>

  <div class="section-break">
    <table>
      <thead>
        <tr>
          <th>Description of Goods</th>
          <th>Quantity</th>
          <th>Unit</th>
          <th>Price</th>
          <th>Amount (₹)</th>
        </tr>
      </thead>
      <tbody>${linesHtml}</tbody>
    </table>
  </div>

  <div class="section-break" style="display:flex; justify-content:space-between; font-size:14px;">
    <div>
      <p><b>Total Quantity: ${fmtAmount(-Math.abs(input.totalQty))} Pcs.</b></p>
      <div style="max-height:150px; overflow:auto;">
        <table class="compact-table">
          <thead>
            <tr>
              <th>HSN/SAC</th>
              <th>Taxable Amount</th>
              <th>CGST</th>
              <th>SGST</th>
            </tr>
          </thead>
          <tbody>${gstRows}</tbody>
        </table>
      </div>
      <p><b>${escapeHtml(input.amountInWords)}</b></p>
    </div>
    <div class="totals-right">
      <p>Total: <b>${fmtMoney(-Math.abs(input.subtotal))}</b></p>
      <p>CGST @ 2.5%: <b>${fmtMoney(-Math.abs(input.cgstAmount))}</b></p>
      <p>SGST @ 2.5%: <b>${fmtMoney(-Math.abs(input.sgstAmount))}</b></p>
      <p>Grand Total: <b>${fmtMoney(-Math.abs(input.grandTotal))}</b></p>
      <h5><b>Rounded Total: ${fmtMoney(-Math.abs(input.roundedTotal))}</b></h5>
    </div>
  </div>

  <div class="custom-grid">
    <div class="section-break">
      <h6><u>Terms &amp; Conditions</u></h6>
      <p>E. &amp; O. E.</p>
      <ol>
        <li>Goods once sold will not be taken back.</li>
        <li>Interest @ 18% p.a. will be charged if the payment is not made within the stipulated time.</li>
      </ol>
    </div>
    <div class="section-break" style="border-left:0;">
      <p align="right"><b>For ${escapeHtml(companyName)}</b></p><br/><br/><br/>
      <p align="right"><b>Authorized Signatory</b></p>
    </div>
  </div>
</body>
</html>`
}
