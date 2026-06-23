import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  getCustomerImportSampleCsv,
  normalizeCustomerType,
  normalizeEcommercePlatform,
  validateCustomerImportRows,
} from './customerImport.js'
import { customerRowsFromCsvText, parseCsvText } from '../lib/csv.js'

describe('customer import CSV', () => {
  it('parses grouped import format sample', () => {
    const rows = customerRowsFromCsvText(getCustomerImportSampleCsv())
    assert.equal(rows.length, 1)
    assert.equal(rows[0].name, 'Globex Automotive Ltd')
    assert.equal(rows[0].customer_type, 'OEM')
    assert.equal(rows[0].gst_number, '29BBBBB1111B1Z8')
    assert.equal(normalizeCustomerType(rows[0].customer_type), 'oem')
  })

  it('requires distributor GSTIN', () => {
    const errors = validateCustomerImportRows([
      {
        name: 'Dist Co',
        customer_type: 'Distributor',
        ecommerce_platform: '',
        gst_number: '',
        billing_address: 'Bill',
        shipping_address: 'Ship',
        contact_person: '',
        phone: '',
        email: '',
        payment_terms: '',
      },
    ])
    assert.ok(errors.some((e) => e.field === 'gst_number'))
  })

  it('requires ecommerce platform for EComm', () => {
    const errors = validateCustomerImportRows([
      {
        name: 'Shop',
        customer_type: 'EComm',
        ecommerce_platform: '',
        gst_number: '',
        billing_address: 'Bill',
        shipping_address: 'Ship',
        contact_person: '',
        phone: '',
        email: '',
        payment_terms: '',
      },
    ])
    assert.ok(errors.some((e) => e.field === 'ecommerce_platform'))
    assert.equal(normalizeEcommercePlatform('Amazon'), 'amazon')
  })

  it('matches reference file column count', () => {
    const matrix = parseCsvText(getCustomerImportSampleCsv())
    assert.equal(matrix[0].length, 10)
    assert.equal(matrix[1].length, 10)
    assert.equal(matrix[2].length, 10)
  })
})
