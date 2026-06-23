import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import * as XLSX from 'xlsx'
import { supplierRowsFromCsvText, type SupplierImportColumn } from '../lib/csv.js'
import { allocateSupplierCode, syncSupplierSequence } from '../lib/numbers.js'
import { withOrgId } from '../lib/org-scope.js'

export type SupplierImportValidationError = {
  row: number
  field?: string
  message: string
}

export type SupplierImportSkip = {
  row: number
  name: string
  message: string
}

export type SupplierImportResult = {
  imported: number
  skipped: SupplierImportSkip[]
  errors?: SupplierImportValidationError[]
}

type ParsedSupplierRow = Record<SupplierImportColumn, string>

const __dirname = dirname(fileURLToPath(import.meta.url))
const SAMPLE_CSV_PATH = join(__dirname, '../assets/Import_suppliers_format.csv')

export function getSupplierImportSampleCsv(): string {
  return readFileSync(SAMPLE_CSV_PATH, 'utf8')
}

function normalizeOptional(value: string | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function normalizeSupplierType(value: string): 'domestic' | 'international' | null {
  const v = value.trim().toLowerCase()
  if (v === 'domestic') return 'domestic'
  if (v === 'international') return 'international'
  return null
}

function parseItemSkus(raw: string): string[] {
  if (!raw.trim()) return []
  return raw
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function hasAnyContactData(row: ParsedSupplierRow): boolean {
  return Boolean(
    row.contact_name?.trim() ||
      row.contact_designation?.trim() ||
      row.contact_phone?.trim() ||
      row.contact_email?.trim(),
  )
}

function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

export function parseSupplierImportBuffer(buffer: Buffer, fileName: string): ParsedSupplierRow[] {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
    const workbook = XLSX.read(buffer, { type: 'buffer' })
    const sheetName = workbook.SheetNames[0]
    if (!sheetName) return []
    const sheet = workbook.Sheets[sheetName]
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false })
    return supplierRowsFromCsvText(csv)
  }
  return supplierRowsFromCsvText(buffer.toString('utf8'))
}

export function validateSupplierImportRows(
  rows: ParsedSupplierRow[],
): SupplierImportValidationError[] {
  const errors: SupplierImportValidationError[] = []
  const seenNames = new Map<string, number>()
  const seenGst = new Map<string, number>()
  const seenPan = new Map<string, number>()

  rows.forEach((row, index) => {
    const rowNum = index + 1
    const name = row.name?.trim() ?? ''
    const address = row.address?.trim() ?? ''
    const supplierTypeRaw = row.supplier_type?.trim() ?? ''
    const supplierType = normalizeSupplierType(supplierTypeRaw)

    if (!name) {
      errors.push({ row: rowNum, field: 'name', message: 'Name is required' })
    }
    if (!address) {
      errors.push({ row: rowNum, field: 'address', message: 'Address is required' })
    }
    if (!supplierTypeRaw) {
      errors.push({ row: rowNum, field: 'supplier_type', message: 'Supplier Type is required' })
    } else if (!supplierType) {
      errors.push({
        row: rowNum,
        field: 'supplier_type',
        message: 'Supplier Type must be "Domestic" or "International"',
      })
    }

    if (supplierType === 'domestic') {
      if (!row.gst_number?.trim()) {
        errors.push({
          row: rowNum,
          field: 'gst_number',
          message: 'GST Number is required for Domestic suppliers',
        })
      }
      if (!row.gst_name?.trim()) {
        errors.push({
          row: rowNum,
          field: 'gst_name',
          message: 'GST Name is required for Domestic suppliers',
        })
      }
      if (!row.gst_address?.trim()) {
        errors.push({
          row: rowNum,
          field: 'gst_address',
          message: 'GST Address is required for Domestic suppliers',
        })
      }
    }

    if (supplierType === 'international' && !row.supplier_country?.trim()) {
      errors.push({
        row: rowNum,
        field: 'supplier_country',
        message: 'Supplier Country is required for International suppliers',
      })
    }

    const email = row.contact_email?.trim()
    if (email && !isValidEmail(email)) {
      errors.push({ row: rowNum, field: 'contact_email', message: 'Invalid email address' })
    }

    if (hasAnyContactData(row)) {
      if (!row.contact_name?.trim()) {
        errors.push({
          row: rowNum,
          field: 'contact_name',
          message: 'Contact name is required when other contact fields are provided',
        })
      }
      if (!row.contact_designation?.trim()) {
        errors.push({
          row: rowNum,
          field: 'contact_designation',
          message: 'Contact designation is required when other contact fields are provided',
        })
      }
    }

    if (name) {
      const key = name.toLowerCase()
      if (seenNames.has(key)) {
        errors.push({
          row: rowNum,
          field: 'name',
          message: `Duplicate supplier name in file (also on row ${seenNames.get(key)})`,
        })
      } else {
        seenNames.set(key, rowNum)
      }
    }

    const gst = row.gst_number?.trim()
    if (gst) {
      const key = gst.toLowerCase()
      if (seenGst.has(key)) {
        errors.push({
          row: rowNum,
          field: 'gst_number',
          message: `Duplicate GST Number in file (also on row ${seenGst.get(key)})`,
        })
      } else {
        seenGst.set(key, rowNum)
      }
    }

    const pan = row.pan?.trim()
    if (pan) {
      const key = pan.toLowerCase()
      if (seenPan.has(key)) {
        errors.push({
          row: rowNum,
          field: 'pan',
          message: `Duplicate PAN in file (also on row ${seenPan.get(key)})`,
        })
      } else {
        seenPan.set(key, rowNum)
      }
    }
  })

  return errors
}

