import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import test from 'node:test'
import { matchesVivariPreparationMarker, productRoot, vivariCheckout, vivariPreparationPaths } from '../src/prepared.ts'

test('prepared cache marker reuse requires the current format, revision, and lock digest', () => {
  const expected = { format: 2, revision: 'a'.repeat(40), lockDigest: 'b'.repeat(64) }
  assert.equal(matchesVivariPreparationMarker(expected, expected), true)
  assert.equal(matchesVivariPreparationMarker({ ...expected, format: 1 }, expected), false)
  assert.equal(matchesVivariPreparationMarker({ revision: expected.revision, lockDigest: expected.lockDigest }, expected), false)
})

test('Vivari preparation is keyed by the clean fork revision and both lock inputs', () => {
  const paths = vivariPreparationPaths()
  assert.match(paths.revision, /^[0-9a-f]{40}$/)
  assert.match(paths.lockDigest, /^[0-9a-f]{64}$/)
  assert.equal(vivariCheckout, resolve(productRoot, 'vendor/vivari'))
  assert.equal(paths.source, resolve(paths.cache, 'source'))
  assert.equal(paths.studioToolchain, resolve(paths.cache, 'studio/packages/studio'))
  assert(paths.cache.startsWith(resolve(productRoot, '.local/vivari') + '/'))
  assert(paths.cache.includes(paths.revision))
  const forkOrigin = [['dom', 'on-ai'].join(''), 'vivari'].join('/')
  assert.match(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: vivariCheckout, encoding: 'utf8' }), new RegExp(`${forkOrigin}(?:\\.git)?`))
})
