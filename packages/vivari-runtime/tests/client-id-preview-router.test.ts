import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  bindPreviewFrame,
  createPreviewRouterState,
  persistPreviewRouterState,
  pruneDeadBindings,
  restorePreviewRouterState,
  routePreviewFetch,
  type PreviewFetchInput,
  type PreviewFetchRoute,
  type PreviewFrameBindingStore,
  type StoredPreviewFrameBinding,
} from '../src/client-id-preview-router.ts'

const servingOrigin = 'https://vivari.aiapp.run'

function request(overrides: Partial<PreviewFetchInput> = {}): PreviewFetchInput {
  return {
    url: 'https://vivari.aiapp.run/',
    mode: 'navigate',
    clientId: '',
    resultingClientId: '',
    destination: 'document',
    ...overrides,
  }
}

function initialRoute(url: string, resultingClientId: string): Extract<PreviewFetchRoute, { kind: 'proxy-initial-bootstrap' }> {
  const result = routePreviewFetch(request({ url, resultingClientId }), createPreviewRouterState(servingOrigin))
  if (result.kind !== 'proxy-initial-bootstrap') throw new Error(`Expected bootstrap route, received ${result.kind}`)
  return result
}

function memoryStore(initial: readonly unknown[] = []): PreviewFrameBindingStore & {
  readonly saved: () => readonly unknown[]
} {
  let entries = initial
  return {
    async loadAll() {
      return entries
    },
    async saveAll(nextEntries) {
      entries = nextEntries.map(entry => ({ ...entry }))
    },
    saved() {
      return entries
    },
  }
}

test('the router state accepts only an exact HTTP serving origin', () => {
  assert.throws(() => createPreviewRouterState(`${servingOrigin}/`))
  assert.throws(() => createPreviewRouterState('https://vivari.aiapp.run/studio'))
})

test('top-level unbound visits and reserved studio paths bypass preview routing', () => {
  const state = createPreviewRouterState(servingOrigin)
  assert.deepEqual(routePreviewFetch(request(), state), { kind: 'bypass-to-network' })
  const boundState = bindPreviewFrame(state, 'frame-A', {
    port: 5173,
    kernelToken: 'kernel-A',
    updatedAtMs: 100,
  })
  assert.deepEqual(routePreviewFetch(request({
    url: 'https://external.example/assets/app.js',
    mode: 'cors',
    clientId: 'frame-A',
    destination: 'script',
  }), boundState), { kind: 'bypass-to-network' })
  for (const pathname of ['/studio', '/studio/', '/studio/assets/app.js', '/embed', '/embed/preview', '/__vv-state']) {
    assert.deepEqual(routePreviewFetch(request({ url: `https://vivari.aiapp.run${pathname}` }), state), {
      kind: 'bypass-to-network',
    })
  }
})

test('two preview frames bootstrap independently and preserve application query parameters', () => {
  let state = createPreviewRouterState(servingOrigin)
  const frameA = initialRoute(
    'https://vivari.aiapp.run/?__vv_port=5173&tab=2&__vv_kernel=kernel-A&view=logs#source',
    'frame-A',
  )
  const frameB = initialRoute(
    'https://vivari.aiapp.run/?__vv_port=3000&__vv_kernel=kernel-B',
    'frame-B',
  )
  assert.deepEqual(frameA, {
    kind: 'proxy-initial-bootstrap',
    port: 5173,
    kernelToken: 'kernel-A',
    cleanUrl: 'https://vivari.aiapp.run/?tab=2&view=logs#source',
    bindClientId: 'frame-A',
  })
  assert.equal(frameB.port, 3000)
  state = bindPreviewFrame(state, frameA.bindClientId, {
    port: frameA.port,
    kernelToken: frameA.kernelToken,
    updatedAtMs: 100,
  })
  state = bindPreviewFrame(state, frameB.bindClientId, {
    port: frameB.port,
    kernelToken: frameB.kernelToken,
    updatedAtMs: 101,
  })

  assert.deepEqual(routePreviewFetch(request({
    url: 'https://vivari.aiapp.run/src/main.js?v=3',
    mode: 'cors',
    clientId: 'frame-A',
    destination: 'script',
  }), state), {
    kind: 'proxy-frame-request',
    port: 5173,
    kernelToken: 'kernel-A',
    targetPathAndQuery: '/src/main.js?v=3',
  })
  assert.deepEqual(routePreviewFetch(request({
    url: 'https://vivari.aiapp.run/api/items?tab=2',
    mode: 'cors',
    clientId: 'frame-B',
    destination: 'empty',
  }), state), {
    kind: 'proxy-frame-request',
    port: 3000,
    kernelToken: 'kernel-B',
    targetPathAndQuery: '/api/items?tab=2',
  })
})

