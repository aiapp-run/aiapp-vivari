import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { EMBED_ALLOWED_ORIGINS_VAR, embedFrameAncestors, parseEmbedAllowedOrigins } from '../src/headers.ts';
import workerDefault, { handleVivariSiteRequest, type VivariSiteEnv } from '../src/worker.ts';
import { buildPreviewServiceWorkerScript } from '../src/preview-sw-script.ts';
import {
  bindPreviewFrame,
  bypassToNetwork,
  cleanBootstrapUrl,
  createPreviewRouterState,
  injectBootstrapStripScript,
  isPreviewFrameBinding,
  isReservedPreviewPath,
  isValidClientId,
  isValidKernelToken,
  isValidPort,
  parsePortParameter,
  persistPreviewRouterState,
  previewBootstrapStripScript,
  previewSwRouterLibraryScript,
  pruneDeadBindings,
  readBootstrapBinding,
  restorePreviewRouterState,
  routePreviewFetch,
  type PreviewFetchInput,
  type PreviewFrameBinding,
  type PreviewFrameBindingStore,
  type PreviewRouterState,
  type StoredPreviewFrameBinding,
} from '../src/preview-sw-router.ts';

const ORIGIN = 'https://vivari.aiapp.run';
const NO_ENV: VivariSiteEnv = {};
const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

function navigate(input: Partial<PreviewFetchInput>): PreviewFetchInput {
  return {
    url: `${ORIGIN}/`,
    mode: 'navigate',
    clientId: '',
    resultingClientId: '',
    destination: 'document',
    ...input,
  };
}

function stateWithBindings(bindings: Readonly<Record<string, PreviewFrameBinding>>): PreviewRouterState {
  let state = createPreviewRouterState(ORIGIN);
  for (const [clientId, binding] of Object.entries(bindings)) {
    state = bindPreviewFrame(state, clientId, binding);
  }
  return state;
}

const bindingAt = (port: number, token = 'kernel-token'): PreviewFrameBinding => ({
  port,
  kernelToken: token,
  updatedAtMs: 1_700_000_000_000,
});

function memoryStore(entries: StoredPreviewFrameBinding[]): PreviewFrameBindingStore & { saved: StoredPreviewFrameBinding[][] } {
  let current: StoredPreviewFrameBinding[] = [...entries];
  return {
    saved: [],
    async loadAll() {
      return [...current];
    },
    async saveAll(saved) {
      this.saved.push([...saved]);
      current = [...saved];
    },
  };
}

