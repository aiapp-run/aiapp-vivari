import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(HERE, '..');
const REPO_ROOT = resolve(PKG_DIR, '..', '..');
const TSC_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'tsc');
const BUILD_TSCONFIG = join(PKG_DIR, 'tsconfig.build.json');

function parsePackageJsonOrThrow(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`package.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const PKG = parsePackageJsonOrThrow(readFileSync(join(PKG_DIR, 'package.json'), 'utf8')) as {
  readonly main?: string;
  readonly types?: string;
  readonly exports?: Record<string, unknown>;
};

function libTargets(): string[] {
  const targets = new Set<string>();
  for (const entry of [PKG.main, PKG.types]) {
    if (typeof entry === 'string' && entry.startsWith('lib/')) targets.add(entry);
  }
  const walkExports = (value: unknown): void => {
    if (typeof value === 'string') {
      if (value.startsWith('lib/')) targets.add(value);
      return;
    }
    if (typeof value === 'object' && value !== null) {
      for (const nested of Object.values(value as Record<string, unknown>)) walkExports(nested);
    }
  };
  walkExports(PKG.exports);
  return [...targets].sort();
}

interface BuildResult {
  readonly status: number | null;
  readonly output: string;
}

function buildTo(outDir: string): BuildResult {
  const res = spawnSync(TSC_BIN, ['-p', BUILD_TSCONFIG, '--outDir', outDir], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { status: res.status, output: `${res.stdout ?? ''}\n${res.stderr ?? ''}`.slice(0, 4000) };
}

function listRelativeFiles(dir: string, prefix = ''): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...listRelativeFiles(dir, rel));
    else found.push(rel);
  }
  return found.sort();
}

test('tsconfig.build.json emits every package.json main/types/exports lib target', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'vivari-bundle-repro-a-'));
  try {
    const outDir = join(scratch, 'lib');
    const result = buildTo(outDir);
    assert.equal(result.status, 0, `tsc build failed:\n${result.output}`);
    const files = listRelativeFiles(outDir);
    for (const target of libTargets()) {
      const rel = target.slice('lib/'.length);
      assert.equal(files.includes(rel), true, `emitted lib/ is missing package.json target ${target}`);
    }
    assert.equal(files.some((file) => file.endsWith('.js')), true, 'no emitted .js files');
    assert.equal(files.some((file) => file.endsWith('.d.ts')), true, 'no emitted .d.ts files');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('two independent builds are byte-identical with zero timestamp, cwd, or host-path leakage', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'vivari-bundle-repro-pair-'));
  try {
    const dirA = join(scratch, 'out-a');
    const dirB = join(scratch, 'nested', 'out-b');
    for (const [label, outDir] of [['a', dirA], ['b', dirB]] as const) {
      const result = buildTo(outDir);
      assert.equal(result.status, 0, `tsc build ${label} failed:\n${result.output}`);
    }
    const filesA = listRelativeFiles(dirA);
    const filesB = listRelativeFiles(dirB);
    assert.deepEqual(filesA, filesB, 'the two builds emitted different file sets');
    assert.ok(filesA.length >= 6, `expected at least six emitted files, got ${filesA.length}`);
    for (const rel of filesA) {
      const bytesA = readFileSync(join(dirA, rel));
      const bytesB = readFileSync(join(dirB, rel));
      assert.ok(
        bytesA.equals(bytesB),
        `emitted ${rel} differs between the two builds (timestamp/cwd/host-path leak)`,
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('emitted .js is runtime-clean: zero node:* imports, zero .ts specifiers, dynamic import succeeds', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'vivari-bundle-repro-runtime-'));
  try {
    const outDir = join(scratch, 'lib');
    const result = buildTo(outDir);
    assert.equal(result.status, 0, `tsc build failed:\n${result.output}`);
    const jsFiles = listRelativeFiles(outDir).filter((file) => file.endsWith('.js'));
    assert.ok(jsFiles.length >= 6, `expected at least six emitted .js files, got ${jsFiles.length}`);
    for (const rel of jsFiles) {
      const source = readFileSync(join(outDir, rel), 'utf8');
      assert.equal(/from\s+['"]node:/.test(source), false, `${rel} imports node:*`);
      assert.equal(/import\(\s*['"]node:/.test(source), false, `${rel} dynamic-imports node:*`);
      assert.equal(/from\s+['"]\.[^'"]*\.ts['"]/.test(source), false, `${rel} kept a .ts import specifier`);
    }
    for (const rel of jsFiles) {
      const mod = await import(pathToFileURL(join(outDir, rel)).href);
      assert.equal(typeof mod, 'object');
      assert.ok(Object.keys(mod).length > 0, `${rel} exported nothing`);
    }
    const host = (await import(pathToFileURL(join(outDir, 'host.js')).href)) as { createHandshakeNonce?: () => string };
    const createHandshakeNonce = host.createHandshakeNonce;
    if (typeof createHandshakeNonce !== 'function') throw new Error('emitted host.js must export createHandshakeNonce');
    assert.match(createHandshakeNonce(), /^[0-9a-f]{32}$/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('on-disk lib/ (when present) matches the fresh reproducible build of src/', () => {
  const diskLibDir = join(PKG_DIR, 'lib');
  if (!existsSync(diskLibDir)) {
    return;
  }
  const scratch = mkdtempSync(join(tmpdir(), 'vivari-bundle-repro-disk-'));
  try {
    const outDir = join(scratch, 'lib');
    const result = buildTo(outDir);
    assert.equal(result.status, 0, `tsc build failed:\n${result.output}`);
    const diskFiles = listRelativeFiles(diskLibDir);
    const freshFiles = listRelativeFiles(outDir);
    assert.deepEqual(
      diskFiles,
      freshFiles,
      "packages/vivari-dsh-bundle/lib is stale (file list mismatch); run 'pnpm run build' to refresh",
    );
    for (const rel of freshFiles) {
      const diskBytes = readFileSync(join(diskLibDir, rel));
      const freshBytes = readFileSync(join(outDir, rel));
      assert.equal(
        Buffer.compare(diskBytes, freshBytes),
        0,
        `packages/vivari-dsh-bundle/lib is stale (${rel} differs); run 'pnpm run build' to refresh`,
      );
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
