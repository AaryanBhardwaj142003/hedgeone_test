import type { SupabaseClient } from '@supabase/supabase-js'
import * as XLSX from 'xlsx'
import { parseCsvText } from '../lib/csv.js'
import { syncSequenceFloor } from '../lib/numbers.js'
import { withOrgId } from '../lib/org-scope.js'
export type PurchaseOrderImportValidationError = {
  row: number
  field?: string
  message: string
}

export type PurchaseOrderImportSkip = {
  row: number
  poNumber: string
  message: string
}

export type PurchaseOrderImportResult = {
  imported: number
  skipped: PurchaseOrderImportSkip[]
  errors?: PurchaseOrderImportValidationError[]
}

export const PURCHASE_ORDER_IMPORT_COLUMNS = [
  'po_number',
  'supplier_name',
  'order_date',
  'expected_delivery_date',
  'item_sku',
  'quantity',
  'unit_price',
  'notes',
] as const

export type PurchaseOrderImportColumn = (typeof PURCHASE_ORDER_IMPORT_COLUMNS)[number]
type ParsedPurchaseOrderRow = Record<PurchaseOrderImportColumn, string>

function parseNum(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const n = Number(trimmed.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

function parseDate(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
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

export function purchaseOrderRowsFromCsvText(text: string): ParsedPurchaseOrderRow[] {
  const matrix = parseCsvText(text)
  if (matrix.length < 2) return []

  const header = matrix[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, ''))
  const colIndex = new Map<string, number>()
  for (let i = 0; i < header.length; i++) {
    const h = header[i]
    if (PURCHASE_ORDER_IMPORT_COLUMNS.includes(h as PurchaseOrderImportColumn)) {
      colIndex.set(h, i)
    }
  }

  const rows: ParsedPurchaseOrderRow[] = []
  for (let r = 1; r < matrix.length; r++) {
    const cells = matrix[r]
    if (!cells.some((c) => c.trim())) continue
    const row = {} as ParsedPurchaseOrderRow
    for (const col of PURCHASE_ORDER_IMPORT_COLUMNS) {
      const idx = colIndex.get(col)
      row[col] = idx != null ? (cells[idx] ?? '').trim() : ''
    }
    rows.push(row)
  }
  return rows
}

export function parsePurchaseOrderImportBuffer(buffer: Buffer, fileName: string): ParsedPurchaseOrderRow[] {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
    const workbook = XLSX.read(buffer, { type: 'buffer' })
    const sheetName = workbook.SheetNames[0]
    if (!sheetName) return []
    const sheet = workbook.Sheets[sheetName]
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false })
    return purchaseOrderRowsFromCsvText(csv)
  }
  return purchaseOrderRowsFromCsvText(buffer.toString('utf8'))
}

