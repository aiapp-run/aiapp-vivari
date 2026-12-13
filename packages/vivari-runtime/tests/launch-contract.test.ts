import assert from 'node:assert/strict'
import { test } from 'node:test'
import { browserDevelopmentLaunchUrl, readBrowserDevelopmentLaunch } from '../src/launch-contract.ts'

const launch = { origin: 'http://127.0.0.1:39001', owner: 'local-account', capability: 'a'.repeat(64), expiresAt: Date.now() + 60_000 }
const apiOrigin = 'http://localhost:3080'

test('launch credentials are only in the fragment and roundtrip without account credentials', () => {
  const url = new URL(browserDevelopmentLaunchUrl(launch, apiOrigin))
  assert.equal(url.search, '')
  assert.equal(url.pathname, '/')
  assert.deepEqual(readBrowserDevelopmentLaunch(url), { ...launch, apiOrigin })
  assert.deepEqual([...new URLSearchParams(url.hash.slice(1)).keys()].sort(), ['api', 'capability', 'expiresAt', 'owner'])
})

test('same-host ports, external origins, malformed capabilities and expired grants cannot launch', () => {
  for (const origin of ['http://localhost:39001', 'https://external.test', 'http://127.0.0.1:39001/path'])
    assert.throws(() => browserDevelopmentLaunchUrl({ ...launch, origin }, apiOrigin))
  for (const api of ['https://external.test', 'http://127.0.0.1:3080'])
    assert.throws(() => browserDevelopmentLaunchUrl(launch, api))
  for (const capability of ['', 'a'.repeat(63), 'x'.repeat(64)])
    assert.throws(() => browserDevelopmentLaunchUrl({ ...launch, capability }, apiOrigin))
  assert.throws(() => browserDevelopmentLaunchUrl({ ...launch, expiresAt: 0 }, apiOrigin))
  const extra = new URL(browserDevelopmentLaunchUrl(launch, apiOrigin) + '&unexpected=1')
  assert.throws(() => readBrowserDevelopmentLaunch(extra))
  const query = new URL(browserDevelopmentLaunchUrl(launch, apiOrigin))
  query.search = '?netRelay=http://localhost:39999'
  assert.throws(() => readBrowserDevelopmentLaunch(query))
})
