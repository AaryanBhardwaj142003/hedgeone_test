import type { SupabaseClient } from '@supabase/supabase-js'
import { rowsToCsv } from '../lib/csv.js'
import { getCustomerImportSampleCsv } from './customerImport.js'
import { getEmployeeImportSampleCsv } from './employeeImport.js'
import { getItemImportSampleCsv, ITEM_IMPORT_COLUMNS } from './itemImport.js'
import { getSupplierImportSampleCsv } from './supplierImport.js'
export type DataSegment = 'suppliers' | 'customers' | 'employees' | 'items'
export type DataAction = 'import' | 'export'

export type SupplierConstraints = {
  supplier_type?: 'domestic' | 'international' | 'all'
  supplier_country?: string
  has_gst?: 'yes' | 'no' | 'all'
}

export type CustomerConstraints = {
  customer_type?: 'oem' | 'oe' | 'distributor' | 'export' | 'ecommerce' | 'retail' | 'all'
  ecommerce_platform?: 'amazon' | 'flipkart' | 'direct' | 'all'
}

export type EmployeeConstraints = {
  department?: string
  status?: 'active_employee' | 'deboarded' | 'all'
}

export type ItemConstraints = {
  item_type?: 'finished_good' | 'semi_finished' | 'raw_material' | 'packaging' | 'service' | 'all'
  is_active?: 'yes' | 'no' | 'all'
}

export type ImportExportConstraints =
  | SupplierConstraints
  | CustomerConstraints
  | EmployeeConstraints
  | ItemConstraints

const SUPPLIER_HEADERS = [
  'supplier_code',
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
] as const

const CUSTOMER_HEADERS = [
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
] as const

const EMPLOYEE_HEADERS = [
  'employee_code',
  'full_name',
  'date_of_birth',
  'position',
  'department',
  'date_of_hire',
  'salary_ctc',
  'salary_in_hand',
  'status',
  'address',
  'phone_numbers',
  'email',
  'account_holder_name',
  'bank_name',
  'bank_branch',
  'ifsc_code',
  'account_number',
  'is_account_holder_different',
] as const

export function getHeaders(segment: DataSegment): readonly string[] {
  if (segment === 'suppliers') return SUPPLIER_HEADERS
  if (segment === 'customers') return CUSTOMER_HEADERS
  if (segment === 'employees') return EMPLOYEE_HEADERS
  return ITEM_IMPORT_COLUMNS
}

export function buildSampleCsv(segment: DataSegment): string {
  if (segment === 'suppliers') return getSupplierImportSampleCsv()
  if (segment === 'customers') return getCustomerImportSampleCsv()
  if (segment === 'employees') return getEmployeeImportSampleCsv()
  return getItemImportSampleCsv()
}

type SupplierRow = {
  id: string
  supplier_code?: string | null
  name: string
  address?: string | null
  supplier_type?: string | null
  gst_number?: string | null
  gst_name?: string | null
  gst_address?: string | null
  pan?: string | null
  supplier_country?: string | null
  tax_identification_number?: string | null
  bank_name_on_account?: string | null
  bank_name?: string | null
  bank_branch?: string | null
  bank_account_number?: string | null
  ifsc_code?: string | null
  supplier_contacts?: Array<{
    name: string
    designation: string
    phone?: string | null
    email?: string | null
    is_primary?: boolean
  }> | null
  supplier_items?: Array<{
    items?: { sku?: string | null } | null
  }> | null
}

type CustomerRow = {
  name: string
  customer_type?: string | null
  ecommerce_platform?: string | null
  gst_number?: string | null
  billing_address?: string | null
  shipping_address?: string | null
  contact_person?: string | null
  phone?: string | null
  email?: string | null
  payment_terms?: string | null
}

function primaryContact(supplier: SupplierRow) {
  const contacts = supplier.supplier_contacts ?? []
  if (contacts.length === 0) return null
  return contacts.find((c) => c.is_primary) ?? contacts[0]
}

function supplierToExportRow(supplier: SupplierRow): Record<string, unknown> {
  const contact = primaryContact(supplier)
  const skus = (supplier.supplier_items ?? [])
    .map((row) => row.items?.sku?.trim())
    .filter((sku): sku is string => Boolean(sku))
  return {
    supplier_code: supplier.supplier_code ?? '',
    name: supplier.name,
    address: supplier.address ?? '',
    supplier_type: supplier.supplier_type ?? '',
    gst_number: supplier.gst_number ?? '',
    gst_name: supplier.gst_name ?? '',
    gst_address: supplier.gst_address ?? '',
    pan: supplier.pan ?? '',
    supplier_country: supplier.supplier_country ?? '',
    tax_identification_number: supplier.tax_identification_number ?? '',
    bank_name_on_account: supplier.bank_name_on_account ?? '',
    bank_name: supplier.bank_name ?? '',
    bank_branch: supplier.bank_branch ?? '',
    bank_account_number: supplier.bank_account_number ?? '',
    ifsc_code: supplier.ifsc_code ?? '',
    contact_name: contact?.name ?? '',
    contact_designation: contact?.designation ?? '',
    contact_phone: contact?.phone ?? '',
    contact_email: contact?.email ?? '',
    item_skus: skus.join(';'),
  }
}

