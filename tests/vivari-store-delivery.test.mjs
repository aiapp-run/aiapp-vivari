import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const BUNDLE_DIR = join(REPO_ROOT, 'packages', 'vivari-dsh-bundle');
const DSH_DIR = process.env.AIAPP_DSH_DIR
  ? resolve(process.env.AIAPP_DSH_DIR)
  : resolve(REPO_ROOT, '..', 'aiapp-dsh');
const STORE_DIR = process.env.AIAPP_STORE_DIR
  ? resolve(process.env.AIAPP_STORE_DIR)
  : resolve(REPO_ROOT, '..', 'aiapp-store');

test('vivari-dsh-bundle packs dual-format, passes Tier-1 scan, mounts in MemoryVfs, and runs pure YAML remote /service/<alias>', async () => {
  const tscBin = join(REPO_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
  execFileSync(tscBin, ['-p', join(BUNDLE_DIR, 'tsconfig.build.json')], {
    cwd: BUNDLE_DIR,
    stdio: 'inherit',
  });

  const { packDshPluginDualFormat } = await import(
    pathToFileURL(join(DSH_DIR, 'packages', 'official-ui', 'src', 'plugin-overlay-packer.ts')).href
  );
  const { classifyBundleTarball } = await import(
    pathToFileURL(join(STORE_DIR, 'packages', 'store-worker', 'src', 'bundle-tier.ts')).href
  );
  const { mountStorePluginsIntoVfs, parseStorePluginMountSpecs } = await import(
    pathToFileURL(join(DSH_DIR, 'packages', 'dsh-browser-host', 'src', 'store-plugin-mount.ts')).href
  );

  const packed = packDshPluginDualFormat(BUNDLE_DIR);
  assert.equal(packed.packageId, '@aiapp-vivari/dsh-bundle');
  const scan = await classifyBundleTarball(packed.canonicalTarball);
  assert.equal(scan.ok, true);
  assert.equal(scan.detectedTier, 'tier1-browser-vfs');
  assert.equal(scan.hasCloudflareImport, false);

  const storeServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === `/api/bundles/blobs/webworker/${packed.webworkerSha256}`) {
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(packed.webworkerOverlay);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolveListen) => storeServer.listen(0, '127.0.0.1', resolveListen));
  const address = storeServer.address();
  assert.ok(address !== null && typeof address !== 'string');
  const storeOrigin = `http://127.0.0.1:${address.port}`;

  try {
    const specs = parseStorePluginMountSpecs([
      {
        id: 'vivari-dsh-bundle',
        packageId: packed.packageId,
        version: packed.version,
        overlayUrl: `${storeOrigin}/api/bundles/blobs/webworker/${packed.webworkerSha256}`,
        sha256: packed.webworkerSha256,
        loweringVersion: packed.loweringVersion,
        nodeTier: 'tier1-browser-vfs',
      },
    ]);
    const dshReq = createRequire(join(DSH_DIR, 'packages', 'dsh-browser-host', 'package.json'));
    const runtime = await import(pathToFileURL(dshReq.resolve('@deepseek-ai/dsh-experimental-webworker-runtime')).href);
    const vfs = new runtime.MemoryVfs();
    vfs.seedDirectory(runtime.DEFAULT_ROOT);
    vfs.seedDirectory(posix.join(runtime.DEFAULT_ROOT, 'home'));
    await mountStorePluginsIntoVfs(vfs, specs, { root: runtime.DEFAULT_ROOT });

    const loader = new runtime.WorkerModuleLoader({ vfs, root: runtime.DEFAULT_ROOT, staticModules: {} });
    const req = loader.requireFrom(runtime.DEFAULT_ROOT);
    const mod = req('@aiapp-vivari/dsh-bundle');
    assert.equal(typeof mod.apply, 'function');

    const recorded = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      recorded.push({
        url: String(input),
        method: init?.method ?? 'GET',
        credentials: init?.credentials,
        auth: headers.get('authorization'),
        body: typeof init?.body === 'string' ? init.body : '',
      });
      return Response.json({
        ok: true,
        preview: { state: 'ready', url: 'https://preview.vivari.aiapp.run', message: null },
      });
    };

    try {
      // 1. Domon SSO same-origin mode (pure YAML config, no bridge injection)
      const toolsSso = new Map();
      const disposeSso = mod.apply(
        { tools: { register: (t) => { toolsSso.set(t.name, t); return () => toolsSso.delete(t.name); } } },
        {
          vivariOrigin: 'https://vivari.aiapp.run',
          serviceOrigin: 'https://domon.example.com',
          serviceAlias: 'vivari',
        },
      );
      assert.deepEqual([...toolsSso.keys()].sort(), [
        'vivari_preview_status',
        'vivari_read_console',
        'vivari_run_command',
        'vivari_sync_workspace',
      ]);
      const ssoRes = await toolsSso.get('vivari_preview_status').execute({});
      assert.equal(ssoRes.ok, true);
      assert.equal(recorded[0].url, 'https://domon.example.com/service/vivari');
      assert.equal(recorded[0].credentials, 'same-origin');
      assert.equal(recorded[0].auth, null);
      disposeSso();

      // 2. External official DSH Bearer mode
      const toolsBearer = new Map();
      const disposeBearer = mod.apply(
        { tools: { register: (t) => { toolsBearer.set(t.name, t); return () => toolsBearer.delete(t.name); } } },
        {
          vivariOrigin: 'https://vivari.aiapp.run',
          serviceOrigin: 'https://domon.example.com',
          serviceAlias: 'vivari',
          bearerToken: 'oauth2-vivari-token',
        },
      );
      const bearerRes = await toolsBearer.get('vivari_preview_status').execute({});
      assert.equal(bearerRes.ok, true);
      assert.equal(recorded[1].auth, 'Bearer oauth2-vivari-token');
      assert.equal(recorded[1].credentials, undefined);
      disposeBearer();
    } finally {
      globalThis.fetch = prevFetch;
    }
  } finally {
    storeServer.close();
  }
});

test('aiapp-vivari respects architecture constitution and zero wave-named files', () => {
  const agents = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8');
  assert.ok(agents.includes('ARCHITECTURE-CONSTITUTION.md'));

  const waveRe = /(?:^|\/)(?:p\d+[-_]|wave[-_]?\d*|z\d+[-_]|n\d+[-_])/i;
  for (const dir of ['packages', 'scripts', 'tests']) {
    const entries = readdirSync(join(REPO_ROOT, dir), { recursive: true })
      .map(String)
      .filter((rel) => !rel.includes('node_modules'));
    for (const rel of entries) {
      assert.equal(waveRe.test(rel), false, `forbidden wave/seat file name: ${dir}/${rel}`);
    }
  }

  for (const file of readdirSync(join(BUNDLE_DIR, 'src'))) {
    const text = readFileSync(join(BUNDLE_DIR, 'src', file), 'utf8');
    assert.equal(/['"]cloudflare:/.test(text), false, `vivari-dsh-bundle/src/${file} must not import cloudflare:*`);
  }
});