test('in-frame navigations, reloads, dedicated workers, and shared workers inherit the binding', () => {
  let state = bindPreviewFrame(createPreviewRouterState(servingOrigin), 'frame-A', {
    port: 5173,
    kernelToken: 'kernel-A',
    updatedAtMs: 100,
  })
  const navigation = routePreviewFetch(request({
    url: 'https://vivari.aiapp.run/about?tab=2',
    clientId: 'frame-A',
    resultingClientId: 'frame-about',
  }), state)
  assert.deepEqual(navigation, {
    kind: 'proxy-frame-request',
    port: 5173,
    kernelToken: 'kernel-A',
    targetPathAndQuery: '/about?tab=2',
    inheritClientId: 'frame-about',
  })
  state = bindPreviewFrame(state, 'frame-about', { port: 5173, kernelToken: 'kernel-A', updatedAtMs: 101 })

  const reload = routePreviewFetch(request({
    url: 'https://vivari.aiapp.run/about?tab=2',
    clientId: 'frame-about',
    resultingClientId: 'frame-reloaded',
  }), state)
  assert.deepEqual(reload, {
    kind: 'proxy-frame-request',
    port: 5173,
    kernelToken: 'kernel-A',
    targetPathAndQuery: '/about?tab=2',
    inheritClientId: 'frame-reloaded',
  })

  for (const [destination, resultingClientId] of [
    ['worker', 'worker-A'],
    ['sharedworker', 'sharedworker-A'],
  ] as const) {
    assert.deepEqual(routePreviewFetch(request({
      url: `https://vivari.aiapp.run/${destination}.js`,
      mode: 'same-origin',
      clientId: 'frame-A',
      resultingClientId,
      destination,
    }), state), {
      kind: 'proxy-frame-request',
      port: 5173,
      kernelToken: 'kernel-A',
      targetPathAndQuery: `/${destination}.js`,
      inheritClientId: resultingClientId,
    })
  }
})

test('bindings survive router eviction and restore, then dead clients are pruned', async () => {
  const store = memoryStore()
  let state = bindPreviewFrame(createPreviewRouterState(servingOrigin), 'live-frame', {
    port: 4173,
    kernelToken: 'live-kernel',
    updatedAtMs: 123.5,
  })
  state = bindPreviewFrame(state, 'closed-frame', {
    port: 4000,
    kernelToken: 'closed-kernel',
    updatedAtMs: 124,
  })
  await persistPreviewRouterState(store, state)
  assert.deepEqual(store.saved(), [
    { clientId: 'closed-frame', port: 4000, kernelToken: 'closed-kernel', updatedAtMs: 124 },
    { clientId: 'live-frame', port: 4173, kernelToken: 'live-kernel', updatedAtMs: 123.5 },
  ])

  state = createPreviewRouterState(servingOrigin)
  assert.deepEqual(routePreviewFetch(request({
    url: 'https://vivari.aiapp.run/',
    mode: 'cors',
    clientId: 'live-frame',
    destination: 'empty',
  }), state), { kind: 'bypass-to-network' })
  state = await restorePreviewRouterState(store, servingOrigin)
  assert.deepEqual(routePreviewFetch(request({
    url: 'https://vivari.aiapp.run/',
    mode: 'cors',
    clientId: 'live-frame',
    destination: 'empty',
  }), state), {
    kind: 'proxy-frame-request',
    port: 4173,
    kernelToken: 'live-kernel',
    targetPathAndQuery: '/',
  })

  state = pruneDeadBindings(state, new Set(['live-frame']))
  assert.equal(state.frameBindings.has('closed-frame'), false)
  assert.equal(state.frameBindings.has('live-frame'), true)
  assert.deepEqual(routePreviewFetch(request({
    url: 'https://vivari.aiapp.run/',
    mode: 'cors',
    clientId: 'closed-frame',
    destination: 'empty',
  }), state), { kind: 'bypass-to-network' })
})

