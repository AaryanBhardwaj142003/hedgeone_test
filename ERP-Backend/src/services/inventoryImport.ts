import type { SupabaseClient } from '@supabase/supabase-js'
import * as XLSX from 'xlsx'
import { parseCsvText } from '../lib/csv.js'
import { nextSequence, stockEntryNumber } from '../lib/numbers.js'
import { withOrgId } from '../lib/org-scope.js'

export type InventoryImportValidationError = {
  row: number
  field?: string
  message: string
}

export type InventoryImportSkip = {
  row: number
  sku: string
  message: string
}

export type InventoryImportResult = {
  imported: number
  skipped: InventoryImportSkip[]
  errors?: InventoryImportValidationError[]
}

export const INVENTORY_IMPORT_COLUMNS = [
  'item_sku',
  'quantity_on_hand',
  'warehouse_location',
  'notes',
] as const

export type InventoryImportColumn = (typeof INVENTORY_IMPORT_COLUMNS)[number]
type ParsedInventoryRow = Record<InventoryImportColumn, string>

function parseNum(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const n = Number(trimmed.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

export function inventoryRowsFromCsvText(text: string): ParsedInventoryRow[] {
  const matrix = parseCsvText(text)
  if (matrix.length < 2) return []

  const header = matrix[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, ''))
  const colIndex = new Map<string, number>()
  for (let i = 0; i < header.length; i++) {
    const h = header[i]
    if (INVENTORY_IMPORT_COLUMNS.includes(h as InventoryImportColumn)) {
      colIndex.set(h, i)
    }
  }

  const rows: ParsedInventoryRow[] = []
  for (let r = 1; r < matrix.length; r++) {
    const cells = matrix[r]
    if (!cells.some((c) => c.trim())) continue
    const row = {} as ParsedInventoryRow
    for (const col of INVENTORY_IMPORT_COLUMNS) {
      const idx = colIndex.get(col)
      row[col] = idx != null ? (cells[idx] ?? '').trim() : ''
    }
    rows.push(row)
  }
  return rows
}

export function parseInventoryImportBuffer(buffer: Buffer, fileName: string): ParsedInventoryRow[] {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
    const workbook = XLSX.read(buffer, { type: 'buffer' })
    const sheetName = workbook.SheetNames[0]
    if (!sheetName) return []
    const sheet = workbook.Sheets[sheetName]
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false })
    return inventoryRowsFromCsvText(csv)
  }
  return inventoryRowsFromCsvText(buffer.toString('utf8'))
}

export async function validateInventoryImportRows(
  supabase: SupabaseClient,
  organizationId: string,
  rows: ParsedInventoryRow[],
): Promise<{ errors: InventoryImportValidationError[]; itemMap: Map<string, any> }> {
  const errors: InventoryImportValidationError[] = []
  
  const { data: dbItems } = await supabase
    .from('items')
    .select('id, sku, name, track_inventory')
    .eq('organization_id', organizationId)
  const itemMap = new Map((dbItems ?? []).map(it => [it.sku.toLowerCase().trim(), it]))

  rows.forEach((row, index) => {
    const rowNum = index + 2
    const sku = row.item_sku.trim()
    const quantity = parseNum(row.quantity_on_hand)

    if (!sku) {
      errors.push({ row: rowNum, field: 'item_sku', message: 'Item SKU is required' })
    } else if (!itemMap.has(sku.toLowerCase())) {
      errors.push({ row: rowNum, field: 'item_sku', message: `Item SKU "${sku}" does not exist` })
    } else {
      const item = itemMap.get(sku.toLowerCase())
      if (item && !item.track_inventory) {
        errors.push({ row: rowNum, field: 'item_sku', message: `Item "${sku}" has inventory tracking disabled` })
      }
    }

    if (quantity === null || quantity < 0) {
      errors.push({ row: rowNum, field: 'quantity_on_hand', message: 'Quantity on hand must be a non-negative number' })
    }
  })

  return { errors, itemMap }
}

export async function importInventoryFromRows(
  supabase: SupabaseClient,
  organizationId: string,
  rows: ParsedInventoryRow[],
  performedByUserId: string,
): Promise<InventoryImportResult> {
  const { errors, itemMap } = await validateInventoryImportRows(supabase, organizationId, rows)
  if (errors.length > 0) {
    return { imported: 0, skipped: [], errors }
  }

  // Create a single stock entry of purpose 'adjustment' for all the rows
  const year = new Date().getFullYear()
  const root = await nextSequence(supabase, organizationId, `se_root:${year}`)
  const sequenceBase = `${year}-${String(root).padStart(5, '0')}`
  const sub = await nextSequence(supabase, organizationId, `se:${sequenceBase}`)
  const seNumber = stockEntryNumber(sequenceBase, sub)

  const { data: se, error: seErr } = await supabase
    .from('stock_entries')
    .insert(
      withOrgId(organizationId, {
        se_number: seNumber,
        purpose: 'adjustment',
        sequence_base: sequenceBase,
        sub_index: sub,
        store_employee_name: 'System Import',
        notes: 'Initial inventory import from legacy ERP onboarding',
        created_by: performedByUserId,
      }),
    )
    .select('id')
    .single()

  if (seErr || !se) {
    throw new Error(seErr?.message ?? 'Failed to create initial stock entry for inventory import')
  }

  // Build stock entry lines (direction: 'in')
  const lines = rows.map((r) => {
    const item = itemMap.get(r.item_sku.trim().toLowerCase())!
    const qty = parseNum(r.quantity_on_hand)!
    return {
      stock_entry_id: se.id,
      item_id: item.id,
      quantity: qty,
      direction: 'in' as const,
    }
  }).filter(l => l.quantity > 0)

  if (lines.length > 0) {
    const { error: linesErr } = await supabase
      .from('stock_entry_lines')
      .insert(lines.map((line) => withOrgId(organizationId, line)))

    if (linesErr) {
      // Rollback stock entry header
      await supabase.from('stock_entries').delete().eq('organization_id', organizationId).eq('id', se.id)
      throw new Error(linesErr.message)
    }
  }

  return { imported: lines.length, skipped: [] }
}
