import type { SupabaseClient } from '@supabase/supabase-js'
import * as XLSX from 'xlsx'
import { parseCsvText } from '../lib/csv.js'
import { syncSequenceFloor } from '../lib/numbers.js'
import { withOrgId } from '../lib/org-scope.js'


export type InvoiceImportValidationError = {
  row: number
  field?: string
  message: string
}

export type InvoiceImportSkip = {
  row: number
  invoiceNumber: string
  message: string
}

export type InvoiceImportResult = {
  imported: number
  skipped: InvoiceImportSkip[]
  errors?: InvoiceImportValidationError[]
}

export const INVOICE_IMPORT_COLUMNS = [
  'invoice_number',
  'customer_or_supplier_name',
  'invoice_date',
  'due_date',
  'item_sku',
  'quantity',
  'unit_price',
  'notes',
] as const

export type InvoiceImportColumn = (typeof INVOICE_IMPORT_COLUMNS)[number]
type ParsedInvoiceRow = Record<InvoiceImportColumn, string>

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

export function invoiceRowsFromCsvText(text: string): ParsedInvoiceRow[] {
  const matrix = parseCsvText(text)
  if (matrix.length < 2) return []

  const header = matrix[0].map((h) => h.trim().toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, ''))
  const colIndex = new Map<string, number>()
  for (let i = 0; i < header.length; i++) {
    const h = header[i]
    if (INVOICE_IMPORT_COLUMNS.includes(h as InvoiceImportColumn)) {
      colIndex.set(h, i)
    }
  }

  const rows: ParsedInvoiceRow[] = []
  for (let r = 1; r < matrix.length; r++) {
    const cells = matrix[r]
    if (!cells.some((c) => c.trim())) continue
    const row = {} as ParsedInvoiceRow
    for (const col of INVOICE_IMPORT_COLUMNS) {
      const idx = colIndex.get(col)
      row[col] = idx != null ? (cells[idx] ?? '').trim() : ''
    }
    rows.push(row)
  }
  return rows
}

export function parseInvoiceImportBuffer(buffer: Buffer, fileName: string): ParsedInvoiceRow[] {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
    const workbook = XLSX.read(buffer, { type: 'buffer' })
    const sheetName = workbook.SheetNames[0]
    if (!sheetName) return []
    const sheet = workbook.Sheets[sheetName]
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false })
    return invoiceRowsFromCsvText(csv)
  }
  return invoiceRowsFromCsvText(buffer.toString('utf8'))
}

