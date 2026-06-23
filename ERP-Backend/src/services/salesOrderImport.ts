import type { SupabaseClient } from '@supabase/supabase-js'
import * as XLSX from 'xlsx'
import { parseCsvText } from '../lib/csv.js'
import { syncSequenceFloor } from '../lib/numbers.js'
import { withOrgId } from '../lib/org-scope.js'
export type SalesOrderImportValidationError = {
  row: number
  field?: string
  message: string
}

export type SalesOrderImportSkip = {
  row: number
  orderNumber: string
  message: string
}

export type SalesOrderImportResult = {
  imported: number
  skipped: SalesOrderImportSkip[]
  errors?: SalesOrderImportValidationError[]
}

export const SALES_ORDER_IMPORT_COLUMNS = [
  'order_number',
  'customer_name',
  'order_date',
  'delivery_date',
  'item_sku',
  'quantity',
  'unit_price',
  'notes',
] as const

export type SalesOrderImportColumn = (typeof SALES_ORDER_IMPORT_COLUMNS)[number]
type ParsedSalesOrderRow = Record<SalesOrderImportColumn, string>

function parseNum(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const n = Number(trimmed.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

function parseDate(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  // Handles DD/MM/YYYY or YYYY-MM-DD or standard JS parseable date
  const parts = trimmed.split('/')
  if (parts.length === 3) {
    const day = Number(parts[0])
    const month = Number(parts[1]) - 1
    const year = Number(parts[2])
    const d = new Date(year, month, day, 12, 0, 0)
    if (d.getFullYear() === year && d.getMonth() === month && d.getDate() === day) {
      return d.toISOString()
    }
  }
  const d = new Date(trimmed)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export function salesOrderRowsFromCsvText(text: string): ParsedSalesOrderRow[] {
  const matrix = parseCsvText(text)
  if (matrix.length < 2) return []

  const header = matrix[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, ''))
  const colIndex = new Map<string, number>()
  for (let i = 0; i < header.length; i++) {
    const h = header[i]
    if (SALES_ORDER_IMPORT_COLUMNS.includes(h as SalesOrderImportColumn)) {
      colIndex.set(h, i)
    }
  }

  const rows: ParsedSalesOrderRow[] = []
  for (let r = 1; r < matrix.length; r++) {
    const cells = matrix[r]
    if (!cells.some((c) => c.trim())) continue
    const row = {} as ParsedSalesOrderRow
    for (const col of SALES_ORDER_IMPORT_COLUMNS) {
      const idx = colIndex.get(col)
      row[col] = idx != null ? (cells[idx] ?? '').trim() : ''
    }
    rows.push(row)
  }
  return rows
}

export function parseSalesOrderImportBuffer(buffer: Buffer, fileName: string): ParsedSalesOrderRow[] {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
    const workbook = XLSX.read(buffer, { type: 'buffer' })
    const sheetName = workbook.SheetNames[0]
    if (!sheetName) return []
    const sheet = workbook.Sheets[sheetName]
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false })
    return salesOrderRowsFromCsvText(csv)
  }
  return salesOrderRowsFromCsvText(buffer.toString('utf8'))
}

export async function validateSalesOrderImportRows(
  supabase: SupabaseClient,
  organizationId: string,
  rows: ParsedSalesOrderRow[],
): Promise<{ errors: SalesOrderImportValidationError[]; customerMap: Map<string, string>; itemMap: Map<string, any> }> {
  const errors: SalesOrderImportValidationError[] = []
  
  // Prefetch customers and items for fast validation
  const { data: dbCustomers } = await supabase.from('customers').select('id, name').eq('organization_id', organizationId).eq('organization_id', organizationId)
  const { data: dbItems } = await supabase.from('items').select('id, sku, name, hsn, uom').eq('organization_id', organizationId).eq('organization_id', organizationId)
  
  const customerMap = new Map((dbCustomers ?? []).map(c => [c.name.toLowerCase().trim(), c.id]))
  const itemMap = new Map((dbItems ?? []).map(it => [it.sku.toLowerCase().trim(), it]))

  rows.forEach((row, index) => {
    const rowNum = index + 2
    const orderNumber = row.order_number.trim()
    const customerName = row.customer_name.trim()
    const sku = row.item_sku.trim()
    const quantity = parseNum(row.quantity)
    const unitPrice = parseNum(row.unit_price)

    if (!orderNumber) {
      errors.push({ row: rowNum, field: 'order_number', message: 'Order Number is required' })
    }
    if (!customerName) {
      errors.push({ row: rowNum, field: 'customer_name', message: 'Customer Name is required' })
    } else if (!customerMap.has(customerName.toLowerCase())) {
      errors.push({ row: rowNum, field: 'customer_name', message: `Customer "${customerName}" does not exist` })
    }
    
    if (!sku) {
      errors.push({ row: rowNum, field: 'item_sku', message: 'Item SKU is required' })
    } else if (!itemMap.has(sku.toLowerCase())) {
      errors.push({ row: rowNum, field: 'item_sku', message: `Item SKU "${sku}" does not exist` })
    }

    if (quantity === null || quantity <= 0) {
      errors.push({ row: rowNum, field: 'quantity', message: 'Quantity must be a positive number' })
    }
    if (unitPrice === null || unitPrice < 0) {
      errors.push({ row: rowNum, field: 'unit_price', message: 'Unit Price must be a non-negative number' })
    }

    if (row.order_date && !parseDate(row.order_date)) {
      errors.push({ row: rowNum, field: 'order_date', message: 'Invalid order date format (use DD/MM/YYYY)' })
    }
    if (row.delivery_date && !parseDate(row.delivery_date)) {
      errors.push({ row: rowNum, field: 'delivery_date', message: 'Invalid delivery date format (use DD/MM/YYYY)' })
    }
  })

  return { errors, customerMap, itemMap }
}

