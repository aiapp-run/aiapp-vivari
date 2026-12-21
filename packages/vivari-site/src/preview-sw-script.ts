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

const VIVARI_BOOTSTRAP_MAX_BYTES = 4 * 1024 * 1024;
const VIVARI_BOOTSTRAP_TIMEOUT_MS = 15000;
const VIVARI_FRAME_TIMEOUT_MS = 30000;

function vivariTimeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
}

async function vivariCancelBody(res) {
  if (res && res.body && typeof res.body.cancel === 'function') {
    await res.body.cancel().catch(() => {});
  }
}

async function vivariReadBoundedText(res, maxBytes) {
  const rawLength = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null;
  if (rawLength !== null) {
    const trimmed = rawLength.trim();
    if (!/^[0-9]+$/.test(trimmed)) {
      await vivariCancelBody(res);
      return null;
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      await vivariCancelBody(res);
      return null;
    }
  }
  if (!res.body || typeof res.body.getReader !== 'function' || typeof TextDecoder !== 'function') {
    const text = await res.text();
    const byteLen = typeof TextEncoder === 'function' ? new TextEncoder().encode(text).byteLength : text.length;
    if (byteLen > maxBytes) return null;
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let totalBytes = 0;
  const parts = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join('');
  } catch {
    await reader.cancel().catch(() => {});
    return null;
  } finally {
    reader.releaseLock();
  }
}

async function vivariServeBootstrap(route) {
  let upstream;
  try {
    const signal = vivariTimeoutSignal(VIVARI_BOOTSTRAP_TIMEOUT_MS);
    upstream = await fetch(vivariKernelRequest(route.port, vivariPathAndQueryOf(route.cleanUrl)), {
      headers: { 'x-vivari-kernel-token': route.kernelToken },
      cache: 'no-store',
      redirect: 'manual',
      credentials: 'omit',
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch {
    return new Response('The Vivari preview kernel is unreachable.', {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  if (
    !upstream ||
    String(upstream.type) === 'opaqueredirect' ||
    upstream.ok === false ||
    upstream.status < 200 ||
    upstream.status >= 300
  ) {
    await vivariCancelBody(upstream);
    return new Response('The Vivari preview kernel returned an invalid response.', {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  const html = await vivariReadBoundedText(upstream, VIVARI_BOOTSTRAP_MAX_BYTES);
  if (html === null) {
    return new Response('The Vivari preview kernel response exceeded the size limit.', {
      status: 502,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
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
    const signal = vivariTimeoutSignal(VIVARI_FRAME_TIMEOUT_MS);
    const upstream = await fetch(new Request(VIVARI_VM_ORIGIN_BASE + String(route.port) + route.targetPathAndQuery, {
      method: event.request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: { 'x-vivari-kernel-token': route.kernelToken },
      redirect: 'manual',
      credentials: 'omit',
    }), {
      cache: 'no-store',
      ...(signal !== undefined ? { signal } : {}),
    });
    const headers = new Headers();
    for (const name of ['content-type', 'content-length', 'cache-control', 'location', 'accept-ranges', 'content-range']) {
      const value = upstream.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    headers.set('cache-control', 'no-store');
    const init = { status: upstream.status, statusText: upstream.statusText, headers };
    if (event.request.method === 'HEAD') {
      await vivariCancelBody(upstream);
      return new Response(null, init);
    }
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
