import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  createVivariNetworkBoundaryPlugin,
  transformVivariNetworkWorker,
} from '../src/local-network-transform.ts'

const fetcherPath = fileURLToPath(new URL('../../../vendor/vivari/packages/core/src/workers/fetcher-worker.ts', import.meta.url))
const processPath = fileURLToPath(new URL('../../../vendor/vivari/packages/core/src/workers/process-worker.ts', import.meta.url))
const boundaryPath = fileURLToPath(new URL('../src/network-boundary.ts', import.meta.url))
const fetcherSource = readFileSync(fetcherPath, 'utf8')
const processSource = readFileSync(processPath, 'utf8')
const fetcherAnchor = 'async function doFetch(url, init) {'
const processAnchor = 'self.onmessage = async (event) => {'

test('injects the shared boundary into the exact Fetcher worker used by guest http/https', () => {
  const plugin = createVivariNetworkBoundaryPlugin(fetcherPath, processPath, boundaryPath)
  const transformed = plugin.transform(fetcherSource, `${fetcherPath}?worker_file&type=module`)
  assert(transformed)
  assert.equal(plugin.name, 'domonai-vivari-browser-local-fetch-boundary')
  assert.equal(plugin.enforce, 'pre')
  assert.equal(transformed.map, null)
  assert.equal(transformed.code.indexOf('/* domonai-browser-local-fetch-boundary:fetcher */') < transformed.code.indexOf(fetcherAnchor), true)
  assert(transformed.code.includes(`from ${JSON.stringify(boundaryPath)}`))
  assert(transformed.code.includes('__installBrowserLocalNetworkBoundary(self.location.origin, self);'))
  assert.equal(plugin.transform(processSource, '/some/other-worker.ts'), null)
})

test('injects the shared boundary into each process worker before guest runtime boot', () => {
  const transformed = transformVivariNetworkWorker(processSource, processPath, fetcherPath, processPath, boundaryPath)
  assert(transformed)
  const callAt = transformed.code.indexOf('__installBrowserLocalNetworkBoundary(self.location.origin, self);')
  const bootHandlerAt = transformed.code.indexOf(processAnchor)
  assert(callAt >= 0 && callAt < bootHandlerAt)
  assert(transformed.code.startsWith(`import { installBrowserLocalNetworkBoundary as __installBrowserLocalNetworkBoundary } from ${JSON.stringify(boundaryPath)};`))
  assert.equal(transformVivariNetworkWorker(fetcherSource, '/some/other-worker.ts', fetcherPath, processPath, boundaryPath), null)
})

test('fails closed if either pinned worker structure or Fetcher native fetch sites drift', () => {
  const changedFetcher = fetcherSource.replace(fetcherAnchor, 'async function changedFetcherShape(url, init) {')
  assert.throws(() => transformVivariNetworkWorker(changedFetcher, fetcherPath, fetcherPath, processPath, boundaryPath),
    /Pinned Vivari Fetcher source changed/)

  const extraFetch = fetcherSource.replace(fetcherAnchor, `${fetcherAnchor}\n  fetch('/unreviewed-site');`)
  assert.throws(() => transformVivariNetworkWorker(extraFetch, fetcherPath, fetcherPath, processPath, boundaryPath),
    /Pinned Vivari Fetcher source changed/)

  const changedProcess = processSource.replace(processAnchor, 'self.onmessage = onProcessMessage;')
  assert.throws(() => transformVivariNetworkWorker(changedProcess, processPath, fetcherPath, processPath, boundaryPath),
    /Pinned Vivari process-worker source changed/)
})

test('refuses duplicate injection instead of wrapping either worker twice', () => {
  const first = transformVivariNetworkWorker(fetcherSource, fetcherPath, fetcherPath, processPath, boundaryPath)
  assert(first)
  assert.throws(() => transformVivariNetworkWorker(first.code, fetcherPath, fetcherPath, processPath, boundaryPath),
    /Pinned Vivari Fetcher source changed/)
})

test('fails fast when a pinned transform target is missing instead of silently skipping', () => {
  assert.throws(() => createVivariNetworkBoundaryPlugin('/nonexistent/fetcher-worker.ts', processPath, boundaryPath),
    /fetcher worker source.*unavailable/)
  assert.throws(() => createVivariNetworkBoundaryPlugin(fetcherPath, '/nonexistent/process-worker.ts', boundaryPath),
    /process worker source.*unavailable/)
  assert.throws(() => createVivariNetworkBoundaryPlugin(fetcherPath, processPath, '/nonexistent/network-boundary.ts'),
    /network boundary source.*unavailable/)
})
