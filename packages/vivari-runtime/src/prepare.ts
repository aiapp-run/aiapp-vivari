import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { requireVivariPreparation, sdkLock, vivariCheckout, vivariPreparationPaths } from './prepared.ts'

const paths = vivariPreparationPaths()
if (existsSync(paths.cache)) {
  requireVivariPreparation()
  console.log(`Vivari preparation reused: ${paths.revision}`)
} else {
  const parent = resolve(paths.cache, '..')
  mkdirSync(parent, { recursive: true })
  const stage = mkdtempSync(resolve(parent, '.prepare-'))
  const source = resolve(stage, 'source')
  const studio = resolve(stage, 'studio/packages/studio')
  // wasm-pack/cargo embed absolute source paths in panic and diagnostic strings;
  // remap the builder home prefix to a machine-independent one so no prepared
  // artifact carries the building user's home path. Diagnostics only — no
  // runtime behavior change — and computed here so no home literal is stored.
  const rustRemapFlags = `--remap-path-prefix=${homedir()}=/vivari-build-host`
  const env = {
    ...process.env,
    RUSTFLAGS: [process.env.RUSTFLAGS, rustRemapFlags].filter(Boolean).join(' '),
    npm_config_ignore_scripts: 'true', npm_config_audit: 'false', npm_config_fund: 'false',
  }
  const run = (command: string, args: string[], cwd = source) => execFileSync(command, args, { cwd, env, stdio: 'inherit' })
  try {
    mkdirSync(source)
    run('git', ['archive', '--format=tar', `--output=${resolve(stage, 'source.tar')}`, paths.revision], vivariCheckout)
    run('tar', ['-xf', resolve(stage, 'source.tar'), '-C', source], stage)
    rmSync(resolve(stage, 'source.tar'))
    cpSync(sdkLock, resolve(source, 'package-lock.json'))
    run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'])
    for (const target of ['build:vfs', 'build:codec', 'build:crypto', 'build:core']) run('npm', ['run', target])
    run('node', ['scripts/vendor-npm.mjs'])
    mkdirSync(resolve(studio, '..'), { recursive: true })
    cpSync(resolve(source, 'packages/studio'), studio, { recursive: true })
    for (const name of ['core', 'runtime', 'kernel-host', 'vfs', 'codec', 'crypto']) {
      symlinkSync(`../../source/packages/${name}`, resolve(studio, '..', name))
    }
    run('bun', ['install', '--frozen-lockfile', '--ignore-scripts'], studio)
    writeFileSync(resolve(stage, 'prepared.json'), JSON.stringify({ format: paths.format, revision: paths.revision, lockDigest: paths.lockDigest }, null, 2))
    renameSync(stage, paths.cache)
    requireVivariPreparation()
    console.log(`Vivari prepared: ${paths.revision}`)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}
