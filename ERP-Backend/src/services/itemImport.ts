import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import * as XLSX from 'xlsx'
import {
  listItemCategories,
  listItemTypes,
  listUnitsOfMeasure,
  resolveItemTypeCode,
} from '../lib/item-masters.js'
import { parseCsvText } from '../lib/csv.js'
import { withOrgId } from '../lib/org-scope.js'
export type ItemImportValidationError = {
  row: number
  field?: string
  message: string
}

export type ItemImportSkip = {
  row: number
  name: string
  message: string
}

export type ItemImportResult = {
  imported: number
  skipped: ItemImportSkip[]
  errors?: ItemImportValidationError[]
}

export const ITEM_IMPORT_COLUMNS = [
  'sku',
  'name',
  'item_type',
  'uom',
  'description',
  'fg_category',
  'standard_cost',
  'standard_cost_uom',
  'hsn',
  'cost_per_unit',
  'price_per_unit',
  'mrp',
  'reorder_level',
  'reserve_quantity',
  'track_inventory',
  'is_active',
] as const

export type ItemImportColumn = (typeof ITEM_IMPORT_COLUMNS)[number]

type ParsedItemRow = Record<ItemImportColumn, string>

const __dirname = dirname(fileURLToPath(import.meta.url))
const SAMPLE_CSV_PATH = join(__dirname, '../assets/Import_items_format.csv')

export function getItemImportSampleCsv(): string {
  return readFileSync(SAMPLE_CSV_PATH, 'utf8')
}

function normalizeOptional(value: string | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function parseBool(value: string, defaultValue: boolean): boolean {
  const v = value.trim().toLowerCase()
  if (!v) return defaultValue
  if (['yes', 'y', 'true', '1'].includes(v)) return true
  if (['no', 'n', 'false', '0'].includes(v)) return false
  return defaultValue
}

function parseNum(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const n = Number(trimmed.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

function parseIntNonNeg(value: string, fallback: number): number {
  const n = parseNum(value)
  if (n == null || n < 0) return fallback
  return Math.floor(n)
}

export function itemRowsFromCsvText(text: string): ParsedItemRow[] {
  const matrix = parseCsvText(text)
  if (matrix.length < 2) return []

  const header = matrix[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_'))
  const colIndex = new Map<string, number>()
  for (let i = 0; i < header.length; i++) {
    const h = header[i]
    if (ITEM_IMPORT_COLUMNS.includes(h as ItemImportColumn)) {
      colIndex.set(h, i)
    }
  }

  const rows: ParsedItemRow[] = []
  for (let r = 1; r < matrix.length; r++) {
    const cells = matrix[r]
    if (!cells.some((c) => c.trim())) continue
    const row = {} as ParsedItemRow
    for (const col of ITEM_IMPORT_COLUMNS) {
      const idx = colIndex.get(col)
      row[col] = idx != null ? (cells[idx] ?? '').trim() : ''
    }
    rows.push(row)
  }
  return rows
}

export function parseItemImportBuffer(buffer: Buffer, fileName: string): ParsedItemRow[] {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
    const workbook = XLSX.read(buffer, { type: 'buffer' })
    const sheetName = workbook.SheetNames[0]
    if (!sheetName) return []
    const sheet = workbook.Sheets[sheetName]
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false })
    return itemRowsFromCsvText(csv)
  }
  return itemRowsFromCsvText(buffer.toString('utf8'))
}

function resolveUomCode(value: string, uoms: { code: string; name: string }[]): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const byCode = uoms.find((u) => u.code === trimmed)
  if (byCode) return byCode.code
  const lower = trimmed.toLowerCase()
  const byName = uoms.find((u) => u.name.toLowerCase() === lower)
  return byName?.code ?? null
}

