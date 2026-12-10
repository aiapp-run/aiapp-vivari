import { previewSwRouterLibraryScript } from './preview-sw-router.ts';

const PREVIEW_SW_GLUE = `const VIVARI_VM_ORIGIN_BASE = 'http://127.0.0.1:';
const VIVARI_KERNEL_TOKEN_HEADER = 'x-vivari-kernel-token';
const VIVARI_BINDINGS_CACHE_NAME = 'vivari-preview-frame-bindings-v1';
const VIVARI_BINDINGS_CACHE_URL = '/__vv-frame-bindings';

async function vivariLoadPersistedBindings() {
  try {
    const cache = await caches.open(VIVARI_BINDINGS_CACHE_NAME);
    const stored = await cache.match(VIVARI_BINDINGS_CACHE_URL);
    if (stored === undefined) return [];
    const raw = await stored.json();
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

async function vivariSavePersistedBindings(entries) {
  try {
    const cache = await caches.open(VIVARI_BINDINGS_CACHE_NAME);
    await cache.put(VIVARI_BINDINGS_CACHE_URL, new Response(JSON.stringify(entries), {
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    }));
  } catch {}
}

const vivariBindingsStore = { loadAll: vivariLoadPersistedBindings, saveAll: vivariSavePersistedBindings };
let vivariRouterState = createPreviewRouterState(self.location.origin);
restorePreviewRouterState(vivariBindingsStore, self.location.origin).then((restored) => {
  vivariRouterState = restored;
  return persistPreviewRouterState(vivariBindingsStore, vivariRouterState);
}).catch(() => undefined);

async function vivariPruneToLiveClients() {
  try {
    const clients = await self.clients.matchAll({ includeUncontrolled: true });
    const liveClientIds = new Set(clients.map((client) => String(client.id)));
    const pruned = pruneDeadBindings(vivariRouterState, liveClientIds);
    if (pruned.frameBindings.size !== vivariRouterState.frameBindings.size) {
      vivariRouterState = pruned;
      await persistPreviewRouterState(vivariBindingsStore, vivariRouterState);
    }
  } catch {}
}

self.addEventListener('activate', (event) => {
  event.waitUntil(vivariPruneToLiveClients());
});

function vivariPathAndQueryOf(cleanUrl) {
  const parsed = new URL(cleanUrl);
  return parsed.pathname + parsed.search;
}

function vivariKernelRequest(port, pathAndQuery) {
  return new Request(VIVARI_VM_ORIGIN_BASE + String(port) + pathAndQuery, {
    method: 'GET',
    redirect: 'manual',
    credentials: 'omit',
    headers: { 'x-vivari-kernel-token': '' },
  });
}

async function vivariServeBootstrap(route) {
  let upstream;
  try {
    upstream = await fetch(vivariKernelRequest(route.port, vivariPathAndQueryOf(route.cleanUrl)), {
      headers: { 'x-vivari-kernel-token': route.kernelToken },
      redirect: 'manual',
      credentials: 'omit',
    });
  } catch {
    return new Response('The Vivari preview kernel is unreachable.', {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  const html = await upstream.text();
  const body = injectBootstrapStripScript(html, previewBootstrapStripScript(route.cleanUrl));
  const headers = new Headers();
  headers.set('content-type', 'text/html; charset=utf-8');
  headers.set('cache-control', 'no-store');
  headers.set('cross-origin-opener-policy', 'same-origin');
  headers.set('cross-origin-embedder-policy', 'require-corp');
  return new Response(body, { status: 200, headers });
}

async function vivariServeFrameRequest(event, route) {
  if (route.inheritClientId !== undefined) {
    vivariRouterState = bindPreviewFrame(vivariRouterState, route.inheritClientId, {
      port: route.port,
      kernelToken: route.kernelToken,
      updatedAtMs: Date.now(),
    });
    void persistPreviewRouterState(vivariBindingsStore, vivariRouterState);
  }
  try {
    const upstream = await fetch(new Request(VIVARI_VM_ORIGIN_BASE + String(route.port) + route.targetPathAndQuery, {
      headers: { 'x-vivari-kernel-token': route.kernelToken },
      redirect: 'manual',
      credentials: 'omit',
    }));
    const headers = new Headers();
    for (const name of ['content-type', 'content-length', 'cache-control', 'location', 'accept-ranges', 'content-range']) {
      const value = upstream.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    headers.set('cache-control', 'no-store');
    const init = { status: upstream.status, statusText: upstream.statusText, headers };
    if (event.request.method === 'HEAD') return new Response(null, init);
    return new Response(upstream.body, init);
  } catch {
    return new Response('The Vivari preview kernel is unreachable.', {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET' && request.method !== 'HEAD') return;
  const route = routePreviewFetch({
    url: request.url,
    mode: request.mode,
    clientId: typeof event.clientId === 'string' ? event.clientId : '',
    resultingClientId: typeof event.resultingClientId === 'string' ? event.resultingClientId : '',
    destination: request.destination,
  }, vivariRouterState);
  if (route.kind === 'bypass-to-network') return;
  if (route.kind === 'proxy-initial-bootstrap') {
    vivariRouterState = bindPreviewFrame(vivariRouterState, route.bindClientId, {
      port: route.port,
      kernelToken: route.kernelToken,
      updatedAtMs: Date.now(),
    });
    void persistPreviewRouterState(vivariBindingsStore, vivariRouterState);
    event.respondWith(vivariServeBootstrap(route));
    return;
  }
  event.respondWith(vivariServeFrameRequest(event, route));
});

self.addEventListener('message', (event) => {
  if (event.data === 'vivari-prune-bindings') {
    event.waitUntil?.(vivariPruneToLiveClients());
  }
});
`;

/** The complete root preview Service Worker: the serialized router library
 * followed by the SW-runtime glue (Cache Storage persistence, fetch
 * handler, prune lifecycle). Served verbatim at /sw.js as a module script. */
export function buildPreviewServiceWorkerScript(): string {
  return `${previewSwRouterLibraryScript()}\n${PREVIEW_SW_GLUE}`;
}
