import assert from 'node:assert/strict'
import test from 'node:test'
import { parseTestPortBand } from './vivari-test-port-band.mjs'

test('test port band: parses a valid inclusive range with the requested capacity', () => {
  assert.deepEqual(parseTestPortBand('19950-19959', 3), { start: 19950, end: 19959 })
})

test('test port band: rejects a missing value', () => {
  assert.throws(() => parseTestPortBand(undefined, 1), /AIAPP_TEST_PORT_BAND is required/)
  assert.throws(() => parseTestPortBand('   ', 1), /AIAPP_TEST_PORT_BAND is required/)
})

test('test port band: rejects malformed and out-of-range values', () => {
  assert.throws(() => parseTestPortBand('19950', 1), /must be START-END/)
  assert.throws(() => parseTestPortBand('65534-65536', 1), /ports 1-65535/)
  assert.throws(() => parseTestPortBand('19960-19950', 1), /start must not exceed end/)
})

test('test port band: rejects a valid range that is too short', () => {
  assert.throws(() => parseTestPortBand('19950-19951', 3), /3 consecutive ports required/)
})
