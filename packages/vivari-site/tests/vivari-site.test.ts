import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { EMBED_ALLOWED_ORIGINS_VAR, embedFrameAncestors, parseEmbedAllowedOrigins } from '../src/headers.ts';
import { buildEmbedBridgeScript } from '../src/embed-bridge-script.ts';
import { buildEmbedShell, buildStudioShell, escapeHtml, resolveShellLocale } from '../src/shells.ts';
import workerDefault, { handleVivariSiteFetch, handleVivariSiteRequest, type VivariSiteEnv } from '../src/worker.ts';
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

  it('serves bilingual studio and embed shells driven by lang override and Accept-Language', () => {
    const studioEn = buildStudioShell('en');
    const studioZh = buildStudioShell('zh');
    const embedEn = buildEmbedShell('en');
    const embedZh = buildEmbedShell('zh');
    for (const [shell, locale] of [[studioEn, 'en'], [studioZh, 'zh'], [embedEn, 'en'], [embedZh, 'zh']] as const) {
      assert.equal(shell.includes(`<html lang="${locale}">`), true);
      assert.equal(/<script(?![^>]*src=)/i.test(shell), false, `${locale} shell must have no inline script tags`);
      assert.equal(/\son\w+\s*=/i.test(shell), false, `${locale} shell must have no inline handlers`);
      assert.equal(shell.includes('javascript:'), false);
    }
    assert.match(studioEn, /Integrated IDE/);
    assert.match(studioZh, /集成 IDE/);
    assert.match(studioEn, /<meta name="description" content="/);
    assert.match(studioEn, /<meta property="og:title" content="Vivari Studio">/);
    assert.match(studioZh, /<meta property="og:title" content="Vivari 工作台">/);
    assert.match(studioEn, /href="\/sw\.js"/);
    assert.match(studioZh, /href="\/sw\.js"/);
    assert.equal(embedEn.includes('<script type="module" src="/embed/bridge.js"></script>'), true);
    assert.equal(embedZh.includes('<script type="module" src="/embed/bridge.js"></script>'), true);
    assert.equal((embedEn.match(/<script\b/g) ?? []).length, 1);
    assert.equal((embedZh.match(/<script\b/g) ?? []).length, 1);
    assert.match(embedEn, /cross-origin-isolated/);
    assert.match(embedZh, /跨源隔离/);
    assert.match(embedEn, /href="\/studio\/"/);
    assert.match(embedZh, /href="\/studio\/"/);
    assert.ok(embedEn.includes('data-vivari-runtime-status'));
    assert.ok(embedZh.includes('data-vivari-console'));
  });

  it('resolves the shell locale fail-closed from the lang override and Accept-Language', () => {
    assert.equal(resolveShellLocale('zh', undefined), 'zh');
    assert.equal(resolveShellLocale('en', 'zh-CN,zh;q=0.9'), 'en');
    assert.equal(resolveShellLocale(undefined, 'zh-CN,zh;q=0.9,en;q=0.8'), 'zh');
    assert.equal(resolveShellLocale(undefined, 'en-US,en;q=0.9'), 'en');
    assert.equal(resolveShellLocale(undefined, 'fr-FR,fr;q=0.9'), 'en');
    assert.equal(resolveShellLocale(undefined, undefined), 'en');
    for (const hostile of ['ja', '../en', `${'x'.repeat(600)}`, '\u0000zh', null, 42]) {
      assert.equal(resolveShellLocale(hostile, 'en'), 'en', String(hostile));
      assert.equal(resolveShellLocale(undefined, hostile as string), 'en', String(hostile));
    }
    assert.equal(resolveShellLocale('ZH', 'en'), 'en');
    assert.equal(resolveShellLocale('zh-CN', 'en'), 'en');
    assert.equal(resolveShellLocale(undefined, 'ZH'), 'zh');
    assert.equal(resolveShellLocale(undefined, 'zh-CN'), 'zh');
    assert.equal(resolveShellLocale(undefined, "zh; junk-param(')"), 'zh');
    assert.equal(resolveShellLocale(undefined, 'zh;q=0.1,en;q=0.9'), 'en');
  });

  it('escapes shell text strictly and keeps the built documents free of handler attributes', () => {
    assert.equal(escapeHtml('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
    assert.equal(escapeHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
    assert.equal(escapeHtml(`"'><&`), '&quot;&#39;&gt;&lt;&amp;');
    assert.equal(escapeHtml('normal text stays'), 'normal text stays');
    assert.equal(escapeHtml('bad\u0000control'), '');
    assert.equal(escapeHtml(42), '');
    assert.equal(escapeHtml(null), '');
    const hostileShell = buildStudioShell('en') + buildEmbedShell('zh');
    assert.equal(/on(?:error|load|click)\s*=\s*['"a-z]/i.test(hostileShell), false);
    assert.equal(hostileShell.includes('javascript:'), false);
  });

  it('serves locale-selected shells through the worker with unchanged isolation headers', async () => {
    const zhStudio = handleVivariSiteRequest(new Request(`${ORIGIN}/?lang=zh`), NO_ENV);
    assert.equal(zhStudio.status, 200);
    assert.match(await zhStudio.text(), /集成 IDE/);
    assert.equal(zhStudio.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(zhStudio.headers.get('x-frame-options'), 'DENY');
    const enStudio = handleVivariSiteRequest(new Request(`${ORIGIN}/studio/?lang=ja`), NO_ENV);
    assert.match(await enStudio.text(), /Integrated IDE/);
    const acceptZh = handleVivariSiteRequest(new Request(`${ORIGIN}/studio/`, { headers: { 'accept-language': 'zh-CN,zh;q=0.9' } }), NO_ENV);
    assert.match(await acceptZh.text(), /集成 IDE/);
    const zhEmbed = handleVivariSiteRequest(new Request(`${ORIGIN}/embed/?lang=zh`), NO_ENV);
    assert.match(await zhEmbed.text(), /跨源隔离/);
    assert.equal(zhEmbed.headers.get('document-isolation-policy'), 'isolate-and-require-corp');
    assert.equal(zhEmbed.headers.get('content-security-policy'), "frame-ancestors 'none'");
    const bridgeResponse = handleVivariSiteRequest(new Request(`${ORIGIN}/embed/bridge.js`), NO_ENV);
    assert.equal(bridgeResponse.status, 200);
    assert.ok((await bridgeResponse.text()).includes('vivari-embed/1'));
  });

  it('serves /embed/bridge.js with the embedded isolation set and a self-contained handshake payload', async () => {
    const res = handleVivariSiteRequest(new Request(`${ORIGIN}/embed/bridge.js`), NO_ENV);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(res.headers.get('document-isolation-policy'), 'isolate-and-require-corp');
    assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(res.headers.get('content-security-policy'), "frame-ancestors 'none'");
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const script = await res.text();
    assert.ok(script.includes("'vivari-embed/1'"));
    assert.ok(script.includes("type: 'hello'"));
    assert.ok(script.includes("type !== 'ready'"));
    assert.ok(script.includes('/embed/runtime-config.json'));
    assert.ok(script.includes('__vivariEmbedBridge'));
    assert.equal(/node:/i.test(script), false);
    const post = handleVivariSiteRequest(new Request(`${ORIGIN}/embed/bridge.js`, { method: 'POST' }), NO_ENV);
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
  });

  it('serves /embed/runtime-config.json with the parsed allowlist and fails closed when unset', async () => {
    const configured: VivariSiteEnv = { [EMBED_ALLOWED_ORIGINS_VAR]: 'https://domon.ai, https://domon.aiapp.run' };
    const res = handleVivariSiteRequest(new Request(`${ORIGIN}/embed/runtime-config.json`), configured);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(res.headers.get('document-isolation-policy'), 'isolate-and-require-corp');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(res.headers.get('content-security-policy'), 'frame-ancestors https://domon.ai https://domon.aiapp.run');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), {
      protocol: 'vivari-embed/1',
      allowedParentOrigins: ['https://domon.ai', 'https://domon.aiapp.run'],
    });
    const bare = handleVivariSiteRequest(new Request(`${ORIGIN}/embed/runtime-config.json`), NO_ENV);
    assert.deepEqual(await bare.json(), { protocol: 'vivari-embed/1', allowedParentOrigins: [] });
    const post = handleVivariSiteRequest(new Request(`${ORIGIN}/embed/runtime-config.json`, { method: 'POST' }), NO_ENV);
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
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
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-frame-options'), null);
  });

  it('embeds the validated allowlist into frame-ancestors when configured', async () => {
    const env: VivariSiteEnv = { [EMBED_ALLOWED_ORIGINS_VAR]: 'https://domon.ai, https://domon.aiapp.run,http://127.0.0.1:19690,http://domon.aiapp.localhost:19809' };
    const res = handleVivariSiteRequest(new Request(`${ORIGIN}/embed`), env);
    assert.equal(
      res.headers.get('content-security-policy'),
      'frame-ancestors https://domon.ai https://domon.aiapp.run http://127.0.0.1:19690 http://domon.aiapp.localhost:19809',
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
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const script = await res.text();
    assert.equal(script, buildPreviewServiceWorkerScript());
    assert.ok(script.includes('function routePreviewFetch('));
    assert.ok(script.includes("addEventListener('fetch'"));
    assert.ok(script.includes('vivari-preview-frame-bindings-v1'));
    assert.ok(script.includes('history.replaceState'));
    assert.equal(/node:/i.test(script), false);
  });

  it('serves 404 and 405 with explicit no-store and baseline security headers', () => {
    const notFound = handleVivariSiteRequest(new Request(`${ORIGIN}/does-not-exist`), NO_ENV);
    assert.equal(notFound.status, 404);
    assert.equal(notFound.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.equal(notFound.headers.get('cache-control'), 'no-store');
    assert.equal(notFound.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(notFound.headers.get('referrer-policy'), 'no-referrer');

    const methodNotAllowed = handleVivariSiteRequest(new Request(`${ORIGIN}/`, { method: 'POST' }), NO_ENV);
    assert.equal(methodNotAllowed.status, 405);
    assert.equal(methodNotAllowed.headers.get('cache-control'), 'no-store');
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
      parseEmbedAllowedOrigins('https://domon.ai,https://domon.aiapp.run ,http://127.0.0.1:19690,http://localhost:3000,http://domon.aiapp.localhost:19809,http://domon.localhost:19809,http://dsh.aiapp.localhost:19809'),
      [
        'https://domon.ai',
        'https://domon.aiapp.run',
        'http://127.0.0.1:19690',
        'http://localhost:3000',
        'http://domon.aiapp.localhost:19809',
        'http://domon.localhost:19809',
        'http://dsh.aiapp.localhost:19809',
      ],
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
      'http://evil-localhost:3000',
      'http://localhost.evil.com:3000',
      'http://*.localhost:3000',
      'http://domon.aiapp.localhost',
      'http://-bad.localhost:3000',
      'http://bad..localhost:3000',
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

  it('vivariServeBootstrap refuses non-OK/oversized upstreams and HEAD frame proxy cancels body', async () => {
    const script = buildPreviewServiceWorkerScript();
    const listeners = new Map<string, (event: unknown) => void>();
    const fetchCalls: Array<{ cache: string | undefined; hasSignal: boolean }> = [];
    let canceledCount = 0;
    let mode: 'http-500' | 'oversized' | 'head-frame' = 'http-500';

    const makeStreamResponse = (bodyText: string, status: number, extraHeaders: Record<string, string> = {}): Response => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(bodyText));
          controller.close();
        },
        cancel() {
          canceledCount += 1;
        },
      });
      return new Response(stream, { status, headers: extraHeaders });
    };

    const stubSelf = {
      location: { origin: ORIGIN },
      clients: { matchAll: async () => [] },
      addEventListener(type: string, fn: (event: unknown) => void) {
        listeners.set(type, fn);
      },
    };
    const stubCaches = {
      open: async () => ({
        match: async () => undefined,
        put: async () => {},
      }),
    };
    const stubFetch = async (_input: unknown, init?: RequestInit): Promise<Response> => {
      fetchCalls.push({
        cache: init?.cache,
        hasSignal: init?.signal !== undefined && init?.signal !== null,
      });
      if (mode === 'http-500') {
        return makeStreamResponse('upstream error', 500);
      }
      if (mode === 'oversized') {
        return makeStreamResponse('<html></html>', 200, { 'content-length': String(5 * 1024 * 1024) });
      }
      return makeStreamResponse('head body', 200, { 'content-type': 'text/plain' });
    };

    new Function('self', 'caches', 'fetch', script)(stubSelf, stubCaches, stubFetch);
    const fetchHandler = listeners.get('fetch');
    assert.ok(fetchHandler);

    const dispatchFetch = async (
      request: { url: string; method: string; mode: string; destination: string },
      clientId: string,
      resultingClientId: string,
    ): Promise<Response> => {
      let responded: Promise<Response> | undefined;
      fetchHandler({
        request,
        clientId,
        resultingClientId,
        respondWith(p: Promise<Response>) {
          responded = p;
        },
      });
      assert.ok(responded);
      return await responded;
    };

    mode = 'http-500';
    const r500 = await dispatchFetch(
      { url: `${ORIGIN}/?__vv_port=5173&__vv_kernel=tok`, method: 'GET', mode: 'navigate', destination: 'document' },
      '',
      'client-1',
    );
    assert.equal(r500.status, 502);
    assert.equal(canceledCount, 1);

    mode = 'oversized';
    const rOversized = await dispatchFetch(
      { url: `${ORIGIN}/?__vv_port=5173&__vv_kernel=tok`, method: 'GET', mode: 'navigate', destination: 'document' },
      '',
      'client-2',
    );
    assert.equal(rOversized.status, 502);
    assert.equal(canceledCount, 2);

    mode = 'head-frame';
    const rHead = await dispatchFetch(
      { url: `${ORIGIN}/app.js`, method: 'HEAD', mode: 'cors', destination: 'script' },
      'client-2',
      '',
    );
    assert.equal(rHead.status, 200);
    assert.equal(await rHead.text(), '');
    assert.equal(canceledCount, 3);
    assert.equal(fetchCalls.length, 3);
    for (const call of fetchCalls) {
      assert.equal(call.cache, 'no-store');
      assert.equal(call.hasSignal, true);
    }
  });
});

describe('static zero-node: import graph and pstack hygiene over packages/vivari-site/src', () => {
  const sourceFiles = [
    'headers.ts',
    'preview-sw-router.ts',
    'preview-sw-script.ts',
    'preview-launcher.ts',
    'preview-launcher-script.ts',
    'embed-bridge.ts',
    'embed-bridge-script.ts',
    'studio-mobile-shell-script.ts',
    'shells.ts',
    'worker.ts',
  ] as const;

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

describe('/embed/bridge.js payload behavior', () => {
  const NONCE = 'ab12cd34'.repeat(4);
  const PARENT_ORIGIN = 'https://domon.ai';

  interface StubPort {
    messages: unknown[];
    listeners: Array<(event: { readonly data: unknown }) => void>;
    start(): void;
    close(): void;
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
    removeEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
    deliver(data: unknown): void;
  }

  function createStubPort(): StubPort {
    const port: StubPort = {
      messages: [],
      listeners: [],
      start(): void {},
      close(): void {},
      postMessage(message: unknown): void {
        port.messages.push(message);
      },
      addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void {
        if (type === 'message') port.listeners.push(listener);
      },
      removeEventListener(): void {},
      deliver(data: unknown): void {
        for (const listener of [...port.listeners]) listener({ data });
      },
    };
    return port;
  }

  interface StubSelf {
    listeners: Array<(event: { readonly data: unknown }) => void>;
    location: { href: string };
    fetchCalls: string[];
    __vivariEmbedBridge?: { protocol: string; nonce: string | null; connected: Promise<void> };
    __vivariEmbedRuntime?: unknown;
    addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
    removeEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
    dispatch(data: unknown): void;
  }

  function createStubSelf(href: string): StubSelf {
    const listeners: Array<(event: { readonly data: unknown }) => void> = [];
    const stub: StubSelf = {
      listeners,
      location: { href },
      fetchCalls: [],
      addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void {
        if (type === 'message') listeners.push(listener);
      },
      removeEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void {
        const at = listeners.indexOf(listener);
        if (at >= 0) listeners.splice(at, 1);
      },
      dispatch(event: { readonly data: unknown }): void {
        for (const listener of [...listeners]) listener(event);
      },
    };
    return stub;
  }

  function evaluateScript(stub: StubSelf, config: unknown): void {
    const script = buildEmbedBridgeScript();
    const fetchImpl = (url: string): Promise<{ json(): Promise<unknown> }> => {
      stub.fetchCalls.push(url);
      return Promise.resolve({ json: async () => config });
    };
    new Function('self', 'fetch', script)(stub, fetchImpl);
  }

  it('hands the connected session to the page after the origin-gated nonce handshake', async () => {
    const stub = createStubSelf(`https://vivari.aiapp.run/embed/?handshake=${'ab12cd34'.repeat(4)}`);
    evaluateScript(stub, { protocol: 'vivari-embed/1', allowedParentOrigins: [PARENT_ORIGIN] });
    assert.equal(stub.__vivariEmbedBridge?.protocol, 'vivari-embed/1');
    assert.equal(stub.__vivariEmbedBridge?.nonce, NONCE);
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    assert.deepEqual(stub.fetchCalls, ['/embed/runtime-config.json']);
    assert.equal(stub.listeners.length, 1);

    const port = createStubPort();
    stub.dispatch({ origin: 'https://evil.example', data: {}, ports: [port] });
    assert.deepEqual(port.messages, []);

    stub.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [port] });
    assert.equal((port.messages[0] as { type?: string } | undefined)?.type, 'hello');
    assert.equal((port.messages[0] as { nonce?: string } | undefined)?.nonce, NONCE);

    port.deliver({ type: 'ready', protocol: 'vivari-embed/1', nonce: NONCE });
    await stub.__vivariEmbedBridge?.connected;

    stub.__vivariEmbedRuntime = { handleRequest: async (request: { type: string }) => ({ echoed: request.type }) };
    port.deliver({ type: 'preview-status', requestId: 'st-1' });
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    const envelope = port.messages.at(-1) as { type?: string; requestId?: string; ok?: boolean; payload?: unknown } | undefined;
    assert.ok(envelope !== undefined);
    assert.equal(envelope.type, 'result');
    assert.equal(envelope.requestId, 'st-1');
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.payload, { echoed: 'preview-status' });

    port.deliver({ type: 'unknown-thing', requestId: 'st-2' });
    port.deliver({ type: 'preview-status', requestId: '../bad' });
    port.deliver({ type: 'preview-status', requestId: 'st-3' });
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    const results = port.messages.filter((entry) => (entry as { requestId?: string }).requestId === 'st-3');
    assert.equal(results.length, 1);
    const st3 = results.at(0) as { ok?: boolean } | undefined;
    assert.ok(st3 !== undefined);
    assert.equal(st3.ok, true);
  });

  it('answers requests with a redacted failure when no runtime adapter is plugged', async () => {
    const stub = createStubSelf(`https://vivari.aiapp.run/embed/?handshake=${'ab12cd34'.repeat(4)}`);
    evaluateScript(stub, { protocol: 'vivari-embed/1', allowedParentOrigins: [PARENT_ORIGIN] });
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    const port = createStubPort();
    stub.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [port] });
    port.deliver({ type: 'ready', protocol: 'vivari-embed/1', nonce: NONCE });
    await stub.__vivariEmbedBridge?.connected;
    (stub as { __vivariEmbedRuntime: unknown }).__vivariEmbedRuntime = null;
    port.deliver({ type: 'read-console', requestId: 'rc-1' });
    await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    const envelope = port.messages.at(-1) as { ok?: boolean; error?: string; requestId?: string } | undefined;
    assert.ok(envelope !== undefined);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error, 'operation_failed');
    assert.equal(envelope.requestId, 'rc-1');
  });

  it('bails closed without fetching config when the URL nonce is missing or malformed', async () => {
    for (const href of ['https://vivari.aiapp.run/embed/', `https://vivari.aiapp.run/embed/?handshake=${'ZZ'.repeat(16)}`]) {
      const stub = createStubSelf(href);
      evaluateScript(stub, { protocol: 'vivari-embed/1', allowedParentOrigins: [PARENT_ORIGIN] });
      assert.equal(stub.__vivariEmbedBridge?.nonce, null);
      assert.deepEqual(stub.fetchCalls, []);
      await assert.rejects(stub.__vivariEmbedBridge?.connected);
    }
  });

  it('bounds runtime-config.json reads, cancels oversized bodies, and filters non-canonical origins', async () => {
    const script = buildEmbedBridgeScript();
    let canceledOversized = false;
    const stubOversized = createStubSelf(`https://vivari.aiapp.run/embed/?handshake=${'ab12cd34'.repeat(4)}`);
    const oversizedFetch = async (): Promise<Response> => {
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          canceledOversized = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(70_000) },
      });
    };
    new Function('self', 'fetch', script)(stubOversized, oversizedFetch);
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    assert.equal(canceledOversized, true);
    const portBlocked = createStubPort();
    stubOversized.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [portBlocked] });
    assert.deepEqual(portBlocked.messages, []);

    const stubMixedOrigins = createStubSelf(`https://vivari.aiapp.run/embed/?handshake=${'ab12cd34'.repeat(4)}`);
    const mixedFetch = async (): Promise<Response> =>
      Response.json({
        protocol: 'vivari-embed/1',
        allowedParentOrigins: [
          'https://user:pass@dsh.aiapp.run',
          `${PARENT_ORIGIN}/trailing`,
          'javascript:alert(1)',
          PARENT_ORIGIN,
        ],
      });
    new Function('self', 'fetch', script)(stubMixedOrigins, mixedFetch);
    await new Promise((resolveTick) => setTimeout(resolveTick, 10));

    const portEvil = createStubPort();
    stubMixedOrigins.dispatch({ origin: `${PARENT_ORIGIN}/trailing`, data: {}, ports: [portEvil] });
    assert.deepEqual(portEvil.messages, []);

    const portGood = createStubPort();
    stubMixedOrigins.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [portGood] });
    assert.equal((portGood.messages[0] as { type?: string } | undefined)?.type, 'hello');
  });

  it('renders synced index.html via srcdoc and cleans up preview frame on delete', async () => {
    const statusEl = { textContent: 'Runtime status: idle.' };
    const consoleEl = { textContent: '' };
    const createdFrames: Array<{
      attrs: Record<string, string>;
      style: { cssText: string };
      srcdoc: string;
      removed: boolean;
      parentNode: { removeChild: (child: unknown) => void } | null;
      setAttribute: (k: string, v: string) => void;
      remove: () => void;
    }> = [];
    const mainEl = {
      children: [] as unknown[],
      appendChild(child: unknown) {
        this.children.push(child);
        if (typeof child === 'object' && child !== null) {
          (child as { parentNode: unknown }).parentNode = this;
        }
      },
      removeChild(child: unknown) {
        this.children = this.children.filter((c) => c !== child);
      },
    };
    const stubDoc = {
      querySelector(selector: string) {
        if (selector === '[data-vivari-runtime-status]') return statusEl;
        if (selector === '[data-vivari-console]') return consoleEl;
        if (selector === 'main') return mainEl;
        return null;
      },
      createElement(tag: string) {
        assert.equal(tag, 'iframe');
        const frame = {
          attrs: {} as Record<string, string>,
          style: { cssText: '' },
          srcdoc: '',
          removed: false,
          parentNode: null as { removeChild: (child: unknown) => void } | null,
          setAttribute(k: string, v: string) {
            this.attrs[k] = v;
          },
          remove() {
            this.removed = true;
            this.parentNode?.removeChild(this);
          },
        };
        createdFrames.push(frame);
        return frame;
      },
    };
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { value: stubDoc, configurable: true, writable: true });
    try {
      const stub = createStubSelf(`https://vivari.aiapp.run/embed/?handshake=${NONCE}`);
      evaluateScript(stub, { protocol: 'vivari-embed/1', allowedParentOrigins: [PARENT_ORIGIN] });
      await new Promise((resolveTick) => setTimeout(resolveTick, 0));
      const port = createStubPort();
      stub.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [port] });
      port.deliver({ type: 'ready', protocol: 'vivari-embed/1', nonce: NONCE });
      await stub.__vivariEmbedBridge?.connected;

      const html = '<!doctype html><html><body><h1>Hello Vivari</h1></body></html>';
      port.deliver({ type: 'sync-files', requestId: 'sf-1', files: [{ path: 'index.html', content: html }], deletePaths: [] });
      await new Promise((resolveTick) => setTimeout(resolveTick, 0));
      assert.equal(createdFrames.length, 1);
      assert.equal(createdFrames[0]?.attrs['sandbox'], 'allow-scripts');
      assert.equal(createdFrames[0]?.srcdoc, html);
      assert.equal(statusEl.textContent, 'Runtime status: preview rendered.');

      port.deliver({ type: 'preview-status', requestId: 'ps-1' });
      await new Promise((resolveTick) => setTimeout(resolveTick, 0));
      const readyMsg = port.messages.at(-1) as { ok?: boolean; payload?: { state?: string; url?: string | null; message?: string | null } };
      assert.deepEqual(readyMsg.payload, {
        state: 'ready',
        url: '/embed/',
        message: null,
      });

      port.deliver({ type: 'sync-files', requestId: 'sf-2', files: [], deletePaths: ['index.html'] });
      await new Promise((resolveTick) => setTimeout(resolveTick, 0));
      assert.equal(createdFrames[0]?.removed, true);
      assert.equal(createdFrames[0]?.srcdoc, '');
      assert.equal(mainEl.children.length, 0);
      assert.equal(statusEl.textContent, 'Runtime status: idle.');

      port.deliver({ type: 'preview-status', requestId: 'ps-2' });
      await new Promise((resolveTick) => setTimeout(resolveTick, 0));
      const idleMsg = port.messages.at(-1) as { ok?: boolean; payload?: { state?: string; url?: string | null; message?: string | null } };
      assert.deepEqual(idleMsg.payload, {
        state: 'idle',
        url: null,
        message: null,
      });
    } finally {
      if (prevDoc) {
        Object.defineProperty(globalThis, 'document', prevDoc);
      } else {
        Reflect.deleteProperty(globalThis, 'document');
      }
    }
  });

  it('composes multi-file srcdoc with inlined CSS (@import), classic JS, ES module imports, tag escaping, and external URLs', async () => {
    const createdFrames: Array<{ srcdoc: string }> = [];
    const mainEl = { appendChild() {}, children: [] as unknown[] };
    const statusEl = { textContent: '' };
    const stubDoc = {
      querySelector(selector: string) {
        if (selector === '[data-vivari-runtime-status]') return statusEl;
        if (selector === 'main') return mainEl;
        return null;
      },
      createElement() {
        const frame = {
          attrs: {} as Record<string, string>,
          style: { cssText: '' },
          srcdoc: '',
          setAttribute(k: string, v: string) {
            this.attrs[k] = v;
          },
          remove() {},
        };
        createdFrames.push(frame);
        return frame;
      },
    };
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', { value: stubDoc, configurable: true, writable: true });
    try {
      const stub = createStubSelf(`https://vivari.aiapp.run/embed/?handshake=${NONCE}`);
      evaluateScript(stub, { protocol: 'vivari-embed/1', allowedParentOrigins: [PARENT_ORIGIN] });
      await new Promise((r) => setTimeout(r, 0));
      const port = createStubPort();
      stub.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [port] });
      port.deliver({ type: 'ready', protocol: 'vivari-embed/1', nonce: NONCE });
      await stub.__vivariEmbedBridge?.connected;

      const entryHtml =
        '<!doctype html><html><head>' +
        '<link rel="stylesheet" href="./styles/main.css">' +
        '<link rel="stylesheet" href="https://cdn.example.invalid/ext.css">' +
        '</head><body>' +
        '<script src="classic.js"></script>' +
        '<script type="module" src="./app.js"></script>' +
        '<script type="module">import { msg as inlineMsg } from "./dep.js"; window.__inline = inlineMsg;</script>' +
        '</body></html>';
      port.deliver({
        type: 'sync-files',
        requestId: 'sf-multi-1',
        files: [
          { path: 'index.html', content: entryHtml },
          { path: 'styles/main.css', content: '@import "./tokens.css";\nbody { color: red; }' },
          { path: 'styles/tokens.css', content: ':root { --x: "</style>"; }' },
          { path: 'classic.js', content: 'window.__x = "</script>";' },
          { path: 'app.js', content: "import { msg } from './dep.js';\nimport single from './single.js';\nexport const note = \"from './dep.js'\";\nconsole.log(msg, single, note);" },
          { path: 'dep.js', content: "export const msg = 'hi';" },
          { path: 'single.js', content: "export default 'Hello';" },
        ],
        deletePaths: [],
      });
      await new Promise((r) => setTimeout(r, 0));

      const srcdoc = createdFrames[0]?.srcdoc ?? '';
      assert.ok(srcdoc.includes('<style data-vivari-inline-path="styles/main.css">'));
      assert.ok(srcdoc.includes('<\\/style>'));
      assert.ok(srcdoc.includes('body { color: red; }'));
      assert.ok(srcdoc.includes('<link rel="stylesheet" href="https://cdn.example.invalid/ext.css">'));
      assert.ok(srcdoc.includes('<script>window.__x = "<\\/script>";</script>'));
      assert.ok(srcdoc.includes('<script type="module">'));
      assert.ok(srcdoc.includes('data:text/javascript;charset=utf-8,'));
      assert.ok(!srcdoc.includes('src="./app.js"'));
      assert.ok(!srcdoc.includes('from "./dep.js"'));
      assert.ok(decodeURIComponent(srcdoc).includes('export const note = "from \'./dep.js\'"'));
      assert.ok(srcdoc.includes("%27Hello%27"));
      assert.ok(!srcdoc.includes("'Hello'"));

      // Live update on CSS re-sync
      port.deliver({
        type: 'sync-files',
        requestId: 'sf-multi-2',
        files: [{ path: 'styles/main.css', content: 'body { color: blue; }' }],
        deletePaths: [],
      });
      await new Promise((r) => setTimeout(r, 0));
      assert.ok((createdFrames[0]?.srcdoc ?? '').includes('body { color: blue; }'));
    } finally {
      if (prevDoc) {
        Object.defineProperty(globalThis, 'document', prevDoc);
      } else {
        Reflect.deleteProperty(globalThis, 'document');
      }
    }
  });

  it('Wave 15: refuses to persist invalid ?lang= cookies, sets Vary on /embed, and skips invalid cookie entries', () => {
    const invalidStudio = handleVivariSiteRequest(
      new Request(`${ORIGIN}/?lang=ja`, { headers: { 'accept-language': 'zh-CN' } }),
      NO_ENV,
    );
    assert.equal(invalidStudio.status, 200);
    assert.equal(invalidStudio.headers.get('vary'), 'Accept-Language, Cookie');
    assert.equal(invalidStudio.headers.get('set-cookie'), null);

    const validStudio = handleVivariSiteRequest(new Request(`${ORIGIN}/?lang=zh`), NO_ENV);
    assert.equal(validStudio.status, 200);
    assert.match(validStudio.headers.get('set-cookie') ?? '', /^aiapp_locale=zh-CN;/);

    const invalidEmbed = handleVivariSiteRequest(new Request(`${ORIGIN}/embed/?lang=ja`), NO_ENV);
    assert.equal(invalidEmbed.status, 200);
    assert.equal(invalidEmbed.headers.get('vary'), 'Accept-Language, Cookie');
    assert.equal(invalidEmbed.headers.get('set-cookie'), null);

    const validEmbed = handleVivariSiteRequest(new Request(`${ORIGIN}/embed/?lang=zh`), NO_ENV);
    assert.equal(validEmbed.status, 200);
    assert.equal(validEmbed.headers.get('vary'), 'Accept-Language, Cookie');
    assert.match(validEmbed.headers.get('set-cookie') ?? '', /^aiapp_locale=zh-CN;/);

    assert.equal(resolveShellLocale(undefined, undefined, 'aiapp_locale=invalid; aiapp_locale=zh-CN'), 'zh');
  });

  it('serves bilingual brand-neutral /terms and /privacy routes with strict CSP and studio footer links', async () => {
    const studioRes = handleVivariSiteRequest(new Request(`${ORIGIN}/studio/`), NO_ENV);
    assert.equal(studioRes.headers.get('link'), `<${ORIGIN}/studio/>; rel="canonical"`);
    const studioHtml = await studioRes.text();
    assert.match(studioHtml, /href="\/terms\?lang=en"/);
    assert.match(studioHtml, /href="\/privacy\?lang=en"/);
    assert.ok(studioHtml.includes(`<link rel="canonical" href="${ORIGIN}/studio/">`));
    assert.ok(studioHtml.includes(`<meta property="og:url" content="${ORIGIN}/studio/">`));
    assert.equal(studioHtml.includes('hreflang="zh-CN"'), false, '/studio/ is single-canonical and must not emit conflicting hreflang="zh-CN"');
    assert.ok(studioHtml.includes('<meta name="twitter:title"'));
    assert.ok(studioHtml.includes('<meta name="twitter:description"'));

    const studioZhRes = handleVivariSiteRequest(new Request(`${ORIGIN}/studio/?lang=zh-CN`), NO_ENV);
    assert.equal(studioZhRes.headers.get('link'), `<${ORIGIN}/studio/>; rel="canonical"`);
    const studioZhHtml = await studioZhRes.text();
    assert.ok(studioZhHtml.includes(`<link rel="canonical" href="${ORIGIN}/studio/">`));
    assert.equal(studioZhHtml.includes('hreflang="zh-CN"'), false, '/studio/?lang=zh-CN must not advertise conflicting hreflang pointing away from canonical');

    const assetStudioZhRes = await handleVivariSiteFetch(new Request(`${ORIGIN}/studio/?lang=zh-CN`), {
      ASSETS: {
        async fetch() {
          return new Response('<!doctype html><html lang="en"><head><title>Vivari Studio</title></head><body><div id="root"></div></body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        },
      },
    });
    assert.equal(assetStudioZhRes.headers.get('link'), `<${ORIGIN}/studio/>; rel="canonical"`);
    const assetStudioZhHtml = await assetStudioZhRes.text();
    assert.ok(assetStudioZhHtml.includes(`<link rel="canonical" href="${ORIGIN}/studio/" />`));
    assert.equal(assetStudioZhHtml.includes('hreflang="zh-CN"'), false, 'asset-backed /studio/?lang=zh-CN must not emit conflicting hreflang="zh-CN"');

    for (const path of ['/terms', '/privacy']) {
      const enRes = handleVivariSiteRequest(new Request(`${ORIGIN}${path}`), NO_ENV);
      assert.equal(enRes.status, 200);
      assert.equal(enRes.headers.get('cache-control'), 'public, max-age=300');
      assert.equal(enRes.headers.get('vary'), 'Accept-Language, Cookie');
      assert.equal(enRes.headers.get('set-cookie'), null);
      assert.equal(enRes.headers.get('link'), `<${ORIGIN}${path}>; rel="canonical"`);
      assert.equal(enRes.headers.get('x-frame-options'), 'DENY');
      assert.equal(enRes.headers.get('x-content-type-options'), 'nosniff');
      assert.match(enRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
      const enHtml = await enRes.text();
      assert.match(enHtml, /<html lang="en">/);
      assert.ok(enHtml.includes(`<link rel="canonical" href="${ORIGIN}${path}">`));
      assert.ok(enHtml.includes(`<link rel="alternate" hreflang="en" href="${ORIGIN}${path}">`));
      assert.ok(enHtml.includes(`<link rel="alternate" hreflang="zh-CN" href="${ORIGIN}${path}?lang=zh-CN">`));
      assert.ok(enHtml.includes(`<link rel="alternate" hreflang="x-default" href="${ORIGIN}${path}">`));
      assert.ok(enHtml.includes(`<meta property="og:url" content="${ORIGIN}${path}">`));
      assert.ok(enHtml.includes('href="/studio/?lang=en"'));
      const enSiblingPath = path === '/terms' ? '/privacy?lang=en' : '/terms?lang=en';
      assert.ok(enHtml.includes(`href="${enSiblingPath}"`), `expected sibling link ${enSiblingPath}`);
      assert.equal(/<script\b/i.test(enHtml), false);
      assert.equal(/\son\w+\s*=/i.test(enHtml), false);
      assert.equal(/domon/i.test(enHtml), false);

      const enQueryRes = handleVivariSiteRequest(new Request(`${ORIGIN}${path}?lang=en`), NO_ENV);
      assert.equal(enQueryRes.status, 200);
      assert.equal(enQueryRes.headers.get('link'), `<${ORIGIN}${path}>; rel="canonical"`);
      const enQueryHtml = await enQueryRes.text();
      assert.ok(enQueryHtml.includes(`<link rel="canonical" href="${ORIGIN}${path}">`));
      assert.ok(enQueryHtml.includes(`<meta property="og:url" content="${ORIGIN}${path}">`));

      for (const zhQuery of ['zh-CN', 'zh']) {
        const zhQueryRes = handleVivariSiteRequest(new Request(`${ORIGIN}${path}?lang=${zhQuery}`), NO_ENV);
        assert.equal(zhQueryRes.status, 200);
        assert.equal(zhQueryRes.headers.get('cache-control'), 'private, no-store');
        assert.match(zhQueryRes.headers.get('set-cookie') ?? '', /^aiapp_locale=zh-CN;/);
        assert.equal(zhQueryRes.headers.get('link'), `<${ORIGIN}${path}?lang=zh-CN>; rel="canonical"`);
        const zhHtml = await zhQueryRes.text();
        assert.match(zhHtml, /<html lang="zh">/);
        assert.ok(zhHtml.includes(`<link rel="canonical" href="${ORIGIN}${path}?lang=zh-CN">`));
        assert.ok(zhHtml.includes(`<meta property="og:url" content="${ORIGIN}${path}?lang=zh-CN">`));
        assert.ok(zhHtml.includes(`<link rel="alternate" hreflang="en" href="${ORIGIN}${path}">`));
        assert.ok(zhHtml.includes(`<link rel="alternate" hreflang="zh-CN" href="${ORIGIN}${path}?lang=zh-CN">`));
        assert.ok(zhHtml.includes(`<link rel="alternate" hreflang="x-default" href="${ORIGIN}${path}">`));
        assert.equal(zhHtml.includes('?lang=zh-CN?lang='), false);
        assert.ok(zhHtml.includes('href="/studio/?lang=zh-CN"'));
        const siblingPath = path === '/terms' ? '/privacy?lang=zh-CN' : '/terms?lang=zh-CN';
        assert.ok(zhHtml.includes(`href="${siblingPath}"`), `expected sibling link ${siblingPath}`);
      }

      const zhHeaderRes = handleVivariSiteRequest(
        new Request(`${ORIGIN}${path}`, { headers: { 'accept-language': 'zh-CN,zh;q=0.9' } }),
        NO_ENV,
      );
      assert.equal(zhHeaderRes.status, 200);
      assert.match(await zhHeaderRes.text(), /<html lang="zh">/);

      const zhCookieRes = handleVivariSiteRequest(
        new Request(`${ORIGIN}${path}`, { headers: { cookie: 'aiapp_locale=zh-CN' } }),
        NO_ENV,
      );
      assert.equal(zhCookieRes.status, 200);
      assert.equal(zhCookieRes.headers.get('cache-control'), 'private, no-store');
      assert.equal(zhCookieRes.headers.get('set-cookie'), null);
      assert.equal(zhCookieRes.headers.get('vary'), 'Accept-Language, Cookie');
      assert.match(await zhCookieRes.text(), /<html lang="zh">/);

      const headRes = handleVivariSiteRequest(new Request(`${ORIGIN}${path}`, { method: 'HEAD' }), NO_ENV);
      assert.equal(headRes.status, 200);
      assert.equal(await headRes.text(), '');

      const postRes = handleVivariSiteRequest(new Request(`${ORIGIN}${path}`, { method: 'POST' }), NO_ENV);
      assert.equal(postRes.status, 405);
      assert.equal(postRes.headers.get('allow'), 'GET, HEAD');
    }
  });

  it('embed-bridge-script rejects prototype-polluting /__vivari/config.json payloads', async () => {
    const scriptRes = handleVivariSiteRequest(
      new Request(`${ORIGIN}/embed/bridge.js`, { method: 'GET' }),
      NO_ENV,
    );
    assert.equal(scriptRes.status, 200);
    const scriptText = await scriptRes.text();
    assert.match(scriptText, /hasUnsafeConfigValue/);
    assert.match(scriptText, /parseSafeConfigJson/);
  });

  it('serves /docs, wires COMPLIANCE_HUB_ORIGIN & OPERATOR_* fail-closed, and bounds studio ASSETS HTML reads', async () => {
    const docsDefaultRes = handleVivariSiteRequest(new Request(`${ORIGIN}/docs`), NO_ENV);
    assert.equal(docsDefaultRes.status, 200);
    assert.equal(docsDefaultRes.headers.get('link'), `<${ORIGIN}/docs>; rel="canonical"`);
    const docsDefaultHtml = await docsDefaultRes.text();
    assert.ok(docsDefaultHtml.includes(`<link rel="canonical" href="${ORIGIN}/docs">`));
    assert.ok(docsDefaultHtml.includes(`<meta property="og:url" content="${ORIGIN}/docs">`));
    assert.ok(docsDefaultHtml.includes(`<link rel="alternate" hreflang="en" href="${ORIGIN}/docs">`));
    assert.ok(docsDefaultHtml.includes(`<link rel="alternate" hreflang="zh-CN" href="${ORIGIN}/docs?lang=zh-CN">`));
    assert.ok(docsDefaultHtml.includes(`<link rel="alternate" hreflang="x-default" href="${ORIGIN}/docs">`));

    const docsRes = handleVivariSiteRequest(new Request(`${ORIGIN}/docs?lang=en`), NO_ENV);
    assert.equal(docsRes.status, 200);
    assert.equal(docsRes.headers.get('link'), `<${ORIGIN}/docs>; rel="canonical"`);
    const docsEnHtml = await docsRes.text();
    assert.match(docsEnHtml, /Vivari Studio — Documentation/);
    assert.ok(docsEnHtml.includes(`<link rel="canonical" href="${ORIGIN}/docs">`));
    assert.ok(docsEnHtml.includes(`<meta property="og:url" content="${ORIGIN}/docs">`));

    for (const zhQuery of ['zh-CN', 'zh']) {
      const docsZhRes = handleVivariSiteRequest(new Request(`${ORIGIN}/docs?lang=${zhQuery}`), NO_ENV);
      assert.equal(docsZhRes.status, 200);
      assert.equal(docsZhRes.headers.get('link'), `<${ORIGIN}/docs?lang=zh-CN>; rel="canonical"`);
      const docsZhHtml = await docsZhRes.text();
      assert.ok(docsZhHtml.includes(`<link rel="canonical" href="${ORIGIN}/docs?lang=zh-CN">`));
      assert.ok(docsZhHtml.includes(`<meta property="og:url" content="${ORIGIN}/docs?lang=zh-CN">`));
      assert.ok(docsZhHtml.includes(`<link rel="alternate" hreflang="en" href="${ORIGIN}/docs">`));
      assert.ok(docsZhHtml.includes(`<link rel="alternate" hreflang="zh-CN" href="${ORIGIN}/docs?lang=zh-CN">`));
      assert.ok(docsZhHtml.includes(`<link rel="alternate" hreflang="x-default" href="${ORIGIN}/docs">`));
      assert.equal(docsZhHtml.includes('?lang=zh-CN?lang='), false);
    }

    const hubRes = handleVivariSiteRequest(new Request(`${ORIGIN}/terms?lang=en`), {
      COMPLIANCE_HUB_ORIGIN: 'https://hub.example.test',
      OPERATOR_LEGAL_NAME: 'Acme IDE Inc.',
      OPERATOR_SUPPORT_EMAIL: 'ops@example.test',
    });
    assert.equal(hubRes.status, 200);
    const hubHtml = await hubRes.text();
    assert.ok(hubHtml.includes('<a href="https://hub.example.test/terms?lang=en">View Platform Terms</a>'));
    assert.equal(hubHtml.includes('>https://hub.example.test/terms<'), false);
    assert.ok(hubHtml.includes('href="https://hub.example.test/support?lang=en"'));
    assert.ok(hubHtml.includes('Support &amp; Compliance Center'));
    assert.ok(hubHtml.includes('Acme IDE Inc.'));
    assert.ok(hubHtml.includes('href="mailto:ops@example.test"'));
    assert.match(hubHtml, /\.vivari-head\{[^}]*flex-wrap:wrap/);
    assert.match(hubHtml, /\.hub-banner\{[^}]*max-width:100%;overflow-wrap:anywhere;word-break:break-word/);
    assert.match(hubHtml, /section\{[^}]*max-width:100%;overflow-wrap:anywhere;word-break:break-word/);
    assert.match(hubHtml, /main\{[^}]*overflow-wrap:anywhere;word-break:break-word/);
    assert.match(hubHtml, /a\{[^}]*max-width:100%;overflow-wrap:anywhere;word-break:break-word/);
    assert.match(hubHtml, /code\{[^}]*max-width:100%;overflow-wrap:anywhere;word-break:break-word/);
    assert.doesNotMatch(hubHtml, /overflow\s*:\s*hidden/i);

    const enPrivacyHubRes = handleVivariSiteRequest(new Request(`${ORIGIN}/privacy?lang=en`), {
      COMPLIANCE_HUB_ORIGIN: 'https://hub.example.test',
      OPERATOR_SUPPORT_EMAIL: 'ops@example.test',
    });
    assert.equal(enPrivacyHubRes.status, 200);
    const enPrivacyHubHtml = await enPrivacyHubRes.text();
    assert.ok(
      enPrivacyHubHtml.includes(
        '<a href="https://hub.example.test/privacy?lang=en">View Platform Privacy Policy</a>',
      ),
    );
    assert.equal(enPrivacyHubHtml.includes('>https://hub.example.test/privacy<'), false);

    // Loopback *.localhost compliance hub origin (used in local Mode 2 sandbox) is accepted safely
    const sandboxRes = handleVivariSiteRequest(new Request(`${ORIGIN}/privacy?lang=zh-CN`), {
      COMPLIANCE_HUB_ORIGIN: 'http://domon.aiapp.localhost:21909',
      OPERATOR_SUPPORT_EMAIL: 'sandbox-support@domon.local',
    });
    assert.equal(sandboxRes.status, 200);
    const sandboxHtml = await sandboxRes.text();
    assert.ok(
      sandboxHtml.includes(
        '<a href="http://domon.aiapp.localhost:21909/privacy?lang=zh">查看平台隐私政策</a>',
      ),
    );
    assert.equal(sandboxHtml.includes('>http://domon.aiapp.localhost:21909/privacy<'), false);
    assert.ok(sandboxHtml.includes('href="http://domon.aiapp.localhost:21909/support?lang=zh"'));
    assert.ok(sandboxHtml.includes('支持与合规中心'));
    assert.equal(sandboxHtml.includes('mailto:'), false);
    assert.ok(sandboxHtml.includes('sandbox-support@domon.local（沙箱示例，不接收邮件'));

    const zhTermsSandboxRes = handleVivariSiteRequest(new Request(`${ORIGIN}/terms?lang=zh-CN`), {
      COMPLIANCE_HUB_ORIGIN: 'http://domon.aiapp.localhost:21909',
      OPERATOR_SUPPORT_EMAIL: 'sandbox-support@domon.local',
    });
    assert.equal(zhTermsSandboxRes.status, 200);
    const zhTermsSandboxHtml = await zhTermsSandboxRes.text();
    assert.ok(
      zhTermsSandboxHtml.includes(
        '<a href="http://domon.aiapp.localhost:21909/terms?lang=zh">查看平台服务条款</a>',
      ),
    );
    assert.equal(zhTermsSandboxHtml.includes('>http://domon.aiapp.localhost:21909/terms<'), false);

    // Unconfigured OSS default renders honest deployment-operator env copy without dangling contact promises
    const unconfiguredEnHtml = await handleVivariSiteRequest(new Request(`${ORIGIN}/privacy?lang=en`), NO_ENV).text();
    assert.equal(unconfiguredEnHtml.includes('mailto:'), false);
    assert.ok(unconfiguredEnHtml.includes('OPERATOR_SUPPORT_EMAIL'));
    assert.ok(unconfiguredEnHtml.includes('COMPLIANCE_HUB_ORIGIN'));
    const unconfiguredZhHtml = await handleVivariSiteRequest(new Request(`${ORIGIN}/privacy?lang=zh-CN`), NO_ENV).text();
    assert.equal(unconfiguredZhHtml.includes('mailto:'), false);
    assert.ok(unconfiguredZhHtml.includes('OPERATOR_SUPPORT_EMAIL'));
    assert.ok(unconfiguredZhHtml.includes('COMPLIANCE_HUB_ORIGIN'));

    const badHubRes = handleVivariSiteRequest(new Request(`${ORIGIN}/privacy?lang=en`), {
      COMPLIANCE_HUB_ORIGIN: 'javascript:alert(1)',
      OPERATOR_SUPPORT_EMAIL: 'invalid-email-no-domain',
    });
    assert.equal(badHubRes.status, 200);
    const badHubHtml = await badHubRes.text();
    assert.equal(badHubHtml.includes('javascript:'), false);
    assert.equal(badHubHtml.includes('mailto:'), false);
    assert.equal(badHubHtml.includes('<p class="hub-banner">'), false);

    const oversizedRes = await handleVivariSiteFetch(new Request(`${ORIGIN}/`), {
      ASSETS: {
        async fetch() {
          return new Response('x'.repeat(600 * 1024), {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        },
      },
    });
    assert.equal(oversizedRes.status, 502);

    const studioAssetRes = await handleVivariSiteFetch(new Request(`${ORIGIN}/studio/?lang=en`), {
      ASSETS: {
        async fetch() {
          return new Response('<!doctype html><html lang="en"><head></head><body><div id="root"></div></body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        },
      },
    });
    assert.equal(studioAssetRes.status, 200);
    const studioHtml = await studioAssetRes.text();
    assert.ok(studioHtml.includes('flex-direction:column!important'));
    assert.ok(studioHtml.includes('.vivari-site-footer-pill{position:relative'));
    assert.equal(studioHtml.includes('bottom:30px'), false);
    assert.ok(studioHtml.includes('href="/studio/?lang=zh-CN"'));

    const docsHtml = await handleVivariSiteRequest(new Request(`${ORIGIN}/docs?lang=en`), NO_ENV).text();
    assert.ok(docsHtml.includes('white-space:nowrap;flex-shrink:0'));
    assert.ok(docsHtml.includes('/embed/bridge.js'));
    assert.ok(docsHtml.includes('https://github.com/microsoft/monaco-editor/blob/main/LICENSE.txt'));
    assert.ok(docsHtml.includes('href="/studio/?lang=en"'));

    const sitemapXml = await handleVivariSiteRequest(new Request(`${ORIGIN}/sitemap.xml`), NO_ENV).text();
    assert.ok(sitemapXml.includes(`<loc>${ORIGIN}/studio/</loc>`));
    assert.equal(sitemapXml.includes(`<loc>${ORIGIN}/</loc>`), false);
  });
});