export async function importSalesOrdersFromRows(
  supabase: SupabaseClient,
  organizationId: string,
  rows: ParsedSalesOrderRow[],
): Promise<SalesOrderImportResult> {
  const { errors, customerMap, itemMap } = await validateSalesOrderImportRows(supabase, organizationId, rows)
  if (errors.length > 0) {
    return { imported: 0, skipped: [], errors }
  }

  // Group rows by order number
  const groupedOrders = new Map<string, ParsedSalesOrderRow[]>()
  for (const row of rows) {
    const orderNum = row.order_number.trim()
    const existing = groupedOrders.get(orderNum) ?? []
    existing.push(row)
    groupedOrders.set(orderNum, existing)
  }

  let imported = 0
  const skipped: SalesOrderImportSkip[] = []

  for (const [orderNumber, orderRows] of groupedOrders.entries()) {
    const firstRow = orderRows[0]
    const customerId = customerMap.get(firstRow.customer_name.trim().toLowerCase())!
    const orderDate = parseDate(firstRow.order_date) || new Date().toISOString()
    const deliveryDate = parseDate(firstRow.delivery_date) || null
    const notes = firstRow.notes.trim() || null

    // Check if sales order already exists
    const { data: existingSo, error: existingErr } = await supabase
      .from('sales_orders')
      .select('id').eq('organization_id', organizationId)
      .eq('order_number', orderNumber)
      .maybeSingle()

    if (existingErr) {
      skipped.push({ row: 2, orderNumber, message: existingErr.message })
      continue
    }

    if (existingSo?.id) {
      skipped.push({ row: 2, orderNumber, message: `Sales order ${orderNumber} already exists` })
      continue
    }

    // Build line items
    const lines = orderRows.map((r) => {
      const item = itemMap.get(r.item_sku.trim().toLowerCase())!
      const qty = parseNum(r.quantity)!
      const price = parseNum(r.unit_price)!
      return {
        item_id: item.id,
        quantity: qty,
        unit_price: price,
        line_total: Math.round(qty * price * 100) / 100,
        line_kind: 'stock',
      }
    })

    const subtotal = lines.reduce((sum, l) => sum + l.line_total, 0)
    const GST_RATE = 0.18
    const gstAmount = Math.round(subtotal * GST_RATE * 100) / 100
    const totalAmount = Math.round((subtotal + gstAmount) * 100) / 100

    // Extract sequence_base from order_number (e.g. SL-2026-00001 -> 2026-00001)
    let sequenceBase = ''
    if (orderNumber.startsWith('SL-')) {
      sequenceBase = orderNumber.slice(3)
    } else {
      sequenceBase = orderNumber
    }

    // Insert order header
    const { data: newSo, error: insertSoErr } = await supabase
      .from('sales_orders')
      .insert(
        withOrgId(organizationId, {
          order_number: orderNumber,
          sequence_base: sequenceBase,
          customer_id: customerId,
          status: 'pending_work_order', // Mark as approved/ready directly for legacy data
          order_date: orderDate,
          delivery_date: deliveryDate,
          notes: notes,
          total_amount: totalAmount,
          approved_at: new Date().toISOString(),
        }),
      )
      .select('id')
      .single()

    if (insertSoErr || !newSo) {
      skipped.push({ row: 2, orderNumber, message: insertSoErr?.message ?? 'Failed to insert header' })
      continue
    }

    // Insert order lines
    const { error: insertLinesErr } = await supabase
      .from('sales_order_lines')
      .insert(
        lines.map((l) =>
          withOrgId(organizationId, {
            sales_order_id: newSo.id,
            item_id: l.item_id,
            quantity: l.quantity,
            unit_price: l.unit_price,
            line_total: l.line_total,
            line_kind: l.line_kind,
          }),
        ),
      )

    if (insertLinesErr) {
      // Rollback header
      await supabase.from('sales_orders').delete().eq('organization_id', organizationId).eq('id', newSo.id)
      skipped.push({ row: 2, orderNumber, message: insertLinesErr.message })
      continue
    }

    // Sync sequence floor for sales order numbering if it's formatted standardly
    // E.g. SL-2026-00045 -> Year is 2026, serial is 45.
    const orderNumberParts = orderNumber.match(/^SL-(\d{4})-(\d+)$/i)
    if (orderNumberParts) {
      const year = Number(orderNumberParts[1])
      const serial = Number(orderNumberParts[2])
      await syncSequenceFloor(supabase, organizationId, `order:${year}`, serial)
    }

    imported++
  }

  return { imported, skipped }
}
