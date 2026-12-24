import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const vendorRoot = join(repoRoot, 'vendor', 'vivari');
const studioRoot = join(vendorRoot, 'packages', 'studio');
const publicVendorDir = join(studioRoot, 'public', 'vendor');
const outDir = join(repoRoot, '.local', 'studio-dist');
const force = process.argv.includes('--force');

const home = process.env.HOME ?? '';
const env = {
  ...process.env,
  PATH: [
    home ? join(home, '.bun', 'bin') : '',
    home ? join(home, '.cargo', 'bin') : '',
    process.env.PATH ?? '',
  ]
    .filter(Boolean)
    .join(':'),
  VV_BASE: '/',
};

function run(cmd, args, cwd, customEnv = env) {
  const res = spawnSync(cmd, args, {
    cwd,
    env: customEnv,
    stdio: 'inherit',
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

mkdirSync(dirname(outDir), { recursive: true });

if (!existsSync(join(vendorRoot, 'node_modules'))) {
  run('npm', ['ci'], vendorRoot);
}

for (const crate of ['vfs', 'codec', 'crypto']) {
  if (!existsSync(join(vendorRoot, 'packages', crate, 'pkg'))) {
    run('npm', ['run', `build:${crate}`], vendorRoot);
  }
}

if (!existsSync(join(publicVendorDir, 'sqlite', 'sqlite3.wasm'))) {
  run('npm', ['run', 'prebuild:studio'], vendorRoot);
}

const needLocksOrDepcache =
  force ||
  !existsSync(join(publicVendorDir, 'locks', 'react-ts.json')) ||
  !existsSync(join(publicVendorDir, 'depcache', 'index.json'));

if (needLocksOrDepcache) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'vv-wasm-preload-'));
  const preloadPath = join(tmpDir, 'wasm32-arch.cjs');
  try {
    writeFileSync(
      preloadPath,
      "Object.defineProperty(process, 'arch', { value: 'wasm32', configurable: true });\n",
    );
    const wasmEnv = {
      ...env,
      NODE_OPTIONS: `${env.NODE_OPTIONS ?? ''} --require ${JSON.stringify(preloadPath)}`.trim(),
    };
    const lockArgs = ['scripts/gen-template-locks.mjs', ...(force ? ['--force'] : [])];
    run('node', lockArgs, vendorRoot, wasmEnv);
    const depcacheArgs = [
      'scripts/gen-depcache.mjs',
      '--strict',
      ...(force ? ['--force'] : []),
      'react-ts',
      'react-js',
      'express-js',
    ];
    run('node', depcacheArgs, vendorRoot, wasmEnv);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (!existsSync(join(studioRoot, 'node_modules'))) {
  run('bun', ['install', '--frozen-lockfile'], studioRoot);
}

run('bun', ['run', 'vite', 'build', '--outDir', outDir, '--emptyOutDir'], studioRoot);

for (const required of [
  join(outDir, 'vendor', 'locks', 'react-ts.json'),
  join(outDir, 'vendor', 'depcache', 'index.json'),
]) {
  if (!existsSync(required)) {
    process.stderr.write(`build-studio: missing required asset ${required}\n`);
    process.exit(1);
  }
}