describe('vivari-site worker routes', () => {
  it('serves GET /health as 200 JSON with the app identity', async () => {
    const res = handleVivariSiteRequest(new Request(`${ORIGIN}/health`), NO_ENV);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(await res.json(), { ok: true, app: 'vivari' });
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('set-cookie'), null);
  });

  it('serves HEAD /health with no body but the same status and headers', async () => {
    const res = handleVivariSiteRequest(new Request(`${ORIGIN}/health`, { method: 'HEAD' }), NO_ENV);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '');
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
  });

  it('serves / and /studio/* with the Studio isolation header set', async () => {
    for (const pathname of ['/', '/studio', '/studio/', '/studio/deep/route']) {
      const res = handleVivariSiteRequest(new Request(`${ORIGIN}${pathname}`), NO_ENV);
      assert.equal(res.status, 200, pathname);
      assert.match(await res.text(), /Vivari Studio/);
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin', pathname);
      assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp', pathname);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', pathname);
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer', pathname);
      assert.equal(res.headers.get('x-frame-options'), 'DENY', pathname);
      assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8', pathname);
    }
  });

  it('serves /embed/* with the embedded isolation set and fails closed to frame-ancestors none', async () => {
    const res = handleVivariSiteRequest(new Request(`${ORIGIN}/embed/panel`), NO_ENV);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Vivari Embedded Runtime/);
    assert.equal(res.headers.get('document-isolation-policy'), 'isolate-and-require-corp');
    assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(res.headers.get('content-security-policy'), "frame-ancestors 'none'");
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), null);
  });

  it('embeds the validated allowlist into frame-ancestors when configured', async () => {
    const env: VivariSiteEnv = { [EMBED_ALLOWED_ORIGINS_VAR]: 'https://domon.ai, https://domon.aiapp.run,http://127.0.0.1:19690' };
    const res = handleVivariSiteRequest(new Request(`${ORIGIN}/embed`), env);
    assert.equal(
      res.headers.get('content-security-policy'),
      'frame-ancestors https://domon.ai https://domon.aiapp.run http://127.0.0.1:19690',
    );
    const rejectingEnv: VivariSiteEnv = { [EMBED_ALLOWED_ORIGINS_VAR]: '*, https://*.aiapp.run, garbage://x' };
    const rejecting = handleVivariSiteRequest(new Request(`${ORIGIN}/embed`), rejectingEnv);
    assert.equal(rejecting.headers.get('content-security-policy'), "frame-ancestors 'none'");
  });

  it('serves /sw.js as a root-allowed no-store script built from the router library', async () => {
    const res = handleVivariSiteRequest(new Request(`${ORIGIN}/sw.js`), NO_ENV);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(res.headers.get('service-worker-allowed'), '/');
    assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const script = await res.text();
    assert.equal(script, buildPreviewServiceWorkerScript());
    assert.ok(script.includes('function routePreviewFetch('));
    assert.ok(script.includes("addEventListener('fetch'"));
    assert.ok(script.includes('vivari-preview-frame-bindings-v1'));
    assert.ok(script.includes('history.replaceState'));
    assert.equal(/node:/i.test(script), false);
  });

  it('rejects non-GET/HEAD methods with 405 and Allow: GET, HEAD on every path', () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS'] as const) {
      const res = handleVivariSiteRequest(new Request(`${ORIGIN}/health`, { method }), NO_ENV);
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get('allow'), 'GET, HEAD');
      const rootRes = handleVivariSiteRequest(new Request(`${ORIGIN}/`, { method }), NO_ENV);
      assert.equal(rootRes.status, 405, method);
      assert.equal(rootRes.headers.get('allow'), 'GET, HEAD');
    }
  });

  it('returns 404 with baseline security headers for unknown paths', async () => {
    for (const pathname of ['/unknown', '/deep/path', '/studiox', '/embedx', '/sw.jsx', '/healthz', '/__vv-frame-bindings']) {
      const res = handleVivariSiteRequest(new Request(`${ORIGIN}${pathname}`), NO_ENV);
      assert.equal(res.status, 404, pathname);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', pathname);
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer', pathname);
      assert.equal(res.headers.get('cross-origin-opener-policy'), null, pathname);
      assert.equal(await res.text(), 'Not Found\n', pathname);
    }
  });

  it('exposes a Cloudflare-style default fetch handler delegating to the same handler', async () => {
    const res = await workerDefault.fetch(new Request(`${ORIGIN}/health`), NO_ENV);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, app: 'vivari' });
  });
});

describe('parseEmbedAllowedOrigins', () => {
  it('accepts canonical https origins and explicit loopback http origins', () => {
    assert.deepEqual(
      parseEmbedAllowedOrigins('https://domon.ai,https://domon.aiapp.run ,http://127.0.0.1:19690,http://localhost:3000'),
      ['https://domon.ai', 'https://domon.aiapp.run', 'http://127.0.0.1:19690', 'http://localhost:3000'],
    );
    assert.deepEqual(parseEmbedAllowedOrigins('https://domon.ai'), ['https://domon.ai']);
  });

  it('dedupes repeated origins and preserves first-seen order', () => {
    assert.deepEqual(
      parseEmbedAllowedOrigins('https://b.example,https://a.example,https://b.example'),
      ['https://b.example', 'https://a.example'],
    );
  });

  it('drops empty and invalid raw values without loosening the policy', () => {
    assert.deepEqual(parseEmbedAllowedOrigins(undefined), []);
    assert.deepEqual(parseEmbedAllowedOrigins(null), []);
    assert.deepEqual(parseEmbedAllowedOrigins(42), []);
    assert.deepEqual(parseEmbedAllowedOrigins(''), []);
    assert.deepEqual(parseEmbedAllowedOrigins('   ,  '), []);
  });

  it('rejects wildcards, paths, queries, hashes, userinfo, and non-canonical origins', () => {
    for (const raw of [
      '*',
      'https://*.aiapp.run',
      'http://*.aiapp.run',
      'https://domon.ai/embed',
      'https://domon.ai/?q=1',
      'https://domon.ai/#f',
      'https://user:pass@domon.ai',
      'domon.ai',
      '//domon.ai',
      'ftp://domon.ai',
      'http://intranet.example:8080',
      'http://domon.ai',
      'https://domon.ai/',
      'http://127.0.0.1',
      'http://127.0.0.1:0',
      'http://127.0.0.1:99999',
      'https://domon.ai\n',
      'https://domon.ai,x',
    ]) {
      const parsed = parseEmbedAllowedOrigins(raw);
      const droppedAll = parsed.length === 0;
      const onlyHttpsDomon = parsed.every((origin) => origin === 'https://domon.ai');
      assert.ok(
        droppedAll || (onlyHttpsDomon && parsed.length === 1),
        `expected strict rejection for ${JSON.stringify(raw)}, got ${JSON.stringify(parsed)}`,
      );
    }
  });
});