async function resolveItemIds(
  supabase: SupabaseClient,
  organizationId: string,
  rows: ParsedSupplierRow[],
): Promise<{ itemIdBySku: Map<string, string>; errors: SupplierImportValidationError[] }> {
  const skus = new Set<string>()
  for (const row of rows) {
    for (const sku of parseItemSkus(row.item_skus ?? '')) {
      skus.add(sku)
    }
  }

  const itemIdBySku = new Map<string, string>()
  const errors: SupplierImportValidationError[] = []

  if (skus.size === 0) return { itemIdBySku, errors }

  const { data, error } = await supabase.from('items').select('id, sku').eq('organization_id', organizationId).in('sku', [...skus])
  if (error) throw new Error(error.message)

  for (const item of data ?? []) {
    if (item.sku) itemIdBySku.set(item.sku.trim(), item.id)
  }

  rows.forEach((row, index) => {
    const rowNum = index + 1
    for (const sku of parseItemSkus(row.item_skus ?? '')) {
      if (!itemIdBySku.has(sku)) {
        errors.push({
          row: rowNum,
          field: 'item_skus',
          message: `Unknown item SKU: ${sku}`,
        })
      }
    }
  })

  return { itemIdBySku, errors }
}

function isUniqueViolation(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false
  return error.code === '23505' || /duplicate key|unique constraint/i.test(error.message ?? '')
}

function uniqueConstraintName(error: { message?: string } | null): string | null {
  const msg = error?.message ?? ''
  const match = /unique constraint "([^"]+)"/i.exec(msg)
  return match?.[1] ?? null
}

function isGstNumberConflict(error: { message?: string } | null): boolean {
  const name = uniqueConstraintName(error)
  return name === 'uq_suppliers_gst_number' || /gst_number/i.test(error?.message ?? '')
}

