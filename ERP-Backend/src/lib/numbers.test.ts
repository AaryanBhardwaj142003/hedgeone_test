import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  formatOrderBase,
  parseSupplierCodeSerial,
  salesOrderNumber,
  supplierCode,
  workOrderNumber,
  workOrderNumberWithSub,
} from './numbers.js'

describe('numbering', () => {
  it('formats order base and document prefixes', () => {
    assert.equal(formatOrderBase(2026, 1), '2026-00001')
    assert.equal(salesOrderNumber('2026-00001'), 'SL-2026-00001')
    assert.equal(workOrderNumber('2026-00001'), 'WO-2026-00001')
    assert.equal(workOrderNumberWithSub('2026-00001', 1), 'WO-2026-00001-001')
    assert.equal(workOrderNumberWithSub('2026-00001', 12), 'WO-2026-00001-012')
  })

  it('parses and formats supplier codes', () => {
    assert.equal(supplierCode(1), 'SUP-00001')
    assert.equal(parseSupplierCodeSerial('SUP-00001'), 1)
    assert.equal(parseSupplierCodeSerial('sup-00042'), 42)
    assert.equal(parseSupplierCodeSerial('invalid'), null)
  })
})