describe('embedFrameAncestors', () => {
  it('denies every framer on an empty allowlist and lists origins otherwise', () => {
    assert.equal(embedFrameAncestors([]), "frame-ancestors 'none'");
    assert.equal(embedFrameAncestors(['https://domon.ai']), 'frame-ancestors https://domon.ai');
    assert.equal(
      embedFrameAncestors(['https://domon.ai', 'http://127.0.0.1:19690']),
      'frame-ancestors https://domon.ai http://127.0.0.1:19690',
    );
  });
});

describe('preview-sw-router state and binding validators', () => {
  it('accepts only exact single origins for the serving origin', () => {
    assert.equal(createPreviewRouterState(ORIGIN).servingOrigin, ORIGIN);
    assert.equal(createPreviewRouterState('http://127.0.0.1:19690').servingOrigin, 'http://127.0.0.1:19690');
    for (const bad of ['https://vivari.aiapp.run/', 'https://vivari.aiapp.run/?x', 'https://vivari.aiapp.run#f', 'not a url', 'ftp://x', '']) {
      assert.throws(() => createPreviewRouterState(bad), bad);
    }
  });

  it('validates ports, tokens, and client ids strictly', () => {
    assert.equal(isValidPort(1), true);
    assert.equal(isValidPort(65535), true);
    for (const port of [0, 65536, 1.5, NaN, '5173', -1]) assert.equal(isValidPort(port), false);
    assert.equal(isValidKernelToken('abc'), true);
    for (const token of ['', 'a\nb', `${'x'.repeat(513)}`, null, 42]) assert.equal(isValidKernelToken(token), false);
    assert.equal(isValidClientId('client-a'), true);
    assert.equal(isValidClientId('A1_b:c.d'), true);
    for (const clientId of ['', '__proto__', 'constructor', 'prototype', 'a b', 'a/b', `${'x'.repeat(513)}`, 7]) {
      assert.equal(isValidClientId(clientId), false, String(clientId));
    }
  });

  it('binds only valid client ids and bindings, returning the same state otherwise', () => {
    const state = createPreviewRouterState(ORIGIN);
    const bound = bindPreviewFrame(state, 'client-a', bindingAt(5173));
    assert.notEqual(bound, state);
    assert.equal(bound.frameBindings.get('client-a')?.port, 5173);
    assert.equal(bindPreviewFrame(state, 'bad id', bindingAt(5173)), state);
    assert.equal(bindPreviewFrame(state, 'client-a', { port: 1, kernelToken: '', updatedAtMs: 1 }), state);
    assert.equal(isPreviewFrameBinding(bindingAt(3000, 'tok')), true);
    assert.equal(isPreviewFrameBinding({ port: 3000, kernelToken: 'tok' }), false);
  });
});