function customerToExportRow(customer: CustomerRow): Record<string, unknown> {
  return {
    name: customer.name,
    customer_type: customer.customer_type ?? '',
    ecommerce_platform: customer.ecommerce_platform ?? '',
    gst_number: customer.gst_number ?? '',
    billing_address: customer.billing_address ?? '',
    shipping_address: customer.shipping_address ?? '',
    contact_person: customer.contact_person ?? '',
    phone: customer.phone ?? '',
    email: customer.email ?? '',
    payment_terms: customer.payment_terms ?? '',
  }
}

function matchesSupplierConstraints(row: SupplierRow, constraints: SupplierConstraints): boolean {
  if (constraints.supplier_type && constraints.supplier_type !== 'all') {
    if ((row.supplier_type ?? '') !== constraints.supplier_type) return false
  }
  if (constraints.supplier_country?.trim()) {
    const country = (row.supplier_country ?? '').toLowerCase()
    if (!country.includes(constraints.supplier_country.trim().toLowerCase())) return false
  }
  if (constraints.has_gst === 'yes' && !row.gst_number?.trim()) return false
  if (constraints.has_gst === 'no' && row.gst_number?.trim()) return false
  return true
}

function matchesCustomerConstraints(row: CustomerRow, constraints: CustomerConstraints): boolean {
  if (constraints.customer_type && constraints.customer_type !== 'all') {
    if ((row.customer_type ?? '') !== constraints.customer_type) return false
  }
  if (constraints.ecommerce_platform && constraints.ecommerce_platform !== 'all') {
    if ((row.ecommerce_platform ?? '') !== constraints.ecommerce_platform) return false
  }
  return true
}

type EmployeeRow = {
  employee_code?: string | null
  full_name?: string | null
  date_of_birth?: string | null
  position?: string | null
  department?: string | null
  date_of_hire?: string | null
  salary_ctc?: number | null
  salary_in_hand?: number | null
  status?: string | null
  employee_contacts?: Array<{
    address?: string | null
    phone_numbers?: string[] | null
    email?: string | null
  }> | null
  employee_bank_details?: Array<{
    account_holder_name?: string | null
    bank_name?: string | null
    bank_branch?: string | null
    ifsc_code?: string | null
    account_number?: string | null
    is_account_holder_different?: boolean | null
  }> | null
}

function employeeContact(row: EmployeeRow) {
  const contacts = row.employee_contacts ?? []
  return contacts[0] ?? null
}

function employeeBank(row: EmployeeRow) {
  const banks = row.employee_bank_details ?? []
  return banks[0] ?? null
}

function employeeToExportRow(employee: EmployeeRow): Record<string, unknown> {
  const contact = employeeContact(employee)
  const bank = employeeBank(employee)
  const phones = (contact?.phone_numbers ?? []).filter(Boolean).join(';')
  return {
    employee_code: employee.employee_code ?? '',
    full_name: employee.full_name ?? '',
    date_of_birth: employee.date_of_birth ?? '',
    position: employee.position ?? '',
    department: employee.department ?? '',
    date_of_hire: employee.date_of_hire ?? '',
    salary_ctc: employee.salary_ctc ?? '',
    salary_in_hand: employee.salary_in_hand ?? '',
    status: employee.status ?? '',
    address: contact?.address ?? '',
    phone_numbers: phones,
    email: contact?.email ?? '',
    account_holder_name: bank?.account_holder_name ?? '',
    bank_name: bank?.bank_name ?? '',
    bank_branch: bank?.bank_branch ?? '',
    ifsc_code: bank?.ifsc_code ?? '',
    account_number: bank?.account_number ?? '',
    is_account_holder_different: bank?.is_account_holder_different ? 'yes' : 'no',
  }
}

function matchesEmployeeConstraints(row: EmployeeRow, constraints: EmployeeConstraints): boolean {
  if (constraints.department?.trim()) {
    if ((row.department ?? '') !== constraints.department.trim()) return false
  }
  if (constraints.status && constraints.status !== 'all') {
    if ((row.status ?? '') !== constraints.status) return false
  }
  return true
}

export async function fetchSuppliersForExport(supabase: SupabaseClient, organizationId: string, constraints: SupplierConstraints = {},
): Promise<Record<string, unknown>[]> {
  const { data, error } = await supabase
    .from('suppliers')
    .select('*, supplier_contacts(*), supplier_items(item_id, items(sku))').eq('organization_id', organizationId)
    .order('name', { ascending: true })

  if (error) throw new Error(error.message)
  return (data ?? [])
    .filter((row) => matchesSupplierConstraints(row as SupplierRow, constraints))
    .map((row) => supplierToExportRow(row as SupplierRow))
}

