import assert from 'node:assert/strict'
import vm from 'node:vm'
import test from 'node:test'
import { startVivariSiteServer } from '../packages/vivari-site/src/server.ts'
import { readTestPortBand } from './vivari-test-port-band.mjs'

const EMBED_PARENT = 'https://domon.ai'
const TEST_PORTS = readTestPortBand(2)
const FIRST_TEST_PORT = TEST_PORTS.start
const SECOND_TEST_PORT = FIRST_TEST_PORT + 1
const FRAME_A_PORT = 5173
const FRAME_A_TOKEN = 'tok-A-5173'
const FRAME_B_PORT = 3000
const FRAME_B_TOKEN = 'tok-B-3000'
const CLIENT_A = 'client-A-5173'
const CLIENT_B = 'client-B-3000'

function makeEvent({ url, mode, destination, clientId = '', resultingClientId = '' }) {
  const request = new Request(url)
  Object.defineProperty(request, 'mode', { value: mode })
  Object.defineProperty(request, 'destination', { value: destination })
  let respondedWith = null
  const event = {
    request,
    clientId,
    resultingClientId,
    respondWith(promise) {
      if (respondedWith !== null) throw new Error('respondWith called twice for one event')
      respondedWith = promise
    },
    waitUntil() {},
  }
  return {
    event,
    respond() {
      if (respondedWith === null) return null
      return Promise.resolve(respondedWith)
    },
  }
}