describe('preview-sw-router bootstrap and frame routing', () => {
  const bound = (): PreviewRouterState =>
    stateWithBindings({ 'client-a': bindingAt(5173, 'token-a'), 'client-b': bindingAt(3000, 'token-b') });

  it('binds the bootstrap navigation and reports the cleaned URL without any 302 dependency', () => {
    const state = createPreviewRouterState(ORIGIN);
    const route = routePreviewFetch(
      navigate({ url: `${ORIGIN}/?__vv_port=5173&__vv_kernel=tok-a`, resultingClientId: 'new-frame' }),
      state,
    );
    assert.equal(route.kind, 'proxy-initial-bootstrap');
    if (route.kind !== 'proxy-initial-bootstrap') return;
    assert.equal(route.port, 5173);
    assert.equal(route.kernelToken, 'tok-a');
    assert.equal(route.bindClientId, 'new-frame');
    assert.equal(route.cleanUrl, `${ORIGIN}/`);
  });

  it('keeps other query parameters while stripping only the two bootstrap keys', () => {
    const url = `${ORIGIN}/?__vv_port=3000&__vv_kernel=tok&keep=1&__vv_port=dup`;
    const parsed = new URL(url);
    assert.equal(readBootstrapBinding(parsed), null);
    const single = new URL(`${ORIGIN}/?__vv_port=3000&__vv_kernel=tok&keep=1`);
    const binding = readBootstrapBinding(single);
    assert.deepEqual(binding, { port: 3000, kernelToken: 'tok' });
    assert.equal(cleanBootstrapUrl(single), `${ORIGIN}/?keep=1`);
  });

  it('bypasses reserved surfaces even when they carry bootstrap parameters', () => {
    const state = createPreviewRouterState(ORIGIN);
    for (const pathname of ['/studio', '/studio/app', '/embed', '/embed/x', '/__vv-anything', '/sw.js', '/health']) {
      const route = routePreviewFetch(
        navigate({ url: `${ORIGIN}${pathname}?__vv_port=5173&__vv_kernel=t`, resultingClientId: 'cid' }),
        state,
      );
      assert.deepEqual(route, bypassToNetwork(), pathname);
      assert.equal(isReservedPreviewPath(pathname), true, pathname);
    }
    assert.equal(isReservedPreviewPath('/'), false);
    assert.equal(isReservedPreviewPath('/about'), false);
    assert.equal(isReservedPreviewPath('/src/main.js'), false);
  });

  it('routes two concurrent frames (ports 5173 and 3000) strictly by clientId', () => {
    const state = bound();
    for (const [clientId, port, token] of [
      ['client-a', 5173, 'token-a'],
      ['client-b', 3000, 'token-b'],
    ] as const) {
      for (const target of ['/', '/src/main.js', '/@vite/client', '/api/session', '/assets/logo.svg']) {
        const route = routePreviewFetch(navigate({ url: `${ORIGIN}${target}`, mode: 'no-cors', destination: '', clientId, resultingClientId: '' }), state);
        assert.equal(route.kind, 'proxy-frame-request', `${clientId}${target}`);
        if (route.kind !== 'proxy-frame-request') continue;
        assert.equal(route.port, port);
        assert.equal(route.kernelToken, token);
        assert.equal(route.targetPathAndQuery, target);
        assert.equal(route.inheritClientId, undefined);
      }
    }
  });

  it('inherits resultingClientId on navigations, reloads, and worker fetches', () => {
    const state = bound();
    const navigation = routePreviewFetch(
      navigate({ url: `${ORIGIN}/about`, clientId: 'client-a', resultingClientId: 'client-a-2' }),
      state,
    );
    assert.equal(navigation.kind, 'proxy-frame-request');
    if (navigation.kind !== 'proxy-frame-request') return;
    assert.equal(navigation.port, 5173);
    assert.equal(navigation.inheritClientId, 'client-a-2');

    const workerFetch = routePreviewFetch(
      navigate({ url: `${ORIGIN}/worker.js`, mode: 'same-origin', destination: 'worker', clientId: 'client-b', resultingClientId: 'worker-cid' }),
      state,
    );
    assert.equal(workerFetch.kind, 'proxy-frame-request');
    if (workerFetch.kind !== 'proxy-frame-request') return;
    assert.equal(workerFetch.port, 3000);
    assert.equal(workerFetch.inheritClientId, 'worker-cid');

    const subresource = routePreviewFetch(
      navigate({ url: `${ORIGIN}/x.js`, mode: 'no-cors', destination: '', clientId: 'client-b', resultingClientId: 'ignored' }),
      state,
    );
    assert.equal(subresource.kind, 'proxy-frame-request');
    if (subresource.kind !== 'proxy-frame-request') return;
    assert.equal(subresource.inheritClientId, undefined);
  });

  it('bypasses malformed, cross-origin, oversized, and unbound requests', () => {
    const state = bound();
    const bypassed: readonly PreviewFetchInput[] = [
      navigate({ url: 'https://other.example/x.js', clientId: 'client-a' }),
      navigate({ url: `${ORIGIN}/about`, clientId: 'unbound-frame' }),
      navigate({ url: `${ORIGIN}/about`, clientId: '' }),
      navigate({ url: `${ORIGIN}/about`, clientId: '__proto__' }),
      navigate({ url: 'not a url', clientId: 'client-a' }),
      navigate({ url: `https://${'a'.repeat(2100)}.example/`, clientId: 'client-a' }),
    ];
    for (const input of bypassed) {
      assert.deepEqual(routePreviewFetch(input, state), bypassToNetwork(), input.url);
    }
  });

  it('proxies websocket traffic for bound frames without client-id inheritance', () => {
    const state = bound();
    const route = routePreviewFetch(
      navigate({ url: `${ORIGIN}/vite-hmr`, mode: 'websocket', destination: 'websocket', clientId: 'client-a', resultingClientId: '' }),
      state,
    );
    assert.equal(route.kind, 'proxy-frame-request');
    if (route.kind !== 'proxy-frame-request') return;
    assert.equal(route.port, 5173);
    assert.equal(route.inheritClientId, undefined);
  });

  it('refuses malformed bootstrap parameters instead of binding them', () => {
    const state = createPreviewRouterState(ORIGIN);
    for (const query of [
      '?__vv_port=05173&__vv_kernel=t',
      '?__vv_port=0&__vv_kernel=t',
      '?__vv_port=65536&__vv_kernel=t',
      '?__vv_port=99999&__vv_kernel=t',
      '?__vv_port=abc&__vv_kernel=t',
      '?__vv_port=5173',
      '?__vv_kernel=t',
      '?__vv_port=5173&__vv_port=5174&__vv_kernel=t',
      '?__vv_port=5173&__vv_kernel=',
      `?__vv_port=5173&__vv_kernel=${'t'.repeat(513)}`,
      '?__vv_port=5173&__vv_kernel=bad%0Atoken',
    ]) {
      const route = routePreviewFetch(navigate({ url: `${ORIGIN}/${query}`, resultingClientId: 'cid' }), state);
      assert.deepEqual(route, bypassToNetwork(), query);
    }
  });
});

