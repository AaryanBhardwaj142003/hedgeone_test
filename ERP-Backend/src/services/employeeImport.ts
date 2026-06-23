import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SupabaseClient } from '@supabase/supabase-js'
import * as XLSX from 'xlsx'

import {
  ALLOWED_EMPLOYEE_DEPARTMENTS,
  employeeRowsFromCsvText,
  isAllowedEmployeeDepartment,
  type EmployeeImportColumn,
} from '../lib/csv.js'
import { withOrgId } from '../lib/org-scope.js'

export type EmployeeImportValidationError = {
  row: number
  field?: string
  message: string
}

export type EmployeeImportSkip = {
  row: number
  name: string
  message: string
}

export type EmployeeImportResult = {
  imported: number
  skipped: EmployeeImportSkip[]
  errors?: EmployeeImportValidationError[]
}

type ParsedEmployeeRow = Record<EmployeeImportColumn, string>

const __dirname = dirname(fileURLToPath(import.meta.url))
const SAMPLE_CSV_PATH = join(__dirname, '../assets/Import_employees_format.csv')

export function getEmployeeImportSampleCsv(): string {
  return readFileSync(SAMPLE_CSV_PATH, 'utf8')
}

function normalizeOptional(value: string | undefined): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}

function parsePhoneNumbers(raw: string): string[] {
  if (!raw.trim()) return []
  return raw
    .split(/[,;]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

function parseSalary(value: string): number | null {
  const n = Number(value.replace(/,/g, '').trim())
  return Number.isFinite(n) && n > 0 ? n : null
}

function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

/** Parse dates from YYYY-MM-DD, DD/MM/YYYY, or DD/MM/YY (sample format). Returns ISO date or null. */
export function parseImportDate(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed) return null

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const d = new Date(`${trimmed}T00:00:00`)
    return Number.isNaN(d.getTime()) ? null : trimmed
  }

  const slashMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(trimmed)
  if (slashMatch) {
    const day = Number(slashMatch[1])
    const month = Number(slashMatch[2])
    let year = Number(slashMatch[3])
    if (slashMatch[3].length === 2) {
      year = year <= 30 ? 2000 + year : 1900 + year
    }
    if (month < 1 || month > 12 || day < 1 || day > 31) return null
    const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    const d = new Date(`${iso}T00:00:00`)
    return Number.isNaN(d.getTime()) ? null : iso
  }

  return null
}

function parseAccountHolderDifferent(raw: string | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase()
  if (!v) return false
  return v === 'yes' || v === 'y' || v === 'true' || v === '1'
}

export function parseEmployeeImportBuffer(buffer: Buffer, fileName: string): ParsedEmployeeRow[] {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
    const workbook = XLSX.read(buffer, { type: 'buffer' })
    const sheetName = workbook.SheetNames[0]
    if (!sheetName) return []
    const sheet = workbook.Sheets[sheetName]
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false })
    return employeeRowsFromCsvText(csv)
  }
  return employeeRowsFromCsvText(buffer.toString('utf8'))
}

