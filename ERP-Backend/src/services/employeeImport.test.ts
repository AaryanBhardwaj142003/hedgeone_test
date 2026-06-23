import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  getEmployeeImportSampleCsv,
  parseImportDate,
  validateEmployeeImportRows,
} from './employeeImport.js'
import { employeeRowsFromCsvText, parseCsvText } from '../lib/csv.js'

describe('employee import CSV', () => {
  it('parses grouped import format sample', () => {
    const rows = employeeRowsFromCsvText(getEmployeeImportSampleCsv())
    assert.equal(rows.length, 1)
    assert.equal(rows[0].full_name, 'Priya Sharma')
    assert.equal(rows[0].date_of_birth, '15/04/92')
    assert.equal(rows[0].department, 'Store')
    assert.equal(rows[0].salary_ctc, '480000')
    assert.equal(rows[0].bank_name, 'State Bank of India')
  })

  it('parses DD/MM/YY dates', () => {
    assert.equal(parseImportDate('15/04/92'), '1992-04-15')
    assert.equal(parseImportDate('01/06/24'), '2024-06-01')
  })

  it('requires only asterisk-marked fields', () => {
    const errors = validateEmployeeImportRows([
      {
        full_name: '',
        date_of_birth: '',
        position: '',
        department: '',
        date_of_hire: '',
        salary_ctc: '',
        salary_in_hand: '',
        address: '',
        phone_numbers: '',
        email: '',
        account_holder_name: '',
        bank_name: '',
        bank_branch: '',
        ifsc_code: '',
        account_number: '',
        is_account_holder_different: '',
        employee_code: '',
      },
    ])
    assert.ok(errors.some((e) => e.field === 'full_name'))
    assert.ok(errors.some((e) => e.field === 'position'))
    assert.ok(errors.some((e) => e.field === 'department'))
    assert.ok(errors.some((e) => e.field === 'salary_ctc'))
    assert.ok(errors.some((e) => e.field === 'salary_in_hand'))
    assert.ok(errors.some((e) => e.field === 'account_holder_name'))
    assert.ok(errors.some((e) => e.field === 'ifsc_code'))
    assert.ok(errors.some((e) => e.field === 'account_number'))
    assert.equal(errors.some((e) => e.field === 'date_of_birth'), false)
    assert.equal(errors.some((e) => e.field === 'address'), false)
    assert.equal(errors.some((e) => e.field === 'phone_numbers'), false)
    assert.equal(errors.some((e) => e.field === 'bank_name'), false)
  })

  it('allows optional fields when mandatory fields are present', () => {
    const errors = validateEmployeeImportRows([
      {
        full_name: 'Minimal Employee',
        date_of_birth: '',
        position: 'Clerk',
        department: 'Store',
        date_of_hire: '',
        salary_ctc: '100000',
        salary_in_hand: '50000',
        address: '',
        phone_numbers: '',
        email: '',
        account_holder_name: 'Minimal Employee',
        bank_name: '',
        bank_branch: '',
        ifsc_code: 'SBIN0000001',
        account_number: '1234567890',
        is_account_holder_different: '',
        employee_code: '',
      },
    ])
    assert.equal(errors.length, 0)
  })

  it('requires salary in-hand less than CTC', () => {
    const errors = validateEmployeeImportRows([
      {
        full_name: 'Test User',
        date_of_birth: '',
        position: 'Clerk',
        department: 'Store',
        date_of_hire: '',
        salary_ctc: '100000',
        salary_in_hand: '100000',
        address: '',
        phone_numbers: '',
        email: '',
        account_holder_name: 'Test',
        bank_name: '',
        bank_branch: '',
        ifsc_code: 'SBIN0000001',
        account_number: '123',
        is_account_holder_different: '',
        employee_code: '',
      },
    ])
    assert.ok(errors.some((e) => e.field === 'salary_in_hand'))
  })

  it('matches reference file column count', () => {
    const matrix = parseCsvText(getEmployeeImportSampleCsv())
    assert.equal(matrix[0].length, 15)
    assert.equal(matrix[1].length, 15)
    assert.equal(matrix[2].length, 15)
  })
})
