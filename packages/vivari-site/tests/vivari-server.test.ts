import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { connect, type Socket } from 'node:net';
import { EMBED_ALLOWED_ORIGINS_VAR } from '../src/headers.ts';
import {
  resolveVivariRequestOrigin,
  serveVivariRequest,
  startVivariSiteServer,
  writeNodeResponse,
  type VivariSiteServer,
} from '../src/server.ts';
import { handleVivariSiteRequest, type VivariSiteEnv } from '../src/worker.ts';
import { parseTestPortBand, readTestPortBand } from './test-port-band.ts';

const TEST_PORT_BAND = readTestPortBand(3);
const FIXED_PORT = TEST_PORT_BAND.start;
const SECOND_PORT = FIXED_PORT + 1;
const THIRD_PORT = FIXED_PORT + 2;
const ALLOWLIST = 'https://domon.ai, https://domon.aiapp.run';

let fixedServer: VivariSiteServer;
let secondServer: VivariSiteServer;

before(async () => {
  fixedServer = await startVivariSiteServer({ port: FIXED_PORT, embedAllowedOrigins: ALLOWLIST });
  secondServer = await startVivariSiteServer({ port: SECOND_PORT });
});

after(async () => {
  await fixedServer.close();
  await secondServer.close();
});

function readRawResponse(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('raw socket response timed out'));
    }, 5000);
    timer.unref();
    let raw = '';
    socket.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    socket.on('close', () => {
      clearTimeout(timer);
      resolve(raw);
    });
    socket.on('error', (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('startVivariSiteServer binding', () => {
  it('binds the explicit seat port on 127.0.0.1 and reports the exact origin', () => {
    assert.equal(fixedServer.port, FIXED_PORT);
    assert.equal(fixedServer.origin, `http://127.0.0.1:${FIXED_PORT}`);
  });

  it('binds the second explicit seat port with a concrete reported origin', () => {
    assert.equal(secondServer.port, SECOND_PORT);
    assert.equal(secondServer.origin, `http://127.0.0.1:${SECOND_PORT}`);
  });

  it('supports the ephemeral port 0 with a concrete reported origin', async () => {
    const ephemeral = await startVivariSiteServer({ port: 0 });
    try {
      assert.ok(ephemeral.port >= 1 && ephemeral.port <= 65535);
      assert.equal(ephemeral.origin, `http://127.0.0.1:${ephemeral.port}`);
    } finally {
      await ephemeral.close();
    }
  });

  it('rejects ports outside 0..65535 before binding anything', async () => {
    for (const port of [-1, 65536, 1.5, NaN]) {
      await assert.rejects(startVivariSiteServer({ port }), Error);
    }
  });

  it('requires an explicit valid test port band with enough consecutive ports', () => {
    assert.deepEqual(parseTestPortBand('19950-19959', 3), { start: 19950, end: 19959 });
    assert.throws(() => parseTestPortBand(undefined, 1), /AIAPP_TEST_PORT_BAND is required/);
    assert.throws(() => parseTestPortBand('65534-65536', 1), /ports 1-65535/);
    assert.throws(() => parseTestPortBand('19950-19951', 3), /3 consecutive ports required/);
  });
});

describe('local HTTP parity over real TCP', () => {
  it('serves GET /health as 200 JSON with the app identity', async () => {
    const res = await fetch(`${fixedServer.origin}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(await res.json(), { ok: true, app: 'vivari' });
  });

  it('serves / and /studio/ with the Studio isolation headers', async () => {
    for (const pathname of ['/', '/studio/']) {
      const res = await fetch(`${fixedServer.origin}${pathname}`);
      assert.equal(res.status, 200, pathname);
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin', pathname);
      assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp', pathname);
      assert.equal(res.headers.get('x-frame-options'), 'DENY', pathname);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', pathname);
    }
  });

  it('serves bilingual studio and embed shells over TCP with unchanged isolation headers', async () => {
    const zhStudio = await fetch(`${fixedServer.origin}/?lang=zh`);
    assert.equal(zhStudio.status, 200);
    assert.match(await zhStudio.text(), /集成 IDE/);
    assert.equal(zhStudio.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.equal(zhStudio.headers.get('x-frame-options'), 'DENY');
    const acceptZh = await fetch(`${fixedServer.origin}/studio/`, { headers: { 'accept-language': 'zh-CN,zh;q=0.9' } });
    assert.match(await acceptZh.text(), /集成 IDE/);
    const fallback = await fetch(`${fixedServer.origin}/?lang=ja`);
    assert.match(await fallback.text(), /Integrated IDE/);
    const zhEmbed = await fetch(`${fixedServer.origin}/embed/?lang=zh`);
    assert.equal(zhEmbed.status, 200);
    assert.match(await zhEmbed.text(), /跨源隔离/);
    assert.equal(zhEmbed.headers.get('document-isolation-policy'), 'isolate-and-require-corp');
    assert.equal(zhEmbed.headers.get('content-security-policy'), 'frame-ancestors https://domon.ai https://domon.aiapp.run');
  });

  it('rejects POST /embed/?lang=zh with 405 while keeping GET bilingual', async () => {
    const post = await fetch(`${fixedServer.origin}/embed/?lang=zh`, { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
  });

  it('serves /embed/bridge.js over TCP with the embedded isolation set and no-store', async () => {
    const res = await fetch(`${fixedServer.origin}/embed/bridge.js`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(res.headers.get('document-isolation-policy'), 'isolate-and-require-corp');
    assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(res.headers.get('content-security-policy'), 'frame-ancestors https://domon.ai https://domon.aiapp.run');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.text();
    assert.ok(body.includes("'vivari-embed/1'"));
    assert.ok(body.includes("redirect: 'manual'"));
    assert.ok(body.includes("opaqueredirect"));
    assert.equal(/node:/i.test(body), false);
    const head = await fetch(`${fixedServer.origin}/embed/bridge.js`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal(head.headers.get('cache-control'), 'no-store');
    const post = await fetch(`${fixedServer.origin}/embed/bridge.js`, { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
  });

  it('serves /embed/runtime-config.json over TCP with the configured allowlist', async () => {
    const res = await fetch(`${fixedServer.origin}/embed/runtime-config.json`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(res.headers.get('document-isolation-policy'), 'isolate-and-require-corp');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), {
      protocol: 'vivari-embed/1',
      allowedParentOrigins: ['https://domon.ai', 'https://domon.aiapp.run'],
    });
    const bare = await fetch(`${secondServer.origin}/embed/runtime-config.json`);
    assert.equal(bare.status, 200);
    assert.deepEqual(await bare.json(), { protocol: 'vivari-embed/1', allowedParentOrigins: [] });
    const post = await fetch(`${fixedServer.origin}/embed/runtime-config.json`, { method: 'POST' });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD');
  });

  it('serves /embed/ with the embedded isolation set and the validated allowlist', async () => {
    const res = await fetch(`${fixedServer.origin}/embed/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('document-isolation-policy'), 'isolate-and-require-corp');
    assert.equal(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
    assert.equal(
      res.headers.get('content-security-policy'),
      'frame-ancestors https://domon.ai https://domon.aiapp.run',
    );
  });

  it('fails the embed allowlist closed to frame-ancestors none when unset', async () => {
    const res = await fetch(`${secondServer.origin}/embed/`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), "frame-ancestors 'none'");
    assert.equal(res.headers.get('document-isolation-policy'), 'isolate-and-require-corp');
  });

  it('serves GET and HEAD /sw.js with the root service worker headers', async () => {
    const get = await fetch(`${fixedServer.origin}/sw.js`);
    assert.equal(get.status, 200);
    assert.equal(get.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(get.headers.get('service-worker-allowed'), '/');
    assert.equal(get.headers.get('cache-control'), 'no-store');
    assert.ok((await get.text()).includes('function routePreviewFetch('));
    const head = await fetch(`${fixedServer.origin}/sw.js`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('service-worker-allowed'), '/');
    assert.equal(head.headers.get('cache-control'), 'no-store');
    assert.equal(await head.text(), '');
  });

  it('answers POST /sw.js with 405 and Allow: GET, HEAD', async () => {
    const res = await fetch(`${fixedServer.origin}/sw.js`, { method: 'POST' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, HEAD');
  });

  it('answers GET /nope with 404 and baseline headers', async () => {
    const res = await fetch(`${fixedServer.origin}/nope`);
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('cross-origin-opener-policy'), null);
  });

  it('answers requests with bodies beyond the local bound with 413', async () => {
    const res = await fetch(`${fixedServer.origin}/sw.js`, {
      method: 'POST',
      body: new Uint8Array(1024 * 1024 + 1),
    });
    assert.equal(res.status, 413);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  });

  it('is parity-locked with the worker handler on status and every header', async () => {
    const env: VivariSiteEnv = { [EMBED_ALLOWED_ORIGINS_VAR]: ALLOWLIST };
    const transportHeaders = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length', 'date']);
    for (const pathname of ['/', '/studio/deep', '/embed', '/embed/panel', '/embed/bridge.js', '/embed/runtime-config.json', '/sw.js', '/health', '/nope', '/?lang=zh']) {
      const overTcp = await fetch(`${fixedServer.origin}${pathname}`);
      const direct = handleVivariSiteRequest(new Request(`${fixedServer.origin}${pathname}`), env);
      assert.equal(overTcp.status, direct.status, pathname);
      const tcpHeaders: Array<[string, string]> = [];
      overTcp.headers.forEach((value, name) => {
        if (!transportHeaders.has(name)) tcpHeaders.push([name, value]);
      });
      const directHeaders: Array<[string, string]> = [];
      direct.headers.forEach((value, name) => {
        if (!transportHeaders.has(name)) directHeaders.push([name, value]);
      });
      assert.deepEqual(tcpHeaders, directHeaders, pathname);
    }
  });

  it('contains handler failures as 500 with baseline headers and zero stack or path leakage', async () => {
    const throwingEnv: VivariSiteEnv = new Proxy(
      {},
      {
        get: () => {
          throw new Error('boom via /tmp/secret-path');
        },
      },
    );
    const res = await serveVivariRequest(new Request(`${fixedServer.origin}/embed`), throwingEnv);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    const body = await res.text();
    assert.equal(body, 'Internal Server Error\n');
    assert.ok(!body.includes('boom'));
    assert.ok(!body.includes('/tmp'));
    assert.ok(!body.includes('secret-path'));
  });
});

describe('fail-closed connection hygiene', () => {
  it('rejects absolute-form request targets with 400 baseline text', async () => {
    const raw = await new Promise<string>((resolve, reject) => {
      const socket: Socket = connect({ host: '127.0.0.1', port: FIXED_PORT }, () => {
        socket.write('GET http://other.example/x HTTP/1.1\r\nhost: other.example\r\n\r\n');
      });
      socket.on('error', reject);
      void readRawResponse(socket).then(resolve, reject);
    });
    assert.ok(raw.startsWith('HTTP/1.1 400'), raw.slice(0, 60));
    assert.ok(raw.includes('nosniff'));
  });

  it('closes cleanly and idempotently, leaving zero lingering sockets', async () => {
    const server = await startVivariSiteServer({ port: THIRD_PORT });
    const origin = server.origin;
    assert.equal(server.port, THIRD_PORT);
    const healthy = await fetch(`${origin}/health`);
    assert.equal(healthy.status, 200);
    await server.close();
    await server.close();
    await assert.rejects(fetch(`${origin}/health`));
  });

  it('resolves trusted publicOrigins Host headers for /robots.txt and /sitemap.xml while ignoring untrusted hosts', async () => {
    const trusted = new Set(['http://vivari.aiapp.localhost:19809']);
    assert.equal(
      resolveVivariRequestOrigin('vivari.aiapp.localhost:19809', 'http://127.0.0.1:19810', trusted),
      'http://vivari.aiapp.localhost:19809',
    );
    assert.equal(
      resolveVivariRequestOrigin('evil.example', 'http://127.0.0.1:19810', trusted),
      'http://127.0.0.1:19810',
    );
    assert.equal(
      resolveVivariRequestOrigin('evil.example/path', 'http://127.0.0.1:19810', trusted),
      'http://127.0.0.1:19810',
    );

    const server = await startVivariSiteServer({
      port: 0,
      publicOrigins: ['http://vivari.aiapp.localhost:19809'],
    });
    const fetchWithHost = (path: string, host: string): Promise<{ status: number; text: string }> =>
      new Promise((resolveReq, rejectReq) => {
        const target = new URL(server.origin);
        const req = httpRequest(
          {
            hostname: target.hostname,
            port: Number(target.port),
            path,
            method: 'GET',
            headers: { host },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () =>
              resolveReq({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
            );
          },
        );
        req.on('error', rejectReq);
        req.end();
      });

    try {
      const robotsTrusted = await fetchWithHost('/robots.txt', 'vivari.aiapp.localhost:19809');
      assert.equal(robotsTrusted.status, 200);
      assert.match(robotsTrusted.text, /Sitemap: http:\/\/vivari\.aiapp\.localhost:19809\/sitemap\.xml/);

      const sitemapTrusted = await fetchWithHost('/sitemap.xml', 'vivari.aiapp.localhost:19809');
      assert.equal(sitemapTrusted.status, 200);
      assert.match(sitemapTrusted.text, /<loc>http:\/\/vivari\.aiapp\.localhost:19809\/studio\/<\/loc>/);

      const robotsUntrusted = await fetchWithHost('/robots.txt', 'evil.example');
      assert.equal(robotsUntrusted.status, 200);
      assert.match(robotsUntrusted.text, new RegExp(`Sitemap: ${server.origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/sitemap\\.xml`));

      const protocolRelative = await fetchWithHost('//evil.com/studio', 'vivari.aiapp.localhost:19809');
      assert.equal(protocolRelative.status, 400);

      const postLength = (contentLength: string): Promise<{ status: number; text: string }> =>
        new Promise((resolveReq, rejectReq) => {
          const target = new URL(server.origin);
          const req = httpRequest(
            {
              hostname: target.hostname,
              port: Number(target.port),
              path: '/health',
              method: 'POST',
              headers: { 'content-length': contentLength },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on('data', (c: Buffer) => chunks.push(c));
              res.on('end', () =>
                resolveReq({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
              );
            },
          );
          req.on('error', rejectReq);
          req.end();
        });

      const unsafeLength = await postLength('9007199254740993');
      assert.equal(unsafeLength.status, 400);
      assert.equal(unsafeLength.text, 'Bad Request\n');

      const tooLargeLength = await postLength('2097152');
      assert.equal(tooLargeLength.status, 413);
      assert.equal(tooLargeLength.text, 'Payload Too Large\n');
    } finally {
      await server.close();
    }
  });

  it('writeNodeResponse cancels response body streams on HEAD and 304 without buffering', async () => {
    for (const [method, status] of [
      ['HEAD', 200],
      ['GET', 304],
    ] as const) {
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode('should-not-send'));
        },
        cancel() {
          cancelled = true;
        },
      });
      let endedWithBody = false;
      const fakeRes = {
        writeHead() {},
        end(chunk?: unknown) {
          if (chunk !== undefined) endedWithBody = true;
        },
      };
      const mockResponse =
        status === 304
          ? ({ status: 304, headers: new Headers(), body: stream } as unknown as Response)
          : new Response(stream, { status });
      await writeNodeResponse(fakeRes as never, mockResponse, method);
      assert.equal(cancelled, true);
      assert.equal(endedWithBody, false);
    }
  });
});

describe('studioAssetsDir static bundle serving', () => {
  let assetsDir = '';
  let studioServer: VivariSiteServer;

  before(async () => {
    assetsDir = mkdtempSync(join(tmpdir(), 'vivari-studio-assets-'));
    mkdirSync(join(assetsDir, 'assets'), { recursive: true });
    mkdirSync(join(assetsDir, 'vendor', 'depcache'), { recursive: true });
    writeFileSync(join(assetsDir, 'index.html'), '<!doctype html><html><body><div id="root">Vivari Studio Test</div></body></html>');
    writeFileSync(join(assetsDir, 'sw.js'), 'self.__VV_PRECACHE__ = [];\n');
    writeFileSync(join(assetsDir, 'assets', 'main.js'), 'export const studioReady = true;\n');
    writeFileSync(join(assetsDir, 'vendor', 'depcache', 'index.json'), JSON.stringify({ 'npm:test': { asset: 'vendor/depcache/react-ts.bin', bytes: 4 } }));
    writeFileSync(join(assetsDir, 'vendor', 'depcache', 'react-ts.bin'), new Uint8Array([1, 2, 3, 4]));
    studioServer = await startVivariSiteServer({
      port: 0,
      embedAllowedOrigins: ALLOWLIST,
      studioAssetsDir: assetsDir,
    });
  });

  after(async () => {
    await studioServer.close();
    rmSync(assetsDir, { recursive: true, force: true });
  });

  it('serves built Studio HTML on / and /studio/ with COOP/COEP and canonical headers', async () => {
    for (const pathname of ['/', '/studio/']) {
      const res = await fetch(`${studioServer.origin}${pathname}`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
      assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp');
      assert.equal(res.headers.get('link'), `<${studioServer.origin}/studio/>; rel="canonical"`);
      assert.match(await res.text(), /Vivari Studio Test/);
    }
  });

  it('serves built /sw.js with Service-Worker-Allowed: / and static assets with immutable CORP headers', async () => {
    const sw = await fetch(`${studioServer.origin}/sw.js`);
    assert.equal(sw.status, 200);
    assert.equal(sw.headers.get('service-worker-allowed'), '/');
    assert.match(await sw.text(), /__VV_PRECACHE__/);

    const js = await fetch(`${studioServer.origin}/assets/main.js`);
    assert.equal(js.status, 200);
    assert.equal(js.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.match(await js.text(), /studioReady/);
  });

  it('rejects path traversal and preserves /health and /embed/ builtin routes', async () => {
    const traversal = await fetch(`${studioServer.origin}/..%2fetc/passwd`);
    assert.ok(traversal.status === 403 || traversal.status === 404);

    const health = await fetch(`${studioServer.origin}/health`);
    assert.equal(health.status, 200);

    const embed = await fetch(`${studioServer.origin}/embed/`);
    assert.equal(embed.status, 200);
    assert.equal(embed.headers.get('document-isolation-policy'), 'isolate-and-require-corp');
  });

  it('serves /vendor/depcache/index.json and .bin snapshots with COEP/CORP headers', async () => {
    const idx = await fetch(`${studioServer.origin}/vendor/depcache/index.json`);
    assert.equal(idx.status, 200);
    assert.equal(idx.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.equal(idx.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(idx.headers.get('cross-origin-resource-policy'), 'same-origin');
    const idxJson = await idx.json() as Record<string, { asset: string; bytes: number }>;
    assert.equal(idxJson['npm:test']?.asset, 'vendor/depcache/react-ts.bin');

    const bin = await fetch(`${studioServer.origin}/vendor/depcache/react-ts.bin`);
    assert.equal(bin.status, 200);
    assert.equal(bin.headers.get('content-type'), 'application/octet-stream');
    assert.equal(bin.headers.get('cross-origin-embedder-policy'), 'require-corp');
    assert.equal(bin.headers.get('cross-origin-resource-policy'), 'same-origin');
    const bytes = new Uint8Array(await bin.arrayBuffer());
    assert.deepEqual([...bytes], [1, 2, 3, 4]);
  });
});
