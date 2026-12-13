import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createLocalServiceWorkerScopePlugin,
  transformLocalServiceWorkerScope,
} from '../src/local-service-worker-scope.ts'

const bridgePath = fileURLToPath(new URL('../../../vendor/vivari/packages/core/src/bridge.ts', import.meta.url))
const bridgeSource = readFileSync(bridgePath, 'utf8')
const workerUrlAnchor = 'this.swUrl = url;'
const registrationAnchor = 'await navigator.serviceWorker.register(url, { scope: "/" });'

test('local-only bridge transform scopes the editor worker to its URL directory and keeps preview /sw.js', () => {
  const plugin = createLocalServiceWorkerScopePlugin(bridgePath)
  const transformed = plugin.transform(bridgeSource, `${bridgePath}?v=browser-local`)
  assert(transformed)
  assert.equal(plugin.name, 'domonai-vivari-browser-local-service-worker-scope')
  assert.equal(plugin.enforce, 'pre')
  assert.equal(transformed.map, null)
  assert(transformed.code.includes('this.swUrl = "/sw.js";'))
  assert(transformed.code.includes('await navigator.serviceWorker.register(url);'))
  assert(!transformed.code.includes('navigator.serviceWorker.register(url, { scope: "/" })'))
  assert.equal(plugin.transform(bridgeSource, '/some/other/bridge.ts'), null)
})

test('fails closed if either reviewed bridge anchor drifts or injection repeats', () => {
  assert.throws(() => transformLocalServiceWorkerScope(bridgeSource.replace(workerUrlAnchor, 'this.swUrl = getWorkerUrl();'),
    bridgePath, bridgePath), /Pinned Vivari bridge source changed/)
  assert.throws(() => transformLocalServiceWorkerScope(bridgeSource.replace(registrationAnchor, 'await navigator.serviceWorker.register(url);'),
    bridgePath, bridgePath), /Pinned Vivari bridge source changed/)
  const first = transformLocalServiceWorkerScope(bridgeSource, bridgePath, bridgePath)
  assert(first)
  assert.throws(() => transformLocalServiceWorkerScope(first.code, bridgePath, bridgePath), /Pinned Vivari bridge source changed/)
})

test('fails fast when the pinned bridge source is missing instead of silently skipping', () => {
  assert.throws(() => createLocalServiceWorkerScopePlugin('/nonexistent/bridge.ts'), /bridge source.*unavailable/)
})
