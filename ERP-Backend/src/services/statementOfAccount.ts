import { getSupabaseAdmin } from '../lib/supabase.js'

export type StatementObjectType = 'sales_invoice' | 'purchase_invoice' | 'debit_note' | 'payment_entry' | 'journal_entry' | 'credit_note'

export type StatementLine = {
  object_type: StatementObjectType
  id: string
  number: string
  date: string
  status: string | null
  amount: number
  signed_amount: number
  running_balance: number
}

export type StatementOfAccountResult = {
  entity: {
    type: 'supplier' | 'customer'
    id: string
    name: string
    code: string | null
  }
  period: {
    from: string | null
    to: string | null
  }
  balance: number
  lines: StatementLine[]
}

function toAmount(value: unknown): number {
  const amount = Number(value ?? 0)
  return Number.isFinite(amount) ? amount : 0
}

function toDateOnly(value: string | null | undefined): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 10)
  return date.toISOString().slice(0, 10)
}

function compareStatementLines(a: Omit<StatementLine, 'running_balance'>, b: Omit<StatementLine, 'running_balance'>): number {
  const dateCompare = a.date.localeCompare(b.date)
  if (dateCompare !== 0) return dateCompare
  return a.number.localeCompare(b.number)
}

function withinDateRange(date: string, from: string | null, to: string | null): boolean {
  if (!date) return false
  if (from && date < from) return false
  if (to && date > to) return false
  return true
}