test('malformed persisted bindings and invalid bootstrap markers fail closed', async () => {
  const inherited = Object.setPrototypeOf({
    clientId: 'inherited-frame',
    port: 3000,
    kernelToken: 'kernel',
    updatedAtMs: 1,
  }, { injected: true })
  const poisonedClient = {
    clientId: '__proto__',
    port: 3000,
    kernelToken: 'kernel',
    updatedAtMs: 1,
  }
  const extraProperty = {
    clientId: 'extra-property',
    port: 3000,
    kernelToken: 'kernel',
    updatedAtMs: 1,
    extra: true,
  }
  const symbolProperty = {
    clientId: 'symbol-property',
    port: 3000,
    kernelToken: 'kernel',
    updatedAtMs: 1,
  }
  Object.defineProperty(symbolProperty, Symbol('polluted'), { value: true })
  const malformed: readonly unknown[] = [
    { clientId: 'bad-port-high', port: 65536, kernelToken: 'kernel', updatedAtMs: 1 },
    { clientId: 'bad-port-low', port: 0, kernelToken: 'kernel', updatedAtMs: 1 },
    { clientId: 'bad-port-fraction', port: 1.5, kernelToken: 'kernel', updatedAtMs: 1 },
    { clientId: 'bad-token-empty', port: 3000, kernelToken: '', updatedAtMs: 1 },
    { clientId: 'bad-token-long', port: 3000, kernelToken: 'k'.repeat(513), updatedAtMs: 1 },
    { clientId: 'bad-time', port: 3000, kernelToken: 'kernel', updatedAtMs: Number.POSITIVE_INFINITY },
    poisonedClient,
    inherited,
    extraProperty,
    symbolProperty,
  ]
  const store = memoryStore(malformed)
  const state = await restorePreviewRouterState(store, servingOrigin)
  assert.equal(state.frameBindings.size, 0)
  for (const clientId of ['bad-port-high', 'bad-port-low', 'bad-port-fraction', 'bad-token-empty', 'bad-token-long', 'bad-time', 'inherited-frame', 'extra-property', 'symbol-property']) {
    assert.deepEqual(routePreviewFetch(request({
      url: 'https://vivari.aiapp.run/',
      mode: 'cors',
      clientId,
      destination: 'empty',
    }), state), { kind: 'bypass-to-network' })
  }

  const validMarkers = 'https://vivari.aiapp.run/?tab=2&__vv_port=3000&__vv_kernel=kernel'
  for (const url of [
    'https://vivari.aiapp.run/?__vv_port=3000',
    'https://vivari.aiapp.run/?__vv_port=0&__vv_kernel=kernel',
    'https://vivari.aiapp.run/?__vv_port=3000&__vv_port=3001&__vv_kernel=kernel',
  ]) {
    assert.deepEqual(routePreviewFetch(request({ url, resultingClientId: 'new-frame' }), state), {
      kind: 'bypass-to-network',
    })
  }
  assert.deepEqual(routePreviewFetch(request({ url: validMarkers, mode: 'cors', resultingClientId: 'new-frame' }), state), {
    kind: 'bypass-to-network',
  })
})
