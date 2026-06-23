export function escapeCsvCell(value: unknown): string {
  if (value == null) return ''
  const s = String(value)
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`
  }
  return s
}

export function rowsToCsv(headers: string[], rows: Record<string, unknown>[]): string {
  const lines = [headers.map(escapeCsvCell).join(',')]
  for (const row of rows) {
    lines.push(headers.map((h) => escapeCsvCell(row[h])).join(','))
  }
  return `${lines.join('\n')}\n`
}

/** Parse a single CSV line respecting quoted fields. */
export function parseCsvLine(line: string): string[] {
  const cells: string[] = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      cells.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  cells.push(current)
  return cells
}

/** Parse CSV text into rows of string cells. */
export function parseCsvText(text: string): string[][] {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const rows: string[][] = []
  let row: string[] = []
  let current = ''
  let inQuotes = false

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          current += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(current)
      current = ''
    } else if (ch === '\n') {
      row.push(current)
      current = ''
      if (row.some((c) => c.trim() !== '')) rows.push(row)
      row = []
    } else {
      current += ch
    }
  }
  row.push(current)
  if (row.some((c) => c.trim() !== '')) rows.push(row)
  return rows
}

function normalizeHeaderKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\*/g, '')
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_]/g, '')
}

const SUPPLIER_HEADER_ALIASES: Record<string, string> = {
  name: 'name',
  address: 'address',
  supplier_type: 'supplier_type',
  suppliertype: 'supplier_type',
  if_supplier_type_domestic_else_leave_blank: 'gst_number',
  ifsuppliertypedomesticelseleaveblank: 'gst_number',
  gst_number: 'gst_number',
  gst_no: 'gst_number',
  gstname: 'gst_name',
  gst_name: 'gst_name',
  gstaddress: 'gst_address',
  gst_address: 'gst_address',
  pan_no: 'pan',
  pan: 'pan',
  supplier_country: 'supplier_country',
  tax_id: 'tax_identification_number',
  tax_identification_number: 'tax_identification_number',
  bank_name_on_account: 'bank_name_on_account',
  bank_name: 'bank_name',
  bank_branch: 'bank_branch',
  bank_account_number: 'bank_account_number',
  ifsc_code: 'ifsc_code',
  contact_name: 'contact_name',
  contact_designation: 'contact_designation',
  contact_phone: 'contact_phone',
  contact_email: 'contact_email',
  item_skus: 'item_skus',
  supplier_code: 'supplier_code',
}

export function mapSupplierHeader(raw: string): string | null {
  const key = normalizeHeaderKey(raw)
  if (!key) return null
  return SUPPLIER_HEADER_ALIASES[key] ?? (key in SUPPLIER_HEADER_ALIASES ? SUPPLIER_HEADER_ALIASES[key] : null)
}

export type SupplierImportColumn =
  | 'name'
  | 'address'
  | 'supplier_type'
  | 'gst_number'
  | 'gst_name'
  | 'gst_address'
  | 'pan'
  | 'supplier_country'
  | 'tax_identification_number'
  | 'bank_name_on_account'
  | 'bank_name'
  | 'bank_branch'
  | 'bank_account_number'
  | 'ifsc_code'
  | 'contact_name'
  | 'contact_designation'
  | 'contact_phone'
  | 'contact_email'
  | 'item_skus'
  | 'supplier_code'

const IMPORT_FORMAT_COLUMNS: SupplierImportColumn[] = [
  'name',
  'address',
  'supplier_type',
  'gst_number',
  'gst_name',
  'gst_address',
  'pan',
  'supplier_country',
  'tax_identification_number',
  'bank_name_on_account',
  'bank_name',
  'bank_branch',
  'bank_account_number',
  'ifsc_code',
  'contact_name',
  'contact_designation',
  'contact_phone',
  'contact_email',
  'item_skus',
]

function isGroupedImportFormat(rows: string[][]): boolean {
  if (rows.length < 2) return false
  const firstRowJoined = rows[0].join(' ').toLowerCase()
  const secondRowJoined = rows[1].join(' ').toLowerCase()
  return (
    firstRowJoined.includes('gst number') &&
    (secondRowJoined.includes('name*') || secondRowJoined.startsWith('name'))
  )
}

export function supplierRowsFromCsvText(text: string): Array<Record<SupplierImportColumn, string>> {
  const matrix = parseCsvText(text)
  if (matrix.length === 0) return []

  let headerRowIndex = 0
  let dataStartIndex = 1

  const groupedFormat = isGroupedImportFormat(matrix)
  if (groupedFormat) {
    headerRowIndex = 1
    dataStartIndex = 2
  }

  const headerCells = matrix[headerRowIndex] ?? []
  const columnKeys: (SupplierImportColumn | null)[] = headerCells.map((cell) => {
    const mapped = mapSupplierHeader(cell)
    if (mapped) return mapped as SupplierImportColumn
    return null
  })

  const usePositional =
    groupedFormat ||
    (columnKeys.filter(Boolean).length < 3 &&
      (headerCells[0]?.toLowerCase().includes('name') || headerCells[0]?.toLowerCase().includes('name*')))

  const records: Array<Record<SupplierImportColumn, string>> = []

  for (let r = dataStartIndex; r < matrix.length; r++) {
    const cells = matrix[r]
    if (cells.every((c) => !c.trim())) continue

    const record = {} as Record<SupplierImportColumn, string>
    if (usePositional) {
      IMPORT_FORMAT_COLUMNS.forEach((col, idx) => {
        record[col] = (cells[idx] ?? '').trim()
      })
    } else {
      for (let c = 0; c < cells.length; c++) {
        const key = columnKeys[c]
        if (!key) continue
        record[key] = (cells[c] ?? '').trim()
      }
    }
    records.push(record)
  }

  return records
}

const CUSTOMER_HEADER_ALIASES: Record<string, string> = {
  name: 'name',
  customer_type: 'customer_type',
  customertype: 'customer_type',
  ecommerce_platform: 'ecommerce_platform',
  ecommerceplatform: 'ecommerce_platform',
  gstin: 'gst_number',
  gst_number: 'gst_number',
  billing_address: 'billing_address',
  billingaddress: 'billing_address',
  shipping_address: 'shipping_address',
  shippingaddress: 'shipping_address',
  contact_person: 'contact_person',
  contactperson: 'contact_person',
  phone: 'phone',
  email: 'email',
  terms: 'payment_terms',
  payment_terms: 'payment_terms',
}

export function mapCustomerHeader(raw: string): string | null {
  const key = normalizeHeaderKey(raw)
  if (!key) return null
  return CUSTOMER_HEADER_ALIASES[key] ?? null
}

export type CustomerImportColumn =
  | 'name'
  | 'customer_type'
  | 'ecommerce_platform'
  | 'gst_number'
  | 'billing_address'
  | 'shipping_address'
  | 'contact_person'
  | 'phone'
  | 'email'
  | 'payment_terms'

const CUSTOMER_IMPORT_FORMAT_COLUMNS: CustomerImportColumn[] = [
  'name',
  'customer_type',
  'ecommerce_platform',
  'gst_number',
  'billing_address',
  'shipping_address',
  'contact_person',
  'phone',
  'email',
  'payment_terms',
]

function isGroupedCustomerImportFormat(rows: string[][]): boolean {
  if (rows.length < 2) return false
  const firstRowJoined = rows[0].join(' ').toLowerCase()
  const secondRowJoined = rows[1].join(' ').toLowerCase()
  return (
    firstRowJoined.includes('e-commerce') ||
    firstRowJoined.includes('ecommerce') ||
    (secondRowJoined.includes('name*') && secondRowJoined.includes('customer type'))
  )
}

export function customerRowsFromCsvText(text: string): Array<Record<CustomerImportColumn, string>> {
  const matrix = parseCsvText(text)
  if (matrix.length === 0) return []

  let headerRowIndex = 0
  let dataStartIndex = 1

  const groupedFormat = isGroupedCustomerImportFormat(matrix)
  if (groupedFormat) {
    headerRowIndex = 1
    dataStartIndex = 2
  }

  const headerCells = matrix[headerRowIndex] ?? []
  const columnKeys: (CustomerImportColumn | null)[] = headerCells.map((cell) => {
    const mapped = mapCustomerHeader(cell)
    if (mapped) return mapped as CustomerImportColumn
    return null
  })

  const usePositional =
    groupedFormat ||
    (columnKeys.filter(Boolean).length < 3 &&
      (headerCells[0]?.toLowerCase().includes('name') || headerCells[0]?.toLowerCase().includes('name*')))

  const records: Array<Record<CustomerImportColumn, string>> = []

  for (let r = dataStartIndex; r < matrix.length; r++) {
    const cells = matrix[r]
    if (cells.every((c) => !c.trim())) continue

    const record = {} as Record<CustomerImportColumn, string>
    if (usePositional) {
      CUSTOMER_IMPORT_FORMAT_COLUMNS.forEach((col, idx) => {
        record[col] = (cells[idx] ?? '').trim()
      })
    } else {
      for (let c = 0; c < cells.length; c++) {
        const key = columnKeys[c]
        if (!key) continue
        record[key] = (cells[c] ?? '').trim()
      }
    }
    records.push(record)
  }

  return records
}

const EMPLOYEE_DEPARTMENTS = [
  'Sales',
  'Production',
  'Quality',
  'Store',
  'Dispatch',
  'Accounts',
  'Impex',
  'General Staff',
  'Human Resources',
  'Management',
] as const

export const ALLOWED_EMPLOYEE_DEPARTMENTS: readonly string[] = EMPLOYEE_DEPARTMENTS

const EMPLOYEE_HEADER_ALIASES: Record<string, string> = {
  full_name: 'full_name',
  fullname: 'full_name',
  name: 'full_name',
  date_of_birth: 'date_of_birth',
  dateofbirth: 'date_of_birth',
  dob: 'date_of_birth',
  position: 'position',
  department: 'department',
  date_of_hire: 'date_of_hire',
  dateofhire: 'date_of_hire',
  hire_date: 'date_of_hire',
  salary_ctc: 'salary_ctc',
  salaryctc: 'salary_ctc',
  ctc: 'salary_ctc',
  salary_in_hand: 'salary_in_hand',
  salaryinhand: 'salary_in_hand',
  in_hand_salary: 'salary_in_hand',
  address: 'address',
  phone_numbers: 'phone_numbers',
  phonenumbers: 'phone_numbers',
  phone: 'phone_numbers',
  email: 'email',
  account_holder_name: 'account_holder_name',
  accountholdername: 'account_holder_name',
  bank_name: 'bank_name',
  bankname: 'bank_name',
  bank_branch: 'bank_branch',
  bankbranch: 'bank_branch',
  ifsc_code: 'ifsc_code',
  ifsccode: 'ifsc_code',
  account_number: 'account_number',
  accountnumber: 'account_number',
  is_account_holder_different: 'is_account_holder_different',
  employee_code: 'employee_code',
}

export function mapEmployeeHeader(raw: string): string | null {
  const key = normalizeHeaderKey(raw)
  if (!key) return null
  return EMPLOYEE_HEADER_ALIASES[key] ?? null
}

export type EmployeeImportColumn =
  | 'full_name'
  | 'date_of_birth'
  | 'position'
  | 'department'
  | 'date_of_hire'
  | 'salary_ctc'
  | 'salary_in_hand'
  | 'address'
  | 'phone_numbers'
  | 'email'
  | 'account_holder_name'
  | 'bank_name'
  | 'bank_branch'
  | 'ifsc_code'
  | 'account_number'
  | 'is_account_holder_different'
  | 'employee_code'

const EMPLOYEE_IMPORT_FORMAT_COLUMNS: EmployeeImportColumn[] = [
  'full_name',
  'date_of_birth',
  'position',
  'department',
  'date_of_hire',
  'salary_ctc',
  'salary_in_hand',
  'address',
  'phone_numbers',
  'email',
  'account_holder_name',
  'bank_name',
  'bank_branch',
  'ifsc_code',
  'account_number',
]

function isGroupedEmployeeImportFormat(rows: string[][]): boolean {
  if (rows.length < 2) return false
  const firstRowJoined = rows[0].join(' ').toLowerCase()
  const secondRowJoined = rows[1].join(' ').toLowerCase()
  return (
    firstRowJoined.includes('personal') &&
    (secondRowJoined.includes('full name') ||
      secondRowJoined.includes('full_name') ||
      secondRowJoined.includes('fullname'))
  )
}

export function employeeRowsFromCsvText(text: string): Array<Record<EmployeeImportColumn, string>> {
  const matrix = parseCsvText(text)
  if (matrix.length === 0) return []

  let headerRowIndex = 0
  let dataStartIndex = 1

  const groupedFormat = isGroupedEmployeeImportFormat(matrix)
  if (groupedFormat) {
    headerRowIndex = 1
    dataStartIndex = 2
  }

  const headerCells = matrix[headerRowIndex] ?? []
  const columnKeys: (EmployeeImportColumn | null)[] = headerCells.map((cell) => {
    const mapped = mapEmployeeHeader(cell)
    if (mapped) return mapped as EmployeeImportColumn
    return null
  })

  const usePositional =
    groupedFormat ||
    (columnKeys.filter(Boolean).length < 3 &&
      (headerCells[0]?.toLowerCase().includes('full_name') ||
        headerCells[0]?.toLowerCase().includes('name')))

  const records: Array<Record<EmployeeImportColumn, string>> = []

  for (let r = dataStartIndex; r < matrix.length; r++) {
    const cells = matrix[r]
    if (cells.every((c) => !c.trim())) continue

    const record = {} as Record<EmployeeImportColumn, string>
    if (usePositional) {
      EMPLOYEE_IMPORT_FORMAT_COLUMNS.forEach((col, idx) => {
        record[col] = (cells[idx] ?? '').trim()
      })
    } else {
      for (let c = 0; c < cells.length; c++) {
        const key = columnKeys[c]
        if (!key) continue
        record[key] = (cells[c] ?? '').trim()
      }
    }
    records.push(record)
  }

  return records
}

export function isAllowedEmployeeDepartment(value: string): boolean {
  return ALLOWED_EMPLOYEE_DEPARTMENTS.includes(value.trim())
}
