import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { getSupplierImportSampleCsv } from './supplierImport.js'
import { supplierRowsFromCsvText, parseCsvText } from '../lib/csv.js'
import { validateSupplierImportRows } from './supplierImport.js'

describe('supplier import CSV', () => {
  it('parses grouped import format sample', () => {
    const rows = supplierRowsFromCsvText(getSupplierImportSampleCsv())
    assert.equal(rows.length, 1)
    assert.equal(rows[0].name, 'Acme Components Pvt Ltd')
    assert.equal(rows[0].supplier_type, 'Domestic')
    assert.equal(rows[0].gst_number, '27AAAAA0000A1Z5')
    assert.equal(rows[0].item_skus, 'RM-001;RM-002')
  })

  it('requires domestic GST fields', () => {
    const errors = validateSupplierImportRows([
      {
        name: 'Test',
        address: 'Addr',
        supplier_type: 'Domestic',
        gst_number: '',
        gst_name: '',
        gst_address: '',
        pan: '',
        supplier_country: '',
        tax_identification_number: '',
        bank_name_on_account: '',
        bank_name: '',
        bank_branch: '',
        bank_account_number: '',
        ifsc_code: '',
        contact_name: '',
        contact_designation: '',
        contact_phone: '',
        contact_email: '',
        item_skus: '',
        supplier_code: '',
      },
    ])
    assert.ok(errors.some((e) => e.field === 'gst_number'))
    assert.ok(errors.some((e) => e.field === 'gst_name'))
    assert.ok(errors.some((e) => e.field === 'gst_address'))
  })

  it('requires country for international', () => {
    const errors = validateSupplierImportRows([
      {
        name: 'Global Co',
        address: 'Abroad',
        supplier_type: 'International',
        gst_number: '',
        gst_name: '',
        gst_address: '',
        pan: '',
        supplier_country: '',
        tax_identification_number: 'TIN-1',
        bank_name_on_account: '',
        bank_name: '',
        bank_branch: '',
        bank_account_number: '',
        ifsc_code: '',
        contact_name: '',
        contact_designation: '',
        contact_phone: '',
        contact_email: '',
        item_skus: '',
        supplier_code: '',
      },
    ])
    assert.ok(errors.some((e) => e.field === 'supplier_country'))
  })

  it('matches reference file column count', () => {
    const matrix = parseCsvText(getSupplierImportSampleCsv())
    assert.equal(matrix[0].length, 19)
    assert.equal(matrix[1].length, 19)
    assert.equal(matrix[2].length, 19)
  })
})
