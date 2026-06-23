import type { SupabaseClient } from '@supabase/supabase-js'

export async function nextSequence(
  supabase: SupabaseClient,
  organizationId: string,
  scope: string,
): Promise<number> {
  const { data, error } = await supabase.rpc('next_sequence', {
    p_organization_id: organizationId,
    p_scope: scope,
  })
  if (error) throw error
  if (data === null || data === undefined) throw new Error('next_sequence returned null')
  return Number(data)
}

export function formatOrderBase(year: number, serial: number): string {
  return `${year}-${String(serial).padStart(5, '0')}`
}

export function salesOrderNumber(sequenceBase: string): string {
  return `SL-${sequenceBase}`
}

export function workOrderNumber(sequenceBase: string): string {
  return `WO-${sequenceBase}`
}

/** Multiple work orders per sales order: same SL base, suffix 001, 002, … */
export function workOrderNumberWithSub(sequenceBase: string, sub: number): string {
  return `WO-${sequenceBase}-${String(sub).padStart(3, '0')}`
}

export function materialEntryNumber(sequenceBase: string, sub: number): string {
  return `ME-${sequenceBase}-${String(sub).padStart(3, '0')}`
}

export function stockEntryNumber(sequenceBase: string, sub: number): string {
  return `SE-${sequenceBase}-${String(sub).padStart(3, '0')}`
}

export function salesInvoiceNumber(sequenceBase: string, sub: number): string {
  return `INV-${sequenceBase}-${String(sub).padStart(3, '0')}`
}

export function dispatchSalesInvoiceNumber(sequenceBase: string, sub: number): string {
  return `JLL-${sequenceBase}-${String(sub).padStart(3, '0')}`
}

export function dispatchOrderNumber(sequenceBase: string, sub: number): string {
  return `DO-${sequenceBase}-${String(sub).padStart(3, '0')}`
}

export function materialIssueRequestNumber(year: number, serial: number): string {
  return `MIREQ-${formatOrderBase(year, serial)}`
}

export function materialDepositRequestNumber(year: number, serial: number): string {
  return `MDREQ-${formatOrderBase(year, serial)}`
}

export function purchaseOrderNumber(year: number, serial: number): string {
  return `PO-${year}-${String(serial).padStart(5, '0')}`
}

export function purchaseReceiptNumber(year: number, serial: number): string {
  return `PR-${year}-${String(serial).padStart(5, '0')}`
}

export function purchaseInvoiceNumber(year: number, serial: number): string {
  return `PI-${year}-${String(serial).padStart(5, '0')}`
}

export function paymentNumber(year: number, serial: number): string {
  return `PAY-${year}-${String(serial).padStart(5, '0')}`
}

export function financialYearLabel(date = new Date()): string {
  const year = date.getFullYear()
  const month = date.getMonth() + 1
  const startYear = month >= 4 ? year : year - 1
  const endYear = startYear + 1
  return `${String(startYear).slice(-2)}-${String(endYear).slice(-2)}`
}

export function debitNoteNumber(financialYear: string, serial: number): string {
  return `DN/${financialYear}/${String(serial).padStart(4, '0')}`
}

export function creditNoteNumber(financialYear: string, serial: number): string {
  return `CN/${financialYear}/${String(serial).padStart(4, '0')}`
}

export function generalEntryNumber(year: number, serial: number): string {
  return `GE-${year}-${String(serial).padStart(5, '0')}`
}

export function journalEntryNumber(year: number, serial: number): string {
  return `JE-${year}-${String(serial).padStart(5, '0')}`
}

export function financialYearBounds(date = new Date()): { start: Date; end: Date; label: string } {
  const year = date.getFullYear()
  const month = date.getMonth() + 1
  const startYear = month >= 4 ? year : year - 1
  const endYear = startYear + 1
  return {
    start: new Date(startYear, 3, 1),
    end: new Date(endYear, 2, 31, 23, 59, 59, 999),
    label: financialYearLabel(date),
  }
}

export function supplierCode(serial: number): string {
  return `SUP-${String(serial).padStart(5, '0')}`
}

const SUPPLIER_CODE_RE = /^SUP-(\d+)$/i

export function parseSupplierCodeSerial(code: string): number | null {
  const match = SUPPLIER_CODE_RE.exec(code.trim())
  if (!match) return null
  const serial = Number.parseInt(match[1], 10)
  return Number.isFinite(serial) ? serial : null
}

/** Ensure the supplier sequence is at least as high as existing SUP-xxxxx codes. */
export async function syncSupplierSequence(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<void> {
  const { data, error } = await supabase
    .from('suppliers')
    .select('supplier_code')
    .eq('organization_id', organizationId)
    .not('supplier_code', 'is', null)

  if (error) throw error

  let maxSerial = 0
  for (const row of data ?? []) {
    const serial = parseSupplierCodeSerial(row.supplier_code ?? '')
    if (serial != null && serial > maxSerial) maxSerial = serial
  }

  const { error: syncErr } = await supabase.rpc('sync_sequence_floor', {
    p_organization_id: organizationId,
    p_scope: 'supplier',
    p_floor: maxSerial,
  })
  if (syncErr) throw syncErr
}

export async function allocateSupplierCode(
  supabase: SupabaseClient,
  organizationId: string,
): Promise<string> {
  const serial = await nextSequence(supabase, organizationId, 'supplier')
  return supplierCode(serial)
}

/** After bulk import, ensure sequence counter is at least `floor` for `scope`. */
export async function syncSequenceFloor(
  supabase: SupabaseClient,
  organizationId: string,
  scope: string,
  floor: number,
): Promise<void> {
  const { error } = await supabase.rpc('sync_sequence_floor', {
    p_organization_id: organizationId,
    p_scope: scope,
    p_floor: floor,
  })
  if (error) throw error
}