describe('preview-sw-router persistence and pruning', () => {
  it('round-trips bindings through the pluggable store and survives SW eviction', async () => {
    const store = memoryStore([]);
    const state = stateWithBindings({ 'client-a': bindingAt(5173, 'token-a'), 'client-b': bindingAt(3000, 'token-b') });
    await persistPreviewRouterState(store, state);
    assert.equal(store.saved.length, 1);
    const saved = store.saved[0];
    assert.ok(Array.isArray(saved));
    assert.deepEqual(
      saved.map((entry) => entry.clientId),
      ['client-a', 'client-b'],
    );
    const restored = await restorePreviewRouterState(store, ORIGIN);
    assert.equal(restored.frameBindings.get('client-a')?.port, 5173);
    assert.equal(restored.frameBindings.get('client-b')?.kernelToken, 'token-b');
    const afterEviction = routePreviewFetch(
      navigate({ url: `${ORIGIN}/`, mode: 'no-cors', destination: '', clientId: 'client-a' }),
      restored,
    );
    assert.equal(afterEviction.kind, 'proxy-frame-request');
    if (afterEviction.kind !== 'proxy-frame-request') return;
    assert.equal(afterEviction.port, 5173);
  });

  it('drops invalid persisted entries, duplicates, and prunes dead client ids', async () => {
    const store = memoryStore([
      { clientId: 'good-a', port: 5173, kernelToken: 'tok', updatedAtMs: 1 },
      { clientId: 'good-a', port: 3000, kernelToken: 'tok', updatedAtMs: 2 },
      { clientId: 'bad path', port: 1, kernelToken: 't', updatedAtMs: 1 },
      { clientId: 'good-b', port: 99999, kernelToken: 't', updatedAtMs: 1 },
      { clientId: 'good-c', port: 2, kernelToken: '', updatedAtMs: 1 },
    ]);
    const restored = await restorePreviewRouterState(store, ORIGIN);
    assert.equal(restored.frameBindings.size, 0);
    const validStore = memoryStore([{ clientId: 'good-a', port: 5173, kernelToken: 'tok', updatedAtMs: 1 }]);
    const valid = await restorePreviewRouterState(validStore, ORIGIN);
    const pruned = pruneDeadBindings(valid, new Set(['client-x']));
    assert.equal(pruned.frameBindings.size, 0);
    const kept = pruneDeadBindings(valid, new Set(['good-a']));
    assert.equal(kept.frameBindings.get('good-a')?.port, 5173);
    await persistPreviewRouterState(validStore, pruned);
    assert.deepEqual(validStore.saved[validStore.saved.length - 1], []);
  });

  it('tolerates a failing store without losing the in-memory state', async () => {
    const failing: PreviewFrameBindingStore = {
      async loadAll() {
        throw new Error('store down');
      },
      async saveAll() {
        throw new Error('store down');
      },
    };
    await assert.rejects(restorePreviewRouterState(failing, ORIGIN));
    const state = bindPreviewFrame(createPreviewRouterState(ORIGIN), 'client-a', bindingAt(5173));
    await assert.rejects(persistPreviewRouterState(failing, state));
    assert.equal(state.frameBindings.get('client-a')?.port, 5173);
  });
});

