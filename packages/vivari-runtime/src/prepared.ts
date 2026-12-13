import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const productRoot = fileURLToPath(new URL('../../../', import.meta.url))
export const vivariCheckout = resolve(productRoot, 'vendor/vivari')
export const sdkLock = fileURLToPath(new URL('../inputs/vivari-package-lock.json', import.meta.url))

export function vivariPreparationPaths() {
  if (!existsSync(resolve(vivariCheckout, '.git'))) throw Error('Initialize Vivari: git submodule update --init vendor/vivari')
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: vivariCheckout, encoding: 'utf8' }).trim()
  const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: vivariCheckout, encoding: 'utf8' }).trim()
  if (dirty) throw Error('Commit Vivari source changes in the fork before preparing its runtime')
  const lockDigest = createHash('sha256').update(readFileSync(sdkLock))
    .update(readFileSync(resolve(vivariCheckout, 'packages/studio/bun.lock'))).digest('hex')
  const identity = { format: 2, revision, lockDigest }
  const cache = resolve(productRoot, '.local/vivari', `${identity.format}-${revision}-${lockDigest.slice(0, 12)}`)
  return { ...identity, cache, source: resolve(cache, 'source'), studioToolchain: resolve(cache, 'studio/packages/studio') }
}

type VivariPreparationIdentity = Pick<ReturnType<typeof vivariPreparationPaths>, 'format' | 'revision' | 'lockDigest'>

export function matchesVivariPreparationMarker(marker: unknown, expected: VivariPreparationIdentity): boolean {
  if (typeof marker !== 'object' || marker === null || Array.isArray(marker)) return false
  return Reflect.get(marker, 'format') === expected.format
    && Reflect.get(marker, 'revision') === expected.revision
    && Reflect.get(marker, 'lockDigest') === expected.lockDigest
}

export function requireVivariPreparation() {
  const paths = vivariPreparationPaths()
  const required = ['source/packages/core/dist/index.js', 'source/packages/core/dist/index.d.ts',
    'source/packages/studio/public/vendor/npm-pack.bin', 'studio/packages/studio/node_modules/vite/package.json']
  const message = 'Prepare the pinned Vivari runtime first: pnpm prepare:vivari'
  try {
    const marker: unknown = JSON.parse(readFileSync(resolve(paths.cache, 'prepared.json'), 'utf8'))
    if (!matchesVivariPreparationMarker(marker, paths)
      || required.some(file => !existsSync(resolve(paths.cache, file)))) throw Error(message)
  } catch { throw Error(message) }
  return paths
}

export type VivariPreparationGate =
  | { action: 'run', paths: ReturnType<typeof vivariPreparationPaths> }
  | { action: 'skip', reason: string }
  | { action: 'fail', reason: string }

function vivariPreparationSatisfied(): boolean {
  try {
    requireVivariPreparation()
    return true
  } catch {
    return false
  }
}

export function vivariPreparationGate(): VivariPreparationGate {
  const paths = vivariPreparationPaths()
  if (vivariPreparationSatisfied()) return { action: 'run', paths }
  const cacheParent = resolve(paths.cache, '..')
  const neverPrepared = !existsSync(cacheParent) || readdirSync(cacheParent).length === 0
  if (neverPrepared) {
    return { action: 'skip', reason: 'Vivari runtime is not prepared: run pnpm prepare:vivari' }
  }
  return { action: 'fail', reason: 'Prepared Vivari runtime is stale for the current identity: rerun pnpm prepare:vivari' }
}