export async function buildStatementOfAccount(
  organizationId: string,
  input: {
    entityType: 'supplier' | 'customer'
    entityId: string
    from?: string | null
    to?: string | null
  },
): Promise<StatementOfAccountResult> {
  const supabase = getSupabaseAdmin()
  const from = input.from?.trim() || null
  const to = input.to?.trim() || null

  let entityName = ''
  let entityCode: string | null = null
  if (input.entityType === 'supplier') {
    const { data, error } = await supabase.from('suppliers').select('id, name, supplier_code').eq('organization_id', organizationId).eq('id', input.entityId).maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) throw new Error('Supplier not found')
    entityName = String(data.name ?? input.entityId)
    entityCode = data.supplier_code ? String(data.supplier_code) : null
  } else {
    const { data, error } = await supabase.from('customers').select('id, name').eq('organization_id', organizationId).eq('id', input.entityId).maybeSingle()
    if (error) throw new Error(error.message)
    if (!data) throw new Error('Customer not found')
    entityName = String(data.name ?? input.entityId)
  }

  const rawLines: Array<Omit<StatementLine, 'running_balance'>> = []

  if (input.entityType === 'customer') {
    const { data: salesInvoices, error: salesInvoiceErr } = await supabase
      .from('dispatch_sales_invoices')
      .select('id, invoice_number, status, total_amount, created_at').eq('organization_id', organizationId)
      .eq('customer_id', input.entityId)
    if (salesInvoiceErr) throw new Error(salesInvoiceErr.message)
    for (const row of salesInvoices ?? []) {
      if (row.status === 'cancelled') continue
      const amount = toAmount(row.total_amount)
      rawLines.push({
        object_type: 'sales_invoice',
        id: String(row.id),
        number: String(row.invoice_number),
        date: toDateOnly(row.created_at),
        status: row.status ? String(row.status) : null,
        amount,
        signed_amount: amount,
      })
    }

    const { data: paymentEntries, error: paymentEntryErr } = await supabase
      .from('payment_entries')
      .select('id, payment_entry_number, payment_date, amount, created_at').eq('organization_id', organizationId)
      .eq('customer_id', input.entityId)
    if (paymentEntryErr) throw new Error(paymentEntryErr.message)
    for (const row of paymentEntries ?? []) {
      const amount = toAmount(row.amount)
      rawLines.push({
        object_type: 'payment_entry',
        id: String(row.id),
        number: String(row.payment_entry_number ?? row.id),
        date: toDateOnly(row.payment_date ?? row.created_at),
        status: null,
        amount,
        signed_amount: amount,
      })
    }

    const { data: journalEntries, error: journalEntryErr } = await supabase
      .from('journal_entries')
      .select('id, journal_entry_number, transaction_date, amount, created_at').eq('organization_id', organizationId)
      .eq('customer_id', input.entityId)
    if (journalEntryErr) throw new Error(journalEntryErr.message)
    for (const row of journalEntries ?? []) {
      const amount = toAmount(row.amount)
      rawLines.push({
        object_type: 'journal_entry',
        id: String(row.id),
        number: String(row.journal_entry_number ?? row.id),
        date: toDateOnly(row.transaction_date ?? row.created_at),
        status: null,
        amount,
        signed_amount: amount,
      })
    }

    const { data: creditNotes, error: creditNoteErr } = await supabase
      .from('credit_notes')
      .select('id, cn_number, credit_note_date, rounded_total, created_at').eq('organization_id', organizationId)
      .eq('customer_id', input.entityId)
    if (creditNoteErr) throw new Error(creditNoteErr.message)
    for (const row of creditNotes ?? []) {
      const amount = toAmount(row.rounded_total)
      rawLines.push({
        object_type: 'credit_note',
        id: String(row.id),
        number: String(row.cn_number ?? row.id),
        date: toDateOnly(row.credit_note_date ?? row.created_at),
        status: null,
        amount,
        signed_amount: -amount,
      })
    }
  } else {
    const { data: purchaseInvoices, error: purchaseInvoiceErr } = await supabase
      .from('purchase_invoices')
      .select('id, pi_number, status, total_amount, created_at').eq('organization_id', organizationId)
      .eq('supplier_id', input.entityId)
    if (purchaseInvoiceErr) throw new Error(purchaseInvoiceErr.message)
    for (const row of purchaseInvoices ?? []) {
      if (row.status === 'cancelled') continue
      const amount = toAmount(row.total_amount)
      rawLines.push({
        object_type: 'purchase_invoice',
        id: String(row.id),
        number: String(row.pi_number),
        date: toDateOnly(row.created_at),
        status: row.status ? String(row.status) : null,
        amount,
        signed_amount: -amount,
      })
    }

    const { data: debitNotes, error: debitNoteErr } = await supabase
      .from('debit_notes')
      .select('id, dn_number, debit_note_date, rounded_total, created_at').eq('organization_id', organizationId)
      .eq('supplier_id', input.entityId)
    if (debitNoteErr) throw new Error(debitNoteErr.message)
    for (const row of debitNotes ?? []) {
      const amount = toAmount(row.rounded_total)
      rawLines.push({
        object_type: 'debit_note',
        id: String(row.id),
        number: String(row.dn_number),
        date: toDateOnly(row.debit_note_date ?? row.created_at),
        status: null,
        amount,
        signed_amount: amount,
      })
    }

    const { data: paymentEntries, error: paymentEntryErr } = await supabase
      .from('payment_entries')
      .select('id, payment_entry_number, payment_date, amount, created_at').eq('organization_id', organizationId)
      .eq('supplier_id', input.entityId)
    if (paymentEntryErr) throw new Error(paymentEntryErr.message)
    for (const row of paymentEntries ?? []) {
      const amount = toAmount(row.amount)
      rawLines.push({
        object_type: 'payment_entry',
        id: String(row.id),
        number: String(row.payment_entry_number ?? row.id),
        date: toDateOnly(row.payment_date ?? row.created_at),
        status: null,
        amount,
        signed_amount: amount,
      })
    }

    const { data: journalEntries, error: journalEntryErr } = await supabase
      .from('journal_entries')
      .select('id, journal_entry_number, transaction_date, amount, created_at').eq('organization_id', organizationId)
      .eq('supplier_id', input.entityId)
    if (journalEntryErr) throw new Error(journalEntryErr.message)
    for (const row of journalEntries ?? []) {
      const amount = toAmount(row.amount)
      rawLines.push({
        object_type: 'journal_entry',
        id: String(row.id),
        number: String(row.journal_entry_number ?? row.id),
        date: toDateOnly(row.transaction_date ?? row.created_at),
        status: null,
        amount,
        signed_amount: amount,
      })
    }
  }

  const filteredLines = rawLines.filter((line) => withinDateRange(line.date, from, to))
  filteredLines.sort(compareStatementLines)

  let runningBalance = 0
  const lines: StatementLine[] = filteredLines.map((line) => {
    runningBalance += line.signed_amount
    return { ...line, running_balance: runningBalance }
  })

  return {
    entity: {
      type: input.entityType,
      id: input.entityId,
      name: entityName,
      code: entityCode,
    },
    period: { from, to },
    balance: runningBalance,
    lines,
  }
}

export const STATEMENT_OBJECT_TYPE_LABELS: Record<StatementObjectType, string> = {
  sales_invoice: 'Sales Invoice',
  purchase_invoice: 'Purchase Invoice',
  debit_note: 'Debit Note',
  payment_entry: 'Payment Entry',
  journal_entry: 'Journal Entry',
  credit_note: 'Credit Note',
}