export async function importSuppliersFromRows(supabase: SupabaseClient, organizationId: string, rows: ParsedSupplierRow[],
): Promise<SupplierImportResult> {
  const validationErrors = validateSupplierImportRows(rows)
  if (validationErrors.length > 0) {
    return { imported: 0, skipped: [], errors: validationErrors }
  }

  const { itemIdBySku, errors: skuErrors } = await resolveItemIds(supabase, organizationId, rows)
  if (skuErrors.length > 0) {
    return { imported: 0, skipped: [], errors: skuErrors }
  }

  await syncSupplierSequence(supabase, organizationId)

  const skipped: SupplierImportSkip[] = []
  let imported = 0

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    const rowNum = index + 1
    const name = row.name.trim()
    const supplierType = normalizeSupplierType(row.supplier_type)!

    const supplierId = crypto.randomUUID()
    let inserted = false

    for (let codeAttempt = 0; codeAttempt < 5; codeAttempt++) {
      let code: string
      try {
        code = await allocateSupplierCode(supabase, organizationId)
      } catch (e) {
        throw new Error(e instanceof Error ? e.message : 'Failed to generate supplier code')
      }

      const insertRow = {
        id: supplierId,
        supplier_code: code,
        name: name.trim(),
        address: row.address.trim(),
        supplier_type: supplierType,
        gst_number: normalizeOptional(row.gst_number),
        gst_name: normalizeOptional(row.gst_name),
        gst_address: normalizeOptional(row.gst_address),
        pan: normalizeOptional(row.pan),
        supplier_country: normalizeOptional(row.supplier_country),
        tax_identification_number: normalizeOptional(row.tax_identification_number),
        bank_name_on_account: normalizeOptional(row.bank_name_on_account),
        bank_name: normalizeOptional(row.bank_name),
        bank_branch: normalizeOptional(row.bank_branch),
        bank_account_number: normalizeOptional(row.bank_account_number),
        ifsc_code: normalizeOptional(row.ifsc_code),
        billing_address: row.address.trim(),
        country: normalizeOptional(row.supplier_country),
        contact_person: normalizeOptional(row.contact_name),
      }

      const { error: supplierErr } = await supabase.from('suppliers').insert(withOrgId(organizationId, insertRow))
      if (!supplierErr) {
        inserted = true
        break
      }

      if (uniqueConstraintName(supplierErr) === 'uq_suppliers_supplier_code') {
        await syncSupplierSequence(supabase, organizationId)
        continue
      }

      if (isUniqueViolation(supplierErr) && isGstNumberConflict(supplierErr)) {
        skipped.push({
          row: rowNum,
          name,
          message: 'GST Number already exists for another supplier',
        })
        break
      }

      if (isUniqueViolation(supplierErr)) {
        skipped.push({
          row: rowNum,
          name,
          message: supplierErr.message || 'A unique field value already exists',
        })
        break
      }

      throw new Error(supplierErr.message)
    }

    if (!inserted) {
      if (!skipped.some((s) => s.row === rowNum)) {
        skipped.push({
          row: rowNum,
          name,
          message: 'Could not assign a unique supplier code',
        })
      }
      continue
    }

    if (hasAnyContactData(row)) {
      const { error: contactErr } = await supabase.from('supplier_contacts').insert(
        withOrgId(organizationId, {
          supplier_id: supplierId,
          name: row.contact_name.trim(),
          designation: row.contact_designation.trim(),
          phone: normalizeOptional(row.contact_phone),
          email: normalizeOptional(row.contact_email),
          is_primary: true,
        }),
      )
      if (contactErr) {
        await supabase.from('suppliers').delete().eq('organization_id', organizationId).eq('id', supplierId)
        if (isUniqueViolation(contactErr)) {
          skipped.push({ row: rowNum, name, message: contactErr.message })
          continue
        }
        throw new Error(contactErr.message)
      }
    }

    const itemIds = parseItemSkus(row.item_skus ?? '')
      .map((sku) => itemIdBySku.get(sku))
      .filter((id): id is string => Boolean(id))

    if (itemIds.length > 0) {
      const { error: itemErr } = await supabase.from('supplier_items').insert(
        itemIds.map((itemId) =>
          withOrgId(organizationId, {
            supplier_id: supplierId,
            item_id: itemId,
          }),
        ),
      )
      if (itemErr) {
        await supabase.from('supplier_contacts').delete().eq('organization_id', organizationId).eq('supplier_id', supplierId)
        await supabase.from('suppliers').delete().eq('organization_id', organizationId).eq('id', supplierId)
        if (isUniqueViolation(itemErr)) {
          skipped.push({ row: rowNum, name, message: itemErr.message })
          continue
        }
        throw new Error(itemErr.message)
      }
    }

    imported++
  }

  return { imported, skipped }
}

export function formatSupplierImportErrors(errors: SupplierImportValidationError[]): string {
  return errors
    .map((e) => {
      const loc = e.field ? `Row ${e.row} (${e.field})` : `Row ${e.row}`
      return `${loc}: ${e.message}`
    })
    .join('\n')
}

export function formatSupplierImportSkips(skipped: SupplierImportSkip[]): string {
  return skipped
    .map((s) => `Row ${s.row} (${s.name}): ${s.message}`)
    .join('\n')
}
