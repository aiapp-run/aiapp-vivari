#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(THIS_FILE), '..');

function parseArgs(argv) {
  let bundleDir = join(REPO_ROOT, 'packages', 'vivari-dsh-bundle');
  let outDir = '';
  let dshDir = process.env.AIAPP_DSH_DIR || resolve(REPO_ROOT, '..', 'aiapp-dsh');
  let visibility = 'public';
  let nodeTier = 'tier1-browser-vfs';
  let publishUrl = '';
  let authHeader = process.env.STORE_PUBLISH_AUTH_HEADER || '';
  let skipBuild = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--bundle-dir') bundleDir = resolve(argv[++i] ?? '');
    else if (arg === '--out') outDir = resolve(argv[++i] ?? '');
    else if (arg === '--dsh-dir') dshDir = resolve(argv[++i] ?? '');
    else if (arg === '--visibility') visibility = argv[++i] ?? 'public';
    else if (arg === '--node-tier') nodeTier = argv[++i] ?? 'tier1-browser-vfs';
    else if (arg === '--publish-url') publishUrl = (argv[++i] ?? '').replace(/\/+$/, '');
    else if (arg === '--auth-header') authHeader = argv[++i] ?? '';
    else if (arg === '--skip-build') skipBuild = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/pack-dsh-bundle.mjs --out <dir> [--bundle-dir <dir>] [--dsh-dir <dir>] [--visibility public|platform-internal] [--publish-url <storeOrigin>] [--skip-build]\n',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!outDir) {
    throw new Error('--out <dir> is required');
  }
  return { bundleDir, outDir, dshDir, visibility, nodeTier, publishUrl, authHeader, skipBuild };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.skipBuild) {
    const tscBin = join(REPO_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
    execFileSync(tscBin, ['-p', join(opts.bundleDir, 'tsconfig.build.json')], {
      cwd: opts.bundleDir,
      stdio: 'inherit',
    });
  }

  const packerPath = join(opts.dshDir, 'packages', 'official-ui', 'src', 'plugin-overlay-packer.ts');
  if (!existsSync(packerPath)) {
    throw new Error(`Missing plugin-overlay-packer at ${packerPath}`);
  }
  const { packDshPluginDualFormat } = await import(pathToFileURL(packerPath).href);
  const packed = packDshPluginDualFormat(opts.bundleDir);

  mkdirSync(opts.outDir, { recursive: true });
  writeFileSync(join(opts.outDir, 'canonical.tgz'), packed.canonicalTarball);
  writeFileSync(join(opts.outDir, 'webworker.tar.gz'), packed.webworkerOverlay);

  const manifest = {
    packageId: packed.packageId,
    version: packed.version,
    visibility: opts.visibility,
    loweringVersion: packed.loweringVersion,
    nodeTier: opts.nodeTier,
    canonicalSha256: packed.canonicalSha256,
    canonicalSize: packed.canonicalTarball.byteLength,
    webworkerSha256: packed.webworkerSha256,
    webworkerSize: packed.webworkerOverlay.byteLength,
    dshManifest: packed.dshManifest,
  };
  writeFileSync(join(opts.outDir, 'bundle-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  if (opts.publishUrl) {
    const res = await fetch(`${opts.publishUrl}/api/bundles/publish`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: opts.publishUrl,
        ...(opts.authHeader ? { cookie: opts.authHeader } : {}),
      },
      body: JSON.stringify({
        ...manifest,
        canonicalTarballBase64: Buffer.from(packed.canonicalTarball).toString('base64'),
        webworkerOverlayBase64: Buffer.from(packed.webworkerOverlay).toString('base64'),
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Store publish failed (${res.status}): ${text}`);
    }
    process.stdout.write(`Published to ${opts.publishUrl}: ${text}\n`);
  }

  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