describe('preview bootstrap strip script', () => {
  it('strips exactly the two bootstrap keys and preserves everything else', () => {
    const cleanUrl = cleanBootstrapUrl(new URL(`${ORIGIN}/?__vv_port=5173&__vv_kernel=tok&keep=1`));
    const script = previewBootstrapStripScript(cleanUrl);
    assert.match(script, /^<script>history\.replaceState/);
    assert.match(script, /<\/script>$/);
    assert.ok(script.includes('/?keep=1'));
    assert.ok(!script.includes('__vv_port'));
    assert.ok(!script.includes('__vv_kernel'));
    const evaluated: string[] = [];
    const replaceState = (state: unknown, title: string, url: string): void => {
      evaluated.push(url);
    };
    const bareScript = script.replace(/^<script>/, '').replace(/<\/script>$/, '');
    new Function('history', bareScript)({ replaceState });
    assert.deepEqual(evaluated, ['/?keep=1']);
  });

  it('keeps attacker-controlled query values percent-encoded so no script-terminating sequence survives', () => {
    const malicious = '</script><script>alert(1)</script>';
    const cleanUrl = cleanBootstrapUrl(new URL(`${ORIGIN}/?__vv_port=5173&x=${encodeURIComponent(malicious)}`));
    const script = previewBootstrapStripScript(cleanUrl);
    assert.ok(!script.includes(malicious));
    assert.ok(!script.includes('</script><script>alert'));
    assert.ok(script.includes('%3C%2Fscript'));
    new Function('history', script.replace(/^<script>/, '').replace(/<\/script>$/, ''))({
      replaceState: (_s: unknown, _t: string, url: string) => {
        assert.equal(new URL(`${ORIGIN}${url}`).searchParams.get('x'), malicious);
      },
    });
  });

  it('preserves the hash and returns an empty script for unusable URLs', () => {
    const script = previewBootstrapStripScript(`${ORIGIN}/docs?a=1#/section`);
    assert.ok(script.includes('/docs?a=1#/section'));
    assert.equal(previewBootstrapStripScript('not a url'), '');
  });

  it('injects into <head>, falling back to <html>, falling back to prepend', () => {
    assert.equal(injectBootstrapStripScript('<html><head><title>t</title></head></html>', 'S'), '<html><head>S<title>t</title></head></html>');
    assert.equal(injectBootstrapStripScript('<html><body></body></html>', 'S'), '<html>S<body></body></html>');
    assert.equal(injectBootstrapStripScript('plain', 'S'), 'Splain');
    assert.equal(injectBootstrapStripScript('<HEAD><title>x</title></HEAD>', 'S'), '<HEAD>S<title>x</title></HEAD>');
  });
});