export async function fetchCustomersForExport(supabase: SupabaseClient, organizationId: string, constraints: CustomerConstraints = {},
): Promise<Record<string, unknown>[]> {
  const { data, error } = await supabase
    .from('customers')
    .select(
      'name, customer_type, ecommerce_platform, gst_number, billing_address, shipping_address, contact_person, phone, email, payment_terms',
    ).eq('organization_id', organizationId)
    .order('name', { ascending: true })

  if (error) throw new Error(error.message)
  return (data ?? [])
    .filter((row) => matchesCustomerConstraints(row as CustomerRow, constraints))
    .map((row) => customerToExportRow(row as CustomerRow))
}

type ItemRow = {
  sku: string
  name: string
  item_type: string
  uom: string
  description?: string | null
  fg_category?: string | null
  standard_cost?: number | null
  standard_cost_uom?: string | null
  hsn?: string | null
  cost_per_unit?: number | null
  price_per_unit?: number | null
  mrp?: number | null
  reorder_level?: number | null
  reserve_quantity?: number | null
  track_inventory?: boolean | null
  is_active?: boolean | null
}

function matchesItemConstraints(row: ItemRow, constraints: ItemConstraints): boolean {
  if (constraints.item_type && constraints.item_type !== 'all' && row.item_type !== constraints.item_type) {
    return false
  }
  if (constraints.is_active === 'yes' && !row.is_active) return false
  if (constraints.is_active === 'no' && row.is_active) return false
  return true
}

function itemToExportRow(row: ItemRow): Record<string, unknown> {
  return {
    sku: row.sku,
    name: row.name,
    item_type: row.item_type,
    uom: row.uom,
    description: row.description ?? '',
    fg_category: row.fg_category ?? '',
    standard_cost: row.standard_cost ?? '',
    standard_cost_uom: row.standard_cost_uom ?? '',
    hsn: row.hsn ?? '',
    cost_per_unit: row.cost_per_unit ?? '',
    price_per_unit: row.price_per_unit ?? '',
    mrp: row.mrp ?? '',
    reorder_level: row.reorder_level ?? 0,
    reserve_quantity: row.reserve_quantity ?? 0,
    track_inventory: row.track_inventory ? 'yes' : 'no',
    is_active: row.is_active ? 'yes' : 'no',
  }
}

export async function fetchItemsForExport(supabase: SupabaseClient, organizationId: string, constraints: ItemConstraints = {},
): Promise<Record<string, unknown>[]> {
  const { data, error } = await supabase
    .from('items')
    .select(
      'sku, name, item_type, uom, description, fg_category, standard_cost, standard_cost_uom, hsn, cost_per_unit, price_per_unit, mrp, reorder_level, reserve_quantity, track_inventory, is_active',
    ).eq('organization_id', organizationId)
    .order('sku', { ascending: true })

  if (error) throw new Error(error.message)
  return (data ?? [])
    .filter((row) => matchesItemConstraints(row as ItemRow, constraints))
    .map((row) => itemToExportRow(row as ItemRow))
}

export async function fetchEmployeesForExport(supabase: SupabaseClient, organizationId: string, constraints: EmployeeConstraints = {},
): Promise<Record<string, unknown>[]> {
  const { data, error } = await supabase
    .from('employees')
    .select(
      'employee_code, full_name, date_of_birth, position, department, date_of_hire, salary_ctc, salary_in_hand, status, employee_contacts(address, phone_numbers, email), employee_bank_details(account_holder_name, bank_name, bank_branch, ifsc_code, account_number, is_account_holder_different)',
    ).eq('organization_id', organizationId)
    .order('full_name', { ascending: true })

  if (error) throw new Error(error.message)
  return (data ?? [])
    .filter((row) => matchesEmployeeConstraints(row as EmployeeRow, constraints))
    .map((row) => employeeToExportRow(row as EmployeeRow))
}

export async function buildExportCsv(supabase: SupabaseClient, organizationId: string, segment: DataSegment,
  constraints: ImportExportConstraints = {},
): Promise<{ csv: string; rowCount: number }> {
  const headers = [...getHeaders(segment)]
  const rows =
    segment === 'suppliers'
      ? await fetchSuppliersForExport(supabase, organizationId, constraints as SupplierConstraints)
      : segment === 'customers'
        ? await fetchCustomersForExport(supabase, organizationId, constraints as CustomerConstraints)
        : segment === 'employees'
          ? await fetchEmployeesForExport(supabase, organizationId, constraints as EmployeeConstraints)
          : await fetchItemsForExport(supabase, organizationId, constraints as ItemConstraints)
  return { csv: rowsToCsv(headers, rows), rowCount: rows.length }
}

export async function resolveEmployeeId(supabase: SupabaseClient, organizationId: string, userId: string,
): Promise<string | null> {
  const { data } = await supabase.from('employees').select('id').eq('organization_id', organizationId).eq('user_id', userId).maybeSingle()
  return data?.id ?? null
}