export async function validateInvoiceImportRows(
  supabase: SupabaseClient,
  organizationId: string,
  rows: ParsedInvoiceRow[],
  type: 'sales' | 'purchase',
): Promise<{ errors: InvoiceImportValidationError[]; entityMap: Map<string, string>; itemMap: Map<string, any> }> {
  const errors: InvoiceImportValidationError[] = []
  
  let dbEntities: any[] = []
  if (type === 'sales') {
    const { data } = await supabase.from('customers').select('id, name').eq('organization_id', organizationId).eq('organization_id', organizationId)
    dbEntities = data ?? []
  } else {
    const { data } = await supabase.from('suppliers').select('id, name').eq('organization_id', organizationId).eq('organization_id', organizationId)
    dbEntities = data ?? []
  }
  
  const { data: dbItems } = await supabase.from('items').select('id, sku, name, hsn, uom').eq('organization_id', organizationId).eq('organization_id', organizationId)
  
  const entityMap = new Map(dbEntities.map(e => [e.name.toLowerCase().trim(), e.id]))
  const itemMap = new Map((dbItems ?? []).map(it => [it.sku.toLowerCase().trim(), it]))

  rows.forEach((row, index) => {
    const rowNum = index + 2
    const invoiceNumber = row.invoice_number.trim()
    const entityName = row.customer_or_supplier_name.trim()
    const sku = row.item_sku.trim()
    const quantity = parseNum(row.quantity)
    const unitPrice = parseNum(row.unit_price)

    if (!invoiceNumber) {
      errors.push({ row: rowNum, field: 'invoice_number', message: 'Invoice Number is required' })
    }
    if (!entityName) {
      errors.push({ row: rowNum, field: 'customer_or_supplier_name', message: `${type === 'sales' ? 'Customer' : 'Supplier'} Name is required` })
    } else if (!entityMap.has(entityName.toLowerCase())) {
      errors.push({ row: rowNum, field: 'customer_or_supplier_name', message: `${type === 'sales' ? 'Customer' : 'Supplier'} "${entityName}" does not exist` })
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

    if (row.invoice_date && !parseDate(row.invoice_date)) {
      errors.push({ row: rowNum, field: 'invoice_date', message: 'Invalid invoice date format (use DD/MM/YYYY)' })
    }
    if (row.due_date && !parseDate(row.due_date)) {
      errors.push({ row: rowNum, field: 'due_date', message: 'Invalid due date format (use DD/MM/YYYY)' })
    }
  })

  return { errors, entityMap, itemMap }
}

export async function importInvoicesFromRows(
  supabase: SupabaseClient,
  organizationId: string,
  rows: ParsedInvoiceRow[],
  type: 'sales' | 'purchase',
): Promise<InvoiceImportResult> {
  const { errors, entityMap, itemMap } = await validateInvoiceImportRows(supabase, organizationId, rows, type)
  if (errors.length > 0) {
    return { imported: 0, skipped: [], errors }
  }

  // Fetch default invoice settings profiles for sales invoices
  let termsProfile: any = null
  let bankProfile: any = null
  let companyProfile: any = null
  
  if (type === 'sales') {
    const { data: profiles } = await supabase
      .from('invoice_settings_profiles')
      .select('*').eq('organization_id', organizationId)
      .eq('is_default', true)
    
    companyProfile = profiles?.find(p => p.setting_type === 'company')
    bankProfile = profiles?.find(p => p.setting_type === 'bank')
    termsProfile = profiles?.find(p => p.setting_type === 'terms')
  }

  const groupedInvoices = new Map<string, ParsedInvoiceRow[]>()
  for (const row of rows) {
    const invNum = row.invoice_number.trim()
    const existing = groupedInvoices.get(invNum) ?? []
    existing.push(row)
    groupedInvoices.set(invNum, existing)
  }

  let imported = 0
  const skipped: InvoiceImportSkip[] = []

  for (const [invoiceNumber, invoiceRows] of groupedInvoices.entries()) {
    const firstRow = invoiceRows[0]
    const entityId = entityMap.get(firstRow.customer_or_supplier_name.trim().toLowerCase())!
    const invoiceDate = parseDate(firstRow.invoice_date) || new Date().toISOString()
    const notes = firstRow.notes.trim() || null

    const lines = invoiceRows.map((r) => {
      const item = itemMap.get(r.item_sku.trim().toLowerCase())!
      const qty = parseNum(r.quantity)!
      const price = parseNum(r.unit_price)!
      return {
        item_id: item.id,
        sku: item.sku,
        name: item.name,
        hsn: item.hsn,
        uom: item.uom,
        quantity: qty,
        unit_price: price,
        line_total: Math.round(qty * price * 100) / 100,
      }
    })

    const total = lines.reduce((sum, l) => sum + l.line_total, 0)

    if (type === 'sales') {
      // Check if invoice already exists
      const { data: existingInv } = await supabase
        .from('dispatch_sales_invoices')
        .select('id').eq('organization_id', organizationId)
        .eq('invoice_number', invoiceNumber)
        .maybeSingle()

      if (existingInv?.id) {
        skipped.push({ row: 2, invoiceNumber, message: `Sales invoice ${invoiceNumber} already exists` })
        continue
      }

      // We need a Sales Order and a Dispatch Order for dispatch_sales_invoices.
      // Look up or create a dummy Sales Order.
      const soNum = `SL-HIST-${invoiceNumber}`
      let { data: so } = await supabase
        .from('sales_orders')
        .select('id, sequence_base').eq('organization_id', organizationId)
        .eq('order_number', soNum)
        .maybeSingle()

      if (!so) {
        const { data: newSo, error: soErr } = await supabase
          .from('sales_orders')
          .insert(withOrgId(organizationId, {
            order_number: soNum,
            sequence_base: `HIST-${invoiceNumber}`,
            customer_id: entityId,
            status: 'completed',
            order_date: invoiceDate,
            total_amount: total,
            notes: 'Created automatically for historical sales invoice import',
          }))
          .select('id, sequence_base')
          .single()

        if (soErr || !newSo) {
          skipped.push({ row: 2, invoiceNumber, message: `Failed to create historical Sales Order: ${soErr?.message}` })
          continue
        }
        so = newSo

        // Create Sales Order Lines
        await supabase.from('sales_order_lines').insert(
          lines.map((l) =>
            withOrgId(organizationId, {
              sales_order_id: so!.id,
              item_id: l.item_id,
              quantity: l.quantity,
              unit_price: l.unit_price,
              line_total: l.line_total,
              line_kind: 'stock',
            }),
          ),
        )
      }

      // Look up or create a Dispatch Order.
      const doNum = `DO-HIST-${invoiceNumber}`
      let { data: dop } = await supabase
        .from('dispatch_orders')
        .select('id').eq('organization_id', organizationId)
        .eq('do_number', doNum)
        .maybeSingle()

      if (!dop) {
        const { data: newDo, error: doErr } = await supabase
          .from('dispatch_orders')
          .insert(withOrgId(organizationId, {
            do_number: doNum,
            sales_order_id: so.id,
            sales_order_number: soNum,
            customer_id: entityId,
            customer_name: firstRow.customer_or_supplier_name.trim(),
            status: 'sent',
            sequence_base: so.sequence_base,
            notes: 'Created automatically for historical sales invoice import',
          }))
          .select('id')
          .single()

        if (doErr || !newDo) {
          skipped.push({ row: 2, invoiceNumber, message: `Failed to create historical Dispatch Order: ${doErr?.message}` })
          continue
        }
        dop = newDo

        // Create Dispatch Order Lines
        await supabase.from('dispatch_order_lines').insert(
          lines.map((l) =>
            withOrgId(organizationId, {
              dispatch_order_id: dop!.id,
              item_id: l.item_id,
              item_sku: l.sku,
              item_name: l.name,
              qty_ordered: l.quantity,
              qty_to_dispatch: l.quantity,
              unit_price: l.unit_price,
              line_total: l.line_total,
            }),
          ),
        )
      }

      // Insert Sales Invoice
      const { data: newInv, error: insertInvErr } = await supabase
        .from('dispatch_sales_invoices')
        .insert(withOrgId(organizationId, {
          invoice_number: invoiceNumber,
          sales_order_id: so.id,
          dispatch_order_id: dop.id,
          customer_id: entityId,
          status: 'active',
          terms_profile_id: termsProfile?.id ?? null,
          bank_profile_id: bankProfile?.id ?? null,
          company_profile_id: companyProfile?.id ?? null,
          terms_text: termsProfile?.data?.text ?? '',
          bank_data: bankProfile?.data ?? {},
          company_data: companyProfile?.data ?? {},
          total_amount: total,
          created_at: invoiceDate,
          generated_by_name: 'System Import',
        }))
        .select('id')
        .single()

      if (insertInvErr || !newInv) {
        skipped.push({ row: 2, invoiceNumber, message: insertInvErr?.message ?? 'Failed to insert Sales Invoice header' })
        continue
      }

      // Insert Sales Invoice lines
      const { error: insertLinesErr } = await supabase
        .from('dispatch_sales_invoice_lines')
        .insert(
          lines.map((l) =>
            withOrgId(organizationId, {
              dispatch_sales_invoice_id: newInv.id,
              item_id: l.item_id,
              item_sku: l.sku,
              item_name: l.name,
              hsn: l.hsn,
              uom: l.uom,
              quantity: l.quantity,
              mrp: l.unit_price,
              unit_price: l.unit_price,
              line_total: l.line_total,
            }),
          ),
        )

      if (insertLinesErr) {
        await supabase.from('dispatch_sales_invoices').delete().eq('organization_id', organizationId).eq('id', newInv.id)
        skipped.push({ row: 2, invoiceNumber, message: insertLinesErr.message })
        continue
      }

      // Sync sequence floor if formatting matches JLL-year-xxxxx
      const invParts = invoiceNumber.match(/^JLL-(\d{4})-(\d+)$/i)
      if (invParts) {
        const year = Number(invParts[1])
        const serial = Number(invParts[2])
        await syncSequenceFloor(supabase, organizationId, `jll-inv:${year}`, serial)
      }
    } else {
      // Purchase Invoices
      const { data: existingInv } = await supabase
        .from('purchase_invoices')
        .select('id').eq('organization_id', organizationId)
        .eq('pi_number', invoiceNumber)
        .maybeSingle()

      if (existingInv?.id) {
        skipped.push({ row: 2, invoiceNumber, message: `Purchase invoice ${invoiceNumber} already exists` })
        continue
      }

      // Look up or create dummy Purchase Order
      const poNum = `PO-HIST-${invoiceNumber}`
      let { data: po } = await supabase
        .from('purchase_orders')
        .select('id').eq('organization_id', organizationId)
        .eq('po_number', poNum)
        .maybeSingle()

      if (!po) {
        const { data: newPo, error: poErr } = await supabase
          .from('purchase_orders')
          .insert(withOrgId(organizationId, {
            po_number: poNum,
            supplier_id: entityId,
            status: 'completed',
            notes: 'Created automatically for historical purchase invoice import',
            total_amount: total,
            purchase_employee_name: 'System Import',
          }))
          .select('id')
          .single()

        if (poErr || !newPo) {
          skipped.push({ row: 2, invoiceNumber, message: `Failed to create historical Purchase Order: ${poErr?.message}` })
          continue
        }
        po = newPo

        // Insert Purchase Order Lines
        await supabase.from('purchase_order_lines').insert(
          lines.map((l) =>
            withOrgId(organizationId, {
              purchase_order_id: po!.id,
              item_id: l.item_id,
              quantity: l.quantity,
              unit_price: l.unit_price,
              line_total: l.line_total,
            }),
          ),
        )
      }

      // Insert Purchase Invoice
      const { data: newInv, error: insertInvErr } = await supabase
        .from('purchase_invoices')
        .insert(withOrgId(organizationId, {
          pi_number: invoiceNumber,
          purchase_order_id: po.id,
          supplier_id: entityId,
          status: 'draft', // Draft is standard for purchase invoice initially
          total_amount: total,
          notes: notes,
          created_at: invoiceDate,
        }))
        .select('id')
        .single()

      if (insertInvErr || !newInv) {
        skipped.push({ row: 2, invoiceNumber, message: insertInvErr?.message ?? 'Failed to insert Purchase Invoice header' })
        continue
      }

      // Insert Purchase Invoice Lines
      const { error: insertLinesErr } = await supabase
        .from('purchase_invoice_lines')
        .insert(
          lines.map((l) =>
            withOrgId(organizationId, {
              purchase_invoice_id: newInv.id,
              item_id: l.item_id,
              quantity: l.quantity,
              unit_price: l.unit_price,
              line_total: l.line_total,
            }),
          ),
        )

      if (insertLinesErr) {
        await supabase.from('purchase_invoices').delete().eq('organization_id', organizationId).eq('id', newInv.id)
        skipped.push({ row: 2, invoiceNumber, message: insertLinesErr.message })
        continue
      }

      const piParts = invoiceNumber.match(/^PI-(\d{4})-(\d+)$/i)
      if (piParts) {
        const year = Number(piParts[1])
        const serial = Number(piParts[2])
        await syncSequenceFloor(supabase, organizationId, `pi:${year}`, serial)
      }
    }

    imported++
  }

  return { imported, skipped }
}