describe('generated preview service worker and library script', () => {
  it('assembles a self-contained browser library from the router functions that behaves identically', () => {
    const lib = previewSwRouterLibraryScript();
    assert.ok(lib.includes('function routePreviewFetch('));
    assert.ok(lib.includes('function bindPreviewFrame('));
    assert.ok(lib.includes('function previewBootstrapStripScript('));
    assert.equal(/node:/i.test(lib), false);
    const exposed = new Function(
      `${lib}\nreturn { routePreviewFetch, bindPreviewFrame, createPreviewRouterState, previewBootstrapStripScript, cleanBootstrapUrl };`,
    )() as {
      routePreviewFetch: typeof routePreviewFetch;
      bindPreviewFrame: typeof bindPreviewFrame;
      createPreviewRouterState: typeof createPreviewRouterState;
      previewBootstrapStripScript: typeof previewBootstrapStripScript;
      cleanBootstrapUrl: typeof cleanBootstrapUrl;
    };
    const sandboxState = exposed.createPreviewRouterState(ORIGIN);
    const boundState = exposed.bindPreviewFrame(sandboxState, 'client-a', bindingAt(5173, 'tok'));
    const route = exposed.routePreviewFetch(
      navigate({ url: `${ORIGIN}/widget.js`, mode: 'no-cors', destination: '', clientId: 'client-a' }),
      boundState,
    );
    assert.equal(route.kind, 'proxy-frame-request');
    if (route.kind !== 'proxy-frame-request') return;
    assert.equal(route.port, 5173);
    assert.equal(route.kernelToken, 'tok');
    const cleanUrl = exposed.cleanBootstrapUrl(new URL(`${ORIGIN}/?__vv_port=5173&__vv_kernel=tok`));
    assert.ok(exposed.previewBootstrapStripScript(cleanUrl).includes('history.replaceState'));
  });

  it('builds the complete service worker script: library plus glue, zero node references', () => {
    const script = buildPreviewServiceWorkerScript();
    assert.ok(script.startsWith('function isRecord('));
    assert.ok(script.includes("addEventListener('fetch'"));
    assert.ok(script.includes("addEventListener('activate'"));
    assert.ok(script.includes("addEventListener('message'"));
    assert.ok(script.includes('caches.open'));
    assert.ok(script.includes('respondWith'));
    assert.ok(script.includes('Service-Worker') === false);
    assert.equal(/require\s*\(\s*['"]node:/i.test(script), false);
    assert.equal(/from\s+['"]node:/i.test(script), false);
    assert.equal(/import\s*\(\s*['"]node:/i.test(script), false);
  });
});

describe('static zero-node: import graph and pstack hygiene over packages/vivari-site/src', () => {
  const sourceFiles = ['headers.ts', 'preview-sw-router.ts', 'preview-sw-script.ts', 'worker.ts'] as const;

  it('imports nothing from node:* in any src file (Workers + browser SW native)', () => {
    for (const file of sourceFiles) {
      const content = readFileSync(join(SRC_DIR, file), 'utf8');
      assert.equal(/from\s+['"]node:/i.test(content), false, `${file} imports node:*`);
      assert.equal(/import\s*\(\s*['"]node:/i.test(content), false, `${file} imports node:*`);
      assert.equal(/require\s*\(\s*['"]node:/i.test(content), false, `${file} imports node:*`);
    }
  });

  it('keeps the pstack redlines out of the src tree', () => {
    for (const file of sourceFiles) {
      const content = readFileSync(join(SRC_DIR, file), 'utf8');
      assert.equal(/\bas\s+any\b/.test(content), false, `${file} as any`);
      assert.equal(/\bas\s+unknown\s+as\b/.test(content), false, `${file} as unknown as`);
      assert.equal(/@ts-ignore/i.test(content), false, `${file} @ts-ignore`);
      assert.equal(/@ts-expect-error/i.test(content), false, `${file} @ts-expect-error`);
      assert.equal(content.includes('/home/'), false, `${file} /home/`);
      assert.equal(/console\.(log|debug|error)/.test(content), false, `${file} console`);
    }
  });

  it('declares only sibling-relative imports inside the package', () => {
    for (const file of sourceFiles) {
      const content = readFileSync(join(SRC_DIR, file), 'utf8');
      for (const match of content.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
        const specifier = match[1] ?? '';
        assert.ok(
          specifier.startsWith('./') || specifier.startsWith('../'),
          `${file} imports non-relative specifier ${specifier}`,
        );
        assert.ok(!specifier.includes('vivari-dsh-bundle'), `${file} crosses into the z4-owned bundle`);
      }
    }
  });
});
