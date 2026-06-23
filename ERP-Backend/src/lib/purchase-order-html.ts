import { escapeHtml } from './escape-html.js'
import { inrRupeesToWords } from './inr-words.js'

function fmt(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function fmtDate(value: string | null | undefined): string {
  if (!value) return '-'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return value
  return d.toLocaleDateString('en-GB')
}

export type PurchaseOrderHtmlLine = {
  sku: string
  name: string
  hsn: string | null
  gstRate: number
  quantity: number
  uom: string | null
  unitPrice: number
  lineTotal: number
  receivedQty: number
}

export function buildPurchaseOrderHtml(input: {
  poNumber: string
  createdAt: string
  expectedDeliveryDate: string | null
  supplierName: string
  supplierAddress: string | null
  supplierGstin: string | null
  supplierContactPerson: string | null
  supplierPhone: string | null
  supplierEmail: string | null
  termsText: string | null
  deliveryAddressText: string | null
  billingAddressText: string | null
  lines: PurchaseOrderHtmlLine[]
}) {
  const totalQty = input.lines.reduce((s, l) => s + Number(l.quantity || 0), 0)
  const subtotal = input.lines.reduce((s, l) => s + Number(l.lineTotal || 0), 0)
  const gst = Math.round(subtotal * 0.18 * 100) / 100
  const grand = Math.round((subtotal + gst) * 100) / 100
  const rounded = Math.round(grand)

  const rows = input.lines
    .map((line) => {
      return `<tr>
        <td>${escapeHtml(line.sku)}</td>
        <td>${escapeHtml(line.name)}</td>
        <td>${escapeHtml(fmtDate(input.expectedDeliveryDate))}</td>
        <td>${escapeHtml(line.hsn ?? '-')}</td>
        <td style="text-align:right">${line.gstRate.toFixed(1)}%</td>
        <td style="text-align:right">${fmt(line.quantity)}</td>
        <td>${escapeHtml(line.uom ?? 'Pcs')}</td>
        <td style="text-align:right">₹ ${fmt(line.unitPrice)}</td>
        <td style="text-align:right">₹ ${fmt(line.lineTotal)}</td>
        <td style="text-align:right">${fmt(line.receivedQty)}</td>
      </tr>`
    })
    .join('\n')

  const defaultTerms = `
<ol>
  <li>Payment: 60 days from receipt and acceptance of goods with valid invoice.</li>
  <li>Price: FOB Jagan Lamps Ltd., Kundli Plant (Haryana).</li>
  <li>Quality: Goods must match agreed specifications; defective goods may be rejected at supplier’s cost.</li>
  <li>Delivery: Risk passes only on receipt and acceptance at Kundli plant.</li>
  <li>Jurisdiction: All disputes subject to Sonipat, Haryana courts.</li>
</ol>`

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    body{font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#000;margin:0;padding:12px}
    .box{border:1px solid #000;padding:8px}
    .muted{color:#444}
    table{width:100%;border-collapse:collapse}
    th,td{border:1px solid #000;padding:5px;vertical-align:top}
    th{background:#f2f2f2}
  </style>
</head>
<body>
  <div class="box" style="text-align:center">
    <div style="display:flex;justify-content:space-between"><b>GSTIN: 06AAACJ0689D1ZS</b><span></span></div>
    <h3 style="margin:4px 0;text-decoration:underline">PURCHASE ORDER</h3>
    <h2 style="margin:4px 0">JAGAN LAMPS LIMITED</h2>
    <div class="muted">NARELA PIAO MANIHARI ROAD, KUNDLI-131028, DISTT. SONIPAT, HARYANA, INDIA</div>
    <div class="muted">PAN: AAACJ0689D, CIN: L31501HR1993PLCO33993</div>
    <div class="muted">Tel.: 8814805077, Email: purchase@jaganlamps.com</div>
  </div>

  <div class="box" style="display:flex;border-top:none">
    <div style="width:50%;padding-right:8px;border-right:1px solid #000">
      <b><i>Supplier Details:</i></b>
      <p><b>${escapeHtml(input.supplierName)}</b></p>
      <p>${escapeHtml(input.supplierAddress ?? '')}</p>
      <p><b>GSTIN:</b> ${escapeHtml(input.supplierGstin ?? '-')}</p>
      <p><b>Contact Person:</b> ${escapeHtml(input.supplierContactPerson ?? '-')}</p>
      <p><b>Mobile:</b> ${escapeHtml(input.supplierPhone ?? '-')}</p>
      <p><b>Email:</b> ${escapeHtml(input.supplierEmail ?? '-')}</p>
    </div>
    <div style="width:50%;padding-left:8px">
      <p><b>PO No.:</b> ${escapeHtml(input.poNumber)}</p>
      <p><b>Date:</b> ${escapeHtml(fmtDate(input.createdAt))}</p>
      <p><b>Schedule Date:</b> ${escapeHtml(fmtDate(input.expectedDeliveryDate))}</p>
      <p><b>Delivery Address:</b> ${escapeHtml(input.deliveryAddressText?.trim() || '-')}</p>
      <p><b>Billing Address:</b> ${escapeHtml(input.billingAddressText?.trim() || '-')}</p>
    </div>
  </div>

  <div class="box" style="border-top:none">
    <table>
      <thead>
        <tr>
          <th>Item Code</th><th>Item Name</th><th>Schedule Date</th><th>HSN Code</th><th>GST Rate</th>
          <th>Quantity</th><th>Unit</th><th>Price</th><th>Amount (₹)</th><th>Received Qty</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  </div>

  <div class="box" style="border-top:none;display:flex;justify-content:space-between">
    <div>
      <p><b>Total Quantity: ${fmt(totalQty)}</b></p>
    </div>
    <div style="text-align:right">
      <p>Total: ₹ ${fmt(subtotal)}</p>
      <p>IGST @ 18.0%: ₹ ${fmt(gst)}</p>
      <p><b>Grand Total: ₹ ${fmt(grand)}</b></p>
      <p><b>Rounded Total: ₹ ${fmt(rounded)}</b></p>
    </div>
  </div>

  <div class="box" style="border-top:none">
    <p><b>${escapeHtml(inrRupeesToWords(rounded))}</b></p>
  </div>

  <div class="box" style="border-top:none">
    <h4 style="margin:0 0 6px 0;text-decoration:underline">Terms & Conditions</h4>
    <div>${(input.termsText?.trim() || defaultTerms)
      .replace(/\n/g, '<br/>')}</div>
    <p style="text-align:right;margin-top:12px"><b>This is a Computer Generated Purchase Order<br/>No Signature Required</b></p>
  </div>
</body>
</html>`
}