export async function validateItemImportRows(
  supabase: SupabaseClient,
  organizationId: string,
  rows: ParsedItemRow[],
): Promise<ItemImportValidationError[]> {
  const [itemTypes, uoms, categories] = await Promise.all([
    listItemTypes(supabase, organizationId),
    listUnitsOfMeasure(supabase, organizationId),
    listItemCategories(supabase, organizationId),
  ])
  const categoryNames = new Set(categories.map((c) => c.name))
  const errors: ItemImportValidationError[] = []
  const seenSku = new Map<string, number>()

  rows.forEach((row, index) => {
    const rowNum = index + 2
    const sku = row.sku.trim()
    const name = row.name.trim()
    const itemType = resolveItemTypeCode(row.item_type, itemTypes)
    const uom = resolveUomCode(row.uom, uoms) ?? (row.uom.trim() ? null : 'pcs')

    if (!sku) errors.push({ row: rowNum, field: 'sku', message: 'SKU is required' })
    else if (seenSku.has(sku.toLowerCase())) {
      errors.push({
        row: rowNum,
        field: 'sku',
        message: `Duplicate SKU in file (also on row ${seenSku.get(sku.toLowerCase())})`,
      })
    } else seenSku.set(sku.toLowerCase(), rowNum)

    if (!name) errors.push({ row: rowNum, field: 'name', message: 'Name is required' })
    if (!row.hsn.trim()) errors.push({ row: rowNum, field: 'hsn', message: 'HSN is required' })
    if (!itemType) {
      errors.push({ row: rowNum, field: 'item_type', message: 'Invalid item type' })
    } else if (itemType === 'finished_good') {
      const cat = row.fg_category.trim()
      if (!cat) {
        errors.push({ row: rowNum, field: 'fg_category', message: 'Category required for finished goods' })
      } else if (!categoryNames.has(cat)) {
        errors.push({ row: rowNum, field: 'fg_category', message: 'Unknown category' })
      }
      if (parseNum(row.cost_per_unit) == null) {
        errors.push({ row: rowNum, field: 'cost_per_unit', message: 'Cost per unit required for finished goods' })
      }
      if (parseNum(row.price_per_unit) == null) {
        errors.push({ row: rowNum, field: 'price_per_unit', message: 'Price per unit required for finished goods' })
      }
      if (parseNum(row.mrp) == null) {
        errors.push({ row: rowNum, field: 'mrp', message: 'MRP required for finished goods' })
      }
    }

    if (row.uom.trim() && !uom) {
      errors.push({ row: rowNum, field: 'uom', message: 'Invalid unit of measure' })
    }
    if (row.standard_cost_uom.trim()) {
      const scUom = resolveUomCode(row.standard_cost_uom, uoms)
      if (!scUom) {
        errors.push({ row: rowNum, field: 'standard_cost_uom', message: 'Invalid standard cost unit of measure' })
      }
    }
  })

  return errors
}

export function formatItemImportErrors(errors: ItemImportValidationError[]): string {
  return errors
    .slice(0, 20)
    .map((e) => `Row ${e.row}${e.field ? ` (${e.field})` : ''}: ${e.message}`)
    .join('\n')
}

export function formatItemImportSkips(skipped: ItemImportSkip[]): string {
  return skipped
    .slice(0, 10)
    .map((s) => `Row ${s.row} (${s.name}): ${s.message}`)
    .join('\n')
}

export async function importItemsFromRows(supabase: SupabaseClient, organizationId: string, rows: ParsedItemRow[],
): Promise<ItemImportResult> {
  const [itemTypes, uoms] = await Promise.all([
    listItemTypes(supabase, organizationId),
    listUnitsOfMeasure(supabase, organizationId),
  ])
  const validationErrors = await validateItemImportRows(supabase, organizationId, rows)
  if (validationErrors.length > 0) {
    return { imported: 0, skipped: [], errors: validationErrors }
  }

  let imported = 0
  const skipped: ItemImportSkip[] = []

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const rowNum = i + 2
    const itemType = resolveItemTypeCode(row.item_type, itemTypes)!
    const uom = resolveUomCode(row.uom, uoms) ?? 'pcs'
    const isFg = itemType === 'finished_good'
    const hasCost = parseNum(row.standard_cost) != null
    const track = parseBool(row.track_inventory, itemType !== 'service')

    const payload = {
      sku: row.sku.trim(),
      name: row.name.trim(),
      item_type: itemType,
      uom,
      description: normalizeOptional(row.description),
      fg_category: isFg ? row.fg_category.trim() : null,
      standard_cost: hasCost ? parseNum(row.standard_cost) : null,
      standard_cost_uom: hasCost ? (resolveUomCode(row.standard_cost_uom, uoms) ?? uom) : null,
      hsn: row.hsn.trim(),
      cost_per_unit: isFg ? parseNum(row.cost_per_unit) : null,
      price_per_unit: isFg ? parseNum(row.price_per_unit) : null,
      mrp: isFg ? parseNum(row.mrp) : null,
      reorder_level: parseIntNonNeg(row.reorder_level, 0),
      reserve_quantity: parseIntNonNeg(row.reserve_quantity, 0),
      track_inventory: track,
      is_active: parseBool(row.is_active, true),
      updated_at: new Date().toISOString(),
    }

    const { data: existing, error: findErr } = await supabase
      .from('items')
      .select('id').eq('organization_id', organizationId)
      .ilike('sku', payload.sku)
      .maybeSingle()

    if (findErr) {
      skipped.push({ row: rowNum, name: payload.name, message: findErr.message })
      continue
    }

    if (existing?.id) {
      const { error: upErr } = await supabase.from('items').update(payload).eq('organization_id', organizationId).eq('id', existing.id)
      if (upErr) {
        skipped.push({ row: rowNum, name: payload.name, message: upErr.message })
        continue
      }
    } else {
      const { error: insErr } = await supabase.from('items').insert(withOrgId(organizationId, payload))
      if (insErr) {
        skipped.push({ row: rowNum, name: payload.name, message: insErr.message })
        continue
      }
    }
    imported++
  }

  return { imported, skipped }
}
