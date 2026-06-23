import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import * as XLSX from 'xlsx'
import { customerRowsFromCsvText, type CustomerImportColumn } from '../lib/csv.js'
import { withOrgId } from '../lib/org-scope.js'

export type CustomerImportValidationError = {
  row: number
  field?: string
  message: string
}

export type CustomerImportSkip = {
  row: number
  name: string
  message: string
}

export type CustomerImportResult = {
  imported: number
  skipped: CustomerImportSkip[]
  errors?: CustomerImportValidationError[]
}

export type CustomerType =
  | 'oem'
  | 'oe'
  | 'distributor'
  | 'export'
  | 'ecommerce'
  | 'retail'

export type EcommercePlatform = 'amazon' | 'flipkart' | 'direct'

type ParsedCustomerRow = Record<CustomerImportColumn, string>

const __dirname = dirname(fileURLToPath(import.meta.url))
const SAMPLE_CSV_PATH = join(__dirname, '../assets/Import_customers_format.csv')

const CUSTOMER_TYPE_LABELS: Record<string, CustomerType> = {
  oem: 'oem',
  oe: 'oe',
  export: 'export',
  distributor: 'distributor',
  ecomm: 'ecommerce',
  ecommerce: 'ecommerce',
  'e-commerce': 'ecommerce',
  retail: 'retail',
}

const ECOMMERCE_PLATFORM_LABELS: Record<string, EcommercePlatform> = {
  amazon: 'amazon',
  flipkart: 'flipkart',
  direct: 'direct',
}

export function getCustomerImportSampleCsv(): string {
  return readFileSync(SAMPLE_CSV_PATH, 'utf8')
}

function normalizeOptional(value: string | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

export function normalizeCustomerType(value: string): CustomerType | null {
  const key = value.trim().toLowerCase().replace(/\s+/g, '')
  return CUSTOMER_TYPE_LABELS[key] ?? null
}

export function normalizeEcommercePlatform(value: string): EcommercePlatform | null {
  const key = value.trim().toLowerCase()
  return ECOMMERCE_PLATFORM_LABELS[key] ?? null
}

function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

export function parseCustomerImportBuffer(buffer: Buffer, fileName: string): ParsedCustomerRow[] {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
    const workbook = XLSX.read(buffer, { type: 'buffer' })
    const sheetName = workbook.SheetNames[0]
    if (!sheetName) return []
    const sheet = workbook.Sheets[sheetName]
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false })
    return customerRowsFromCsvText(csv)
  }
  return customerRowsFromCsvText(buffer.toString('utf8'))
}

export function validateCustomerImportRows(
  rows: ParsedCustomerRow[],
): CustomerImportValidationError[] {
  const errors: CustomerImportValidationError[] = []
  const seenNames = new Map<string, number>()
  const seenGst = new Map<string, number>()

  rows.forEach((row, index) => {
    const rowNum = index + 1
    const name = row.name?.trim() ?? ''
    const customerTypeRaw = row.customer_type?.trim() ?? ''
    const customerType = normalizeCustomerType(customerTypeRaw)

    if (!name) {
      errors.push({ row: rowNum, field: 'name', message: 'Name is required' })
    }
    if (!customerTypeRaw) {
      errors.push({ row: rowNum, field: 'customer_type', message: 'Customer Type is required' })
    } else if (!customerType) {
      errors.push({
        row: rowNum,
        field: 'customer_type',
        message:
          'Customer Type must be one of: OEM, OE, Export, Distributor, EComm, Retail',
      })
    }

    if (!row.billing_address?.trim()) {
      errors.push({
        row: rowNum,
        field: 'billing_address',
        message: 'Billing Address is required',
      })
    }
    if (!row.shipping_address?.trim()) {
      errors.push({
        row: rowNum,
        field: 'shipping_address',
        message: 'Shipping Address is required',
      })
    }

    if (customerType === 'distributor' && !row.gst_number?.trim()) {
      errors.push({
        row: rowNum,
        field: 'gst_number',
        message: 'GSTIN is required for Distributor customers',
      })
    }

    if (customerType === 'ecommerce') {
      const platformRaw = row.ecommerce_platform?.trim() ?? ''
      if (!platformRaw) {
        errors.push({
          row: rowNum,
          field: 'ecommerce_platform',
          message: 'E-commerce Platform is required for EComm customers',
        })
      } else if (!normalizeEcommercePlatform(platformRaw)) {
        errors.push({
          row: rowNum,
          field: 'ecommerce_platform',
          message: 'E-commerce Platform must be Amazon, Flipkart, or Direct',
        })
      }
    }

    const email = row.email?.trim()
    if (email && !isValidEmail(email)) {
      errors.push({ row: rowNum, field: 'email', message: 'Invalid email address' })
    }

    if (name) {
      const key = name.toLowerCase()
      if (seenNames.has(key)) {
        errors.push({
          row: rowNum,
          field: 'name',
          message: `Duplicate customer name in file (also on row ${seenNames.get(key)})`,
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
          message: `Duplicate GSTIN in file (also on row ${seenGst.get(key)})`,
        })
      } else {
        seenGst.set(key, rowNum)
      }
    }
  })

  return errors
}

export function mapCustomerImportRowToInsert(
  row: ParsedCustomerRow,
  customerType: CustomerType,
): Record<string, unknown> {
  const platform = normalizeEcommercePlatform(row.ecommerce_platform ?? '')

  return {
    name: row.name.trim(),
    customer_type: customerType,
    ecommerce_platform: customerType === 'ecommerce' ? platform : null,
    gst_number: normalizeOptional(row.gst_number),
    billing_address: row.billing_address.trim(),
    shipping_address: row.shipping_address.trim(),
    contact_person: normalizeOptional(row.contact_person),
    phone: normalizeOptional(row.phone),
    email: normalizeOptional(row.email),
    payment_terms: normalizeOptional(row.payment_terms),
  }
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
  return name === 'uq_customers_gst_number' || /gst_number/i.test(error?.message ?? '')
}

export async function importCustomersFromRows(supabase: SupabaseClient, organizationId: string, rows: ParsedCustomerRow[],
): Promise<CustomerImportResult> {
  const validationErrors = validateCustomerImportRows(rows)
  if (validationErrors.length > 0) {
    return { imported: 0, skipped: [], errors: validationErrors }
  }

  const skipped: CustomerImportSkip[] = []
  let imported = 0

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    const rowNum = index + 1
    const name = row.name.trim()
    const customerType = normalizeCustomerType(row.customer_type)!

    const insertRow = mapCustomerImportRowToInsert(row, customerType)
    const { error } = await supabase.from('customers').insert(withOrgId(organizationId, insertRow))

    if (!error) {
      imported++
      continue
    }

    if (isUniqueViolation(error) && isGstNumberConflict(error)) {
      skipped.push({
        row: rowNum,
        name,
        message: 'GSTIN already exists for another customer',
      })
      continue
    }

    if (isUniqueViolation(error)) {
      skipped.push({
        row: rowNum,
        name,
        message: error.message || 'A unique field value already exists',
      })
      continue
    }

    throw new Error(error.message)
  }

  return { imported, skipped }
}

export function formatCustomerImportErrors(errors: CustomerImportValidationError[]): string {
  return errors
    .map((e) => {
      const loc = e.field ? `Row ${e.row} (${e.field})` : `Row ${e.row}`
      return `${loc}: ${e.message}`
    })
    .join('\n')
}

export function formatCustomerImportSkips(skipped: CustomerImportSkip[]): string {
  return skipped
    .map((s) => `Row ${s.row} (${s.name}): ${s.message}`)
    .join('\n')
}