export async function validatePurchaseOrderImportRows(
  supabase: SupabaseClient,
  organizationId: string,
  rows: ParsedPurchaseOrderRow[],
): Promise<{ errors: PurchaseOrderImportValidationError[]; supplierMap: Map<string, string>; itemMap: Map<string, any> }> {
  const errors: PurchaseOrderImportValidationError[] = []
  
  const { data: dbSuppliers } = await supabase.from('suppliers').select('id, name').eq('organization_id', organizationId).eq('organization_id', organizationId)
  const { data: dbItems } = await supabase.from('items').select('id, sku, name, hsn, uom').eq('organization_id', organizationId).eq('organization_id', organizationId)
  
  const supplierMap = new Map((dbSuppliers ?? []).map(s => [s.name.toLowerCase().trim(), s.id]))
  const itemMap = new Map((dbItems ?? []).map(it => [it.sku.toLowerCase().trim(), it]))

  rows.forEach((row, index) => {
    const rowNum = index + 2
    const poNumber = row.po_number.trim()
    const supplierName = row.supplier_name.trim()
    const sku = row.item_sku.trim()
    const quantity = parseNum(row.quantity)
    const unitPrice = parseNum(row.unit_price)

    if (!poNumber) {
      errors.push({ row: rowNum, field: 'po_number', message: 'PO Number is required' })
    }
    if (!supplierName) {
      errors.push({ row: rowNum, field: 'supplier_name', message: 'Supplier Name is required' })
    } else if (!supplierMap.has(supplierName.toLowerCase())) {
      errors.push({ row: rowNum, field: 'supplier_name', message: `Supplier "${supplierName}" does not exist` })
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
    if (row.expected_delivery_date && !parseDate(row.expected_delivery_date)) {
      errors.push({ row: rowNum, field: 'expected_delivery_date', message: 'Invalid delivery date format (use DD/MM/YYYY)' })
    }
  })

  return { errors, supplierMap, itemMap }
}

export async function importPurchaseOrdersFromRows(
  supabase: SupabaseClient,
  organizationId: string,
  rows: ParsedPurchaseOrderRow[],
): Promise<PurchaseOrderImportResult> {
  const { errors, supplierMap, itemMap } = await validatePurchaseOrderImportRows(supabase, organizationId, rows)
  if (errors.length > 0) {
    return { imported: 0, skipped: [], errors }
  }

  const groupedOrders = new Map<string, ParsedPurchaseOrderRow[]>()
  for (const row of rows) {
    const poNum = row.po_number.trim()
    const existing = groupedOrders.get(poNum) ?? []
    existing.push(row)
    groupedOrders.set(poNum, existing)
  }

  let imported = 0
  const skipped: PurchaseOrderImportSkip[] = []

  for (const [poNumber, orderRows] of groupedOrders.entries()) {
    const firstRow = orderRows[0]
    const supplierId = supplierMap.get(firstRow.supplier_name.trim().toLowerCase())!
    const orderDate = parseDate(firstRow.order_date) || new Date().toISOString().slice(0, 10)
    const expectedDeliveryDate = parseDate(firstRow.expected_delivery_date) || null
    const notes = firstRow.notes.trim() || null

    const { data: existingPo, error: existingErr } = await supabase
      .from('purchase_orders')
      .select('id').eq('organization_id', organizationId)
      .eq('po_number', poNumber)
      .maybeSingle()

    if (existingErr) {
      skipped.push({ row: 2, poNumber, message: existingErr.message })
      continue
    }

    if (existingPo?.id) {
      skipped.push({ row: 2, poNumber, message: `Purchase order ${poNumber} already exists` })
      continue
    }

    const lines = orderRows.map((r) => {
      const item = itemMap.get(r.item_sku.trim().toLowerCase())!
      const qty = parseNum(r.quantity)!
      const price = parseNum(r.unit_price)!
      return {
        item_id: item.id,
        quantity: qty,
        unit_price: price,
        line_total: Math.round(qty * price * 100) / 100,
      }
    })

    const total = lines.reduce((sum, l) => sum + (l.line_total ?? 0), 0)

    const { data: newPo, error: insertPoErr } = await supabase
      .from('purchase_orders')
      .insert(withOrgId(organizationId, {
        po_number: poNumber,
        supplier_id: supplierId,
        order_date: orderDate,
        expected_delivery_date: expectedDeliveryDate,
        notes: notes,
        total_amount: total,
        status: 'approved',
        purchase_employee_name: 'System Import',
      }))
      .select('id')
      .single()

    if (insertPoErr || !newPo) {
      skipped.push({ row: 2, poNumber, message: insertPoErr?.message ?? 'Failed to insert PO header' })
      continue
    }

    const { error: insertLinesErr } = await supabase
      .from('purchase_order_lines')
      .insert(
        lines.map((l) =>
          withOrgId(organizationId, {
            purchase_order_id: newPo.id,
            item_id: l.item_id,
            quantity: l.quantity,
            unit_price: l.unit_price,
            line_total: l.line_total,
          }),
        ),
      )

    if (insertLinesErr) {
      await supabase.from('purchase_orders').delete().eq('organization_id', organizationId).eq('id', newPo.id)
      skipped.push({ row: 2, poNumber, message: insertLinesErr.message })
      continue
    }

    const poNumberParts = poNumber.match(/^PO-(\d{4})-(\d+)$/i)
    if (poNumberParts) {
      const year = Number(poNumberParts[1])
      const serial = Number(poNumberParts[2])
      await syncSequenceFloor(supabase, organizationId, `po:${year}`, serial)
    }

    imported++
  }

  return { imported, skipped }
}