function makeSwHarness(servingOrigin) {
  const listeners = new Map()
  const bindingsCacheEntries = []
  const kernelCalls = []

  const caches = {
    async open(name) {
      return {
        async match(requestUrl) {
          const hit = bindingsCacheEntries.find((entry) => entry.name === name && entry.url === String(requestUrl))
          return hit === undefined ? undefined : new Response(hit.body, { headers: { 'content-type': 'application/json' } })
        },
        async put(requestUrl, response) {
          const url = String(requestUrl)
          const existing = bindingsCacheEntries.findIndex((entry) => entry.name === name && entry.url === url)
          const body = await response.text()
          if (existing >= 0) bindingsCacheEntries[existing] = { name, url, body }
          else bindingsCacheEntries.push({ name, url, body })
        },
      }
    },
  }

  const liveClientsRef = { ids: [CLIENT_A, CLIENT_B] }
  const self = {
    location: { origin: servingOrigin },
    addEventListener(type, handler) {
      listeners.set(type, handler)
    },
    clients: {
      async matchAll() {
        return liveClientsRef.ids.map((id) => ({ id }))
      },
    },
  }

  async function fakeKernelFetch(input, init) {
    const request = input instanceof Request ? new Request(input, init) : new Request(input, init)
    const url = new URL(request.url)
    const token = request.headers.get('x-vivari-kernel-token') ?? ''
    kernelCalls.push({ port: url.port, path: `${url.pathname}${url.search}`, token })
    const payload = url.pathname === '/' || url.pathname.startsWith('/?')
      ? `<!doctype html><html><head></head><body>kernel-${url.port}</body></html>`
      : `kernel-${url.port}:${url.pathname}`
    return new Response(payload, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  }

  const sandbox = {
    self,
    caches,
    fetch: fakeKernelFetch,
    Request,
    Response,
    Headers,
    URL,
    MessageChannel: function VivariTestMessageChannel() {
      this.port1 = { postMessage() {}, start() {}, close() {} }
      this.port2 = { postMessage() {}, start() {}, close() {} }
    },
    MessagePort: function VivariTestMessagePort() {
      this.postMessage = () => {}
      this.start = () => {}
      this.close = () => {}
    },
    console: { log() {}, warn() {}, error() {} },
  }
  const context = vm.createContext(sandbox)

  return {
    listeners,
    kernelCalls,
    bindingsCacheEntries,
    liveClientsRef,
    runScript(scriptText) {
      vm.runInContext(scriptText, context)
    },
    dispatchFetch(eventInput) {
      const { event, respond } = makeEvent(eventInput)
      const handler = listeners.get('fetch')
      if (handler === undefined) throw new Error('the served service worker registered no fetch listener')
      handler(event)
      return respond()
    },
    async dispatchMessage(data) {
      const handler = listeners.get('message')
      if (handler === undefined) throw new Error('the served service worker registered no message listener')
      await handler({ data, waitUntil: () => {} })
    },
    async flush() {
      await new Promise((resolveFlush) => setImmediate(resolveFlush))
      await new Promise((resolveFlush) => setImmediate(resolveFlush))
    },
  }
}

async function readBody(response) {
  return Buffer.from(await response.arrayBuffer()).toString('utf8')
}

test('vivari full-stack e2e: the real local server serves every face with its exact isolation headers', async () => {
  const server = await startVivariSiteServer({ port: FIRST_TEST_PORT, embedAllowedOrigins: EMBED_PARENT })
  try {
    const origin = server.origin
    const health = await fetch(`${origin}/health`)
    assert.equal(health.status, 200)
    assert.equal(await readBody(health), '{"ok":true,"app":"vivari"}\n')
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(health.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(health.headers.get('cache-control'), 'no-store')

    for (const face of ['/', '/studio/']) {
      const studio = await fetch(`${origin}${face}`)
      assert.equal(studio.status, 200)
      const studioBody = await readBody(studio)
      assert.ok(studioBody.includes('Vivari Studio'), `the ${face} face must serve the studio shell`)
      assert.equal(studio.headers.get('cross-origin-opener-policy'), 'same-origin')
      assert.equal(studio.headers.get('cross-origin-embedder-policy'), 'require-corp')
      assert.equal(studio.headers.get('x-content-type-options'), 'nosniff')
      assert.equal(studio.headers.get('referrer-policy'), 'no-referrer')
      assert.equal(studio.headers.get('x-frame-options'), 'DENY')
    }

    for (const face of ['/embed/', '/embed/bridge.js', '/embed/runtime-config.json']) {
      const embed = await fetch(`${origin}${face}`)
      assert.equal(embed.status, 200)
      assert.equal(embed.headers.get('document-isolation-policy'), 'isolate-and-require-corp')
      assert.equal(embed.headers.get('cross-origin-embedder-policy'), 'require-corp')
      assert.equal(embed.headers.get('cross-origin-resource-policy'), 'cross-origin')
      assert.equal(embed.headers.get('content-security-policy'), `frame-ancestors ${EMBED_PARENT}`)
      assert.equal(embed.headers.get('x-content-type-options'), 'nosniff')
      const embedBody = await readBody(embed)
      if (face === '/embed/') {
        assert.ok(embedBody.includes('Vivari Embedded Runtime'))
        assert.equal(embed.headers.get('content-type'), 'text/html; charset=utf-8')
      }
      if (face === '/embed/bridge.js') {
        assert.equal(embed.headers.get('content-type'), 'text/javascript; charset=utf-8')
        assert.equal(embed.headers.get('cache-control'), 'no-store')
        assert.ok(embedBody.includes('vivari-embed/1'), 'the bridge script must speak the pinned embed protocol')
      }
      if (face === '/embed/runtime-config.json') {
        assert.equal(embed.headers.get('content-type'), 'application/json; charset=utf-8')
        assert.equal(embed.headers.get('cache-control'), 'no-store')
        const config = JSON.parse(embedBody)
        assert.equal(config.protocol, 'vivari-embed/1')
        assert.deepEqual(config.allowedParentOrigins, [EMBED_PARENT])
      }
    }

    const swResponse = await fetch(`${origin}/sw.js`)
    assert.equal(swResponse.status, 200)
    assert.equal(swResponse.headers.get('service-worker-allowed'), '/')
    assert.equal(swResponse.headers.get('cross-origin-opener-policy'), 'same-origin')
    assert.equal(swResponse.headers.get('cross-origin-embedder-policy'), 'require-corp')
    assert.equal(swResponse.headers.get('cache-control'), 'no-store')
    const swScript = await readBody(swResponse)
    assert.ok(swScript.includes("addEventListener('fetch'"), 'the served service worker must register its fetch face')
    assert.equal(/^\s*(?:import|export)\s/m.test(swScript), false, 'the served service worker must be plain sw-scope script text')
  } finally {
    await server.close()
  }
})

test('vivari full-stack e2e: the HTTP-served /sw.js bypasses reserved faces, routes two concurrent preview frames strictly by clientId, and strips the bootstrap query without any redirect', async () => {
  const server = await startVivariSiteServer({ port: SECOND_TEST_PORT, embedAllowedOrigins: EMBED_PARENT })
  try {
    const origin = server.origin
    const swResponse = await fetch(`${origin}/sw.js`)
    assert.equal(swResponse.status, 200)
    const swScript = await swResponse.text()

    const harness = makeSwHarness(origin)
    harness.runScript(swScript)
    await harness.flush()

    const bypassPaths = ['/', '/studio/', '/embed/bridge.js', '/health', '/sw.js']
    for (const path of bypassPaths) {
      const responded = harness.dispatchFetch({ url: `${origin}${path}`, mode: 'navigate', destination: 'document' })
      assert.equal(responded, null, `the reserved path ${path} must bypass to the network without respondWith`)
    }

    const bootstrapA = harness.dispatchFetch({
      url: `${origin}/?__vv_port=${String(FRAME_A_PORT)}&__vv_kernel=${FRAME_A_TOKEN}`,
      mode: 'navigate',
      destination: 'document',
      resultingClientId: CLIENT_A,
    })
    assert.ok(bootstrapA !== null, 'the initial root bootstrap must be answered by the service worker')
    const bootstrapB = harness.dispatchFetch({
      url: `${origin}/?__vv_port=${String(FRAME_B_PORT)}&__vv_kernel=${FRAME_B_TOKEN}`,
      mode: 'navigate',
      destination: 'document',
      resultingClientId: CLIENT_B,
    })
    assert.ok(bootstrapB !== null)
    const [bootstrapAResponse, bootstrapBResponse] = await Promise.all([bootstrapA, bootstrapB])

    for (const [response, port] of [[bootstrapAResponse, FRAME_A_PORT], [bootstrapBResponse, FRAME_B_PORT]]) {
      assert.equal(response.status, 200, 'the initial bootstrap must answer 200 directly, never a 302')
      assert.equal(response.headers.get('location'), null, 'the bootstrap must carry zero redirects')
      assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin')
      assert.equal(response.headers.get('cross-origin-embedder-policy'), 'require-corp')
      const body = await readBody(response)
      assert.ok(body.includes(`kernel-${String(port)}`), `the bootstrap must proxy the frame's own kernel on port ${String(port)}`)
      assert.ok(body.includes('<script>history.replaceState(null,"","/");</script>'), 'the synchronous strip script must be injected into the served head')
      assert.equal(body.includes('__vv_port'), false, 'the served html must no longer mention the bootstrap port parameter')
      assert.equal(body.includes('__vv_kernel'), false, 'the served html must no longer mention the bootstrap kernel parameter')
    }
    assert.ok(
      bootstrapAResponse !== bootstrapBResponse,
      'the two concurrent frames must receive two distinct digest-distinct responses',
    )

    await harness.flush()
    const storedBindings = JSON.parse(harness.bindingsCacheEntries[0].body)
    assert.deepEqual(
      storedBindings,
      [
        { clientId: CLIENT_A, port: FRAME_A_PORT, kernelToken: FRAME_A_TOKEN, updatedAtMs: storedBindings[0].updatedAtMs },
        { clientId: CLIENT_B, port: FRAME_B_PORT, kernelToken: FRAME_B_TOKEN, updatedAtMs: storedBindings[1].updatedAtMs },
      ],
      'the two frames must persist their clientId bindings across service worker idle eviction',
    )

    harness.kernelCalls.length = 0
    const subresourceA = harness.dispatchFetch({
      url: `${origin}/src/main.js`,
      mode: 'same-origin',
      destination: 'script',
      clientId: CLIENT_A,
    })
    const subresourceB = harness.dispatchFetch({
      url: `${origin}/src/main.js`,
      mode: 'same-origin',
      destination: 'script',
      clientId: CLIENT_B,
    })
    const apiA = harness.dispatchFetch({
      url: `${origin}/api/state`,
      mode: 'same-origin',
      destination: '',
      clientId: CLIENT_A,
    })
    const apiB = harness.dispatchFetch({
      url: `${origin}/api/state`,
      mode: 'same-origin',
      destination: '',
      clientId: CLIENT_B,
    })
    const [servedA, servedB, apiAResponse, apiBResponse] = await Promise.all([subresourceA, subresourceB, apiA, apiB])

    const servedABody = await readBody(servedA)
    const servedBBody = await readBody(servedB)
    assert.equal(servedABody, `kernel-${String(FRAME_A_PORT)}:/src/main.js`)
    assert.equal(servedBBody, `kernel-${String(FRAME_B_PORT)}:/src/main.js`)
    assert.equal(await readBody(apiAResponse), `kernel-${String(FRAME_A_PORT)}:/api/state`)
    assert.equal(await readBody(apiBResponse), `kernel-${String(FRAME_B_PORT)}:/api/state`)
    for (const response of [servedA, servedB]) {
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(response.headers.get('x-vivari-kernel-token'), null, 'the kernel token must never leak onto the served response')
    }

    const frameACalls = harness.kernelCalls.filter((call) => call.token === FRAME_A_TOKEN)
    const frameBCalls = harness.kernelCalls.filter((call) => call.token === FRAME_B_TOKEN)
    assert.equal(harness.kernelCalls.length, frameACalls.length + frameBCalls.length, 'every kernel call must carry one of the two frame tokens')
    assert.deepEqual(frameACalls.map((call) => call.port), ['5173', '5173'], 'frame A subresources must route to its own kernel port')
    assert.deepEqual(frameBCalls.map((call) => call.port), ['3000', '3000'], 'frame B subresources must route to its own kernel port')
    assert.deepEqual(frameACalls.map((call) => call.path), ['/src/main.js', '/api/state'])
    assert.deepEqual(frameBCalls.map((call) => call.path), ['/src/main.js', '/api/state'])

    harness.liveClientsRef.ids = [CLIENT_B]
    await harness.dispatchMessage('vivari-prune-bindings')
    await harness.flush()
    const prunedBindings = JSON.parse(harness.bindingsCacheEntries[0].body)
    assert.deepEqual(
      prunedBindings.map((entry) => entry.clientId),
      [CLIENT_B],
      'pruning must drop bindings whose client vanished while keeping live ones',
    )
    const prunedFrameA = harness.dispatchFetch({
      url: `${origin}/src/main.js`,
      mode: 'same-origin',
      destination: 'script',
      clientId: CLIENT_A,
    })
    assert.equal(prunedFrameA, null, 'a pruned frame must fall back to the network, never a stale kernel route')
    const stillRouted = harness.dispatchFetch({
      url: `${origin}/src/main.js`,
      mode: 'same-origin',
      destination: 'script',
      clientId: CLIENT_B,
    })
    assert.ok(stillRouted !== null, 'the live frame must keep routing after the prune')
    await stillRouted
  } finally {
    await server.close()
  }
})