export function validateEmployeeImportRows(
  rows: ParsedEmployeeRow[],
): EmployeeImportValidationError[] {
  const errors: EmployeeImportValidationError[] = []
  const seenNames = new Map<string, number>()

  rows.forEach((row, index) => {
    const rowNum = index + 1
    const name = row.full_name?.trim() ?? ''

    if (!name) {
      errors.push({ row: rowNum, field: 'full_name', message: 'Full Name is required' })
    }

    const dob = row.date_of_birth?.trim() ?? ''
    if (dob && !parseImportDate(dob)) {
      errors.push({
        row: rowNum,
        field: 'date_of_birth',
        message: 'Date Of Birth must be DD/MM/YY, DD/MM/YYYY, or YYYY-MM-DD',
      })
    }

    if (!row.position?.trim()) {
      errors.push({ row: rowNum, field: 'position', message: 'Position is required' })
    }

    const department = row.department?.trim() ?? ''
    if (!department) {
      errors.push({ row: rowNum, field: 'department', message: 'Department is required' })
    } else if (!isAllowedEmployeeDepartment(department)) {
      errors.push({
        row: rowNum,
        field: 'department',
        message: `Department must be one of: ${ALLOWED_EMPLOYEE_DEPARTMENTS.join(', ')}`,
      })
    }

    const hireDateRaw = row.date_of_hire?.trim() ?? ''
    if (hireDateRaw && !parseImportDate(hireDateRaw)) {
      errors.push({
        row: rowNum,
        field: 'date_of_hire',
        message: 'Date of Hire must be DD/MM/YY, DD/MM/YYYY, or YYYY-MM-DD',
      })
    }

    const ctc = parseSalary(row.salary_ctc ?? '')
    if (ctc == null) {
      errors.push({
        row: rowNum,
        field: 'salary_ctc',
        message: 'Salary CTC is required and must be a positive number',
      })
    }

    const inHand = parseSalary(row.salary_in_hand ?? '')
    if (inHand == null) {
      errors.push({
        row: rowNum,
        field: 'salary_in_hand',
        message: 'Salary In Hand is required and must be a positive number',
      })
    } else if (ctc != null && inHand >= ctc) {
      errors.push({
        row: rowNum,
        field: 'salary_in_hand',
        message: 'Salary In Hand must be less than Salary CTC',
      })
    }

    const email = row.email?.trim()
    if (email && !isValidEmail(email)) {
      errors.push({ row: rowNum, field: 'email', message: 'Invalid email address' })
    }

    if (!row.account_holder_name?.trim()) {
      errors.push({
        row: rowNum,
        field: 'account_holder_name',
        message: 'Account holder name is required',
      })
    }
    if (!row.ifsc_code?.trim()) {
      errors.push({ row: rowNum, field: 'ifsc_code', message: 'IFSC code is required' })
    }
    if (!row.account_number?.trim()) {
      errors.push({
        row: rowNum,
        field: 'account_number',
        message: 'Account number is required',
      })
    }

    if (name) {
      const key = name.toLowerCase()
      if (seenNames.has(key)) {
        errors.push({
          row: rowNum,
          field: 'full_name',
          message: `Duplicate employee name in file (also on row ${seenNames.get(key)})`,
        })
      } else {
        seenNames.set(key, rowNum)
      }
    }
  })

  return errors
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

export async function importEmployeesFromRows(supabase: SupabaseClient, organizationId: string, rows: ParsedEmployeeRow[],
): Promise<EmployeeImportResult> {
  const validationErrors = validateEmployeeImportRows(rows)
  if (validationErrors.length > 0) {
    return { imported: 0, skipped: [], errors: validationErrors }
  }

  const skipped: EmployeeImportSkip[] = []
  let imported = 0

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    const rowNum = index + 1
    const name = row.full_name.trim()
    const ctc = parseSalary(row.salary_ctc)!
    const inHand = parseSalary(row.salary_in_hand)!
    const employeeId = crypto.randomUUID()

    const dobParsed = parseImportDate(row.date_of_birth ?? '')
    const hireParsed =
      parseImportDate(row.date_of_hire ?? '') ?? new Date().toISOString().slice(0, 10)

    const { error: employeeErr } = await supabase.from('employees').insert(
      withOrgId(organizationId, {
        id: employeeId,
        full_name: name,
        date_of_birth: dobParsed,
        position: row.position.trim(),
        department: row.department.trim(),
        date_of_hire: hireParsed,
        salary_ctc: ctc,
        salary_in_hand: inHand,
        salary: ctc,
        status: 'active_employee',
      }),
    )

    if (employeeErr) {
      if (isUniqueViolation(employeeErr)) {
        const constraint = uniqueConstraintName(employeeErr)
        skipped.push({
          row: rowNum,
          name,
          message:
            constraint === 'employees_employee_code_key' ||
            /employee_code/i.test(employeeErr.message ?? '')
              ? 'Employee code already exists'
              : employeeErr.message || 'A unique field value already exists',
        })
        continue
      }
      throw new Error(employeeErr.message)
    }

    const { error: contactErr } = await supabase.from('employee_contacts').insert(
      withOrgId(organizationId, {
        employee_id: employeeId,
        address: row.address?.trim() ?? '',
        phone_numbers: parsePhoneNumbers(row.phone_numbers ?? ''),
        email: normalizeOptional(row.email),
      }),
    )

    if (contactErr) {
      await supabase.from('employees').delete().eq('organization_id', organizationId).eq('id', employeeId)
      if (isUniqueViolation(contactErr)) {
        skipped.push({ row: rowNum, name, message: contactErr.message })
        continue
      }
      throw new Error(contactErr.message)
    }

    const { error: bankErr } = await supabase.from('employee_bank_details').insert(
      withOrgId(organizationId, {
        employee_id: employeeId,
        account_holder_name: row.account_holder_name.trim(),
        bank_name: row.bank_name?.trim() ?? '',
        bank_branch: row.bank_branch?.trim() ?? '',
        ifsc_code: row.ifsc_code.trim(),
        account_number: row.account_number.trim(),
        is_account_holder_different: parseAccountHolderDifferent(row.is_account_holder_different),
      }),
    )

    if (bankErr) {
      await supabase.from('employee_contacts').delete().eq('organization_id', organizationId).eq('employee_id', employeeId)
      await supabase.from('employees').delete().eq('organization_id', organizationId).eq('id', employeeId)
      if (isUniqueViolation(bankErr)) {
        skipped.push({ row: rowNum, name, message: bankErr.message })
        continue
      }
      throw new Error(bankErr.message)
    }

    imported++
  }

  return { imported, skipped }
}

export function formatEmployeeImportErrors(errors: EmployeeImportValidationError[]): string {
  return errors
    .map((e) => {
      const loc = e.field ? `Row ${e.row} (${e.field})` : `Row ${e.row}`
      return `${loc}: ${e.message}`
    })
    .join('\n')
}

export function formatEmployeeImportSkips(skipped: EmployeeImportSkip[]): string {
  return skipped
    .map((s) => `Row ${s.row} (${s.name}): ${s.message}`)
    .join('\n')
}
