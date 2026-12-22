import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const vendorRoot = join(repoRoot, 'vendor', 'vivari');
const studioRoot = join(vendorRoot, 'packages', 'studio');
const outDir = join(repoRoot, '.local', 'studio-dist');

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

function run(cmd, args, cwd) {
  const res = spawnSync(cmd, args, {
    cwd,
    env,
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

if (!existsSync(join(studioRoot, 'public', 'vendor'))) {
  run('npm', ['run', 'prebuild:studio'], vendorRoot);
}

if (!existsSync(join(studioRoot, 'node_modules'))) {
  run('bun', ['install', '--frozen-lockfile'], studioRoot);
}

run('bun', ['run', 'vite', 'build', '--outDir', outDir, '--emptyOutDir'], studioRoot);
