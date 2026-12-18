import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const AUTHORITATIVE_PIN_COMMIT = '6c9a5a36f4899b7e140d8f0011e9bf448eb77bda'
export const AUTHORITATIVE_UPSTREAM_URL = 'https://github.com/aiapp-run/vivari.git'
export const AUTHORITATIVE_PREPARATION_FORMAT = 2
export const REQUIRED_MINIMUM_ASSETS = Object.freeze([
  'prepared.json',
  'source/packages/core/dist/index.js',
  'source/packages/core/dist/index.d.ts',
  'source/packages/studio/public/vendor/npm-pack.bin',
  'studio/packages/studio/node_modules/vite/package.json',
])
const PIN_SCHEMA = 'vivari-runtime-pin.v1'
const COMMIT_PATTERN = /^[0-9a-f]{40}$/
const CANONICAL_ASSET_PATH_RE = /^[a-z0-9][a-z0-9._/-]*$/
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_SCAN_BYTES = 16 * 1024 * 1024
const BAKED_HOST_PATH = `/${'home'}/`
const WILDCARD_HOST_RE = new RegExp('[a-z0-9_.-]*\\*[a-z0-9_.-]*\\.' + ['aiapp', 'run'].join('\\.'), 'i')

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function assertNoPrototypeKeys(value, where, errors) {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      assertNoPrototypeKeys(item, `${where}[${String(index)}]`, errors)
    }
    return
  }
  if (!isPlainObject(value)) return
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) {
      errors.push(`${where}: forbidden key ${JSON.stringify(key)}`)
      continue
    }
    assertNoPrototypeKeys(value[key], `${where}.${key}`, errors)
  }
}

function expectString(record, key, where, errors) {
  const value = record[key]
  if (typeof value !== 'string' || value.length === 0) {
    errors.push(`${where}.${key} must be a non-empty string`)
    return ''
  }
  return value
}

function isCanonicalAssetPath(path) {
  if (
    typeof path !== 'string'
    || path.length === 0
    || path.length > 256
    || isAbsolute(path)
    || path.includes('\\')
    || path.includes('..')
    || path.endsWith('/')
    || !CANONICAL_ASSET_PATH_RE.test(path)
  ) {
    return false
  }
  return path.split('/').every((segment) => segment.length > 0 && !segment.startsWith('.'))
}

export function parseVivariRuntimePinDocument(raw) {
  const errors = []
  assertNoPrototypeKeys(raw, 'pin', errors)
  if (!isPlainObject(raw)) {
    errors.push('pin document must be a JSON object')
    return { ok: false, pin: null, errors }
  }
  if (raw['schema'] !== PIN_SCHEMA) {
    errors.push(`pin.schema must be ${JSON.stringify(PIN_SCHEMA)}, got ${JSON.stringify(raw['schema'])}`)
  }
  const commit = expectString(raw, 'commit', 'pin', errors)
  if (!COMMIT_PATTERN.test(commit)) {
    errors.push('pin.commit must be a lowercase 40-hex commit digest')
  } else if (commit !== AUTHORITATIVE_PIN_COMMIT) {
    errors.push(`commit drift: pin records ${commit} but the authoritative pinned commit is ${AUTHORITATIVE_PIN_COMMIT}`)
  }
  const upstream = isPlainObject(raw['upstream']) ? raw['upstream'] : null
  if (upstream === null) {
    errors.push('pin.upstream must be an object')
  } else {
    assertNoPrototypeKeys(upstream, 'pin.upstream', errors)
    const url = expectString(upstream, 'url', 'pin.upstream', errors)
    if (url !== '' && url !== AUTHORITATIVE_UPSTREAM_URL) {
      errors.push(`pin.upstream.url must be ${JSON.stringify(AUTHORITATIVE_UPSTREAM_URL)}, got ${JSON.stringify(url)}`)
    }
    const sourceMode = expectString(upstream, 'sourceMode', 'pin.upstream', errors)
    if (sourceMode !== '' && sourceMode !== 'fork-submodule') {
      errors.push(`pin.upstream.sourceMode must be "fork-submodule", got ${JSON.stringify(sourceMode)}`)
    }
  }
  const preparation = isPlainObject(raw['preparation']) ? raw['preparation'] : null
  if (preparation === null) {
    errors.push('pin.preparation must be an object')
  } else {
    assertNoPrototypeKeys(preparation, 'pin.preparation', errors)
    const format = preparation['format']
    if (format === 1) {
      errors.push('stale preparation format 1 is refused: the pinned toolchain records format 2')
    } else if (format !== AUTHORITATIVE_PREPARATION_FORMAT) {
      errors.push(
        `pin.preparation.format must be ${String(AUTHORITATIVE_PREPARATION_FORMAT)}, got ${JSON.stringify(format)}`,
      )
    }
  }
  const requiredAssets = raw['requiredAssets']
  if (!Array.isArray(requiredAssets) || requiredAssets.length === 0) {
    errors.push('pin.requiredAssets must be a non-empty array of canonical relative paths')
  } else {
    for (const [index, path] of requiredAssets.entries()) {
      if (!isCanonicalAssetPath(path)) {
        errors.push(`pin.requiredAssets[${String(index)}] is not a canonical relative path: ${JSON.stringify(path)}`)
      }
    }
    const declared = new Set(requiredAssets.filter((path) => typeof path === 'string'))
    for (const minimum of REQUIRED_MINIMUM_ASSETS) {
      if (!declared.has(minimum)) {
        errors.push(`pin.requiredAssets is missing the required prepared asset ${JSON.stringify(minimum)}`)
      }
    }
  }
  const hygiene = isPlainObject(raw['hygiene']) ? raw['hygiene'] : null
  if (hygiene === null) {
    errors.push('pin.hygiene must be an object')
  } else {
    for (const flag of ['rejectBakedHostPaths', 'rejectWildcardHosts']) {
      if (hygiene[flag] !== true) {
        errors.push(`pin.hygiene.${flag} must be true (fail-closed guard disabled)`)
      }
    }
  }
  return { ok: errors.length === 0, pin: errors.length === 0 ? raw : null, errors }
}

function isWithinRoot(rootPath, candidatePath) {
  const rel = relative(rootPath, candidatePath)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function scanAssetForBakedPaths(path, label, errors) {
  const stat = statSync(path)
  if (stat.size > MAX_SCAN_BYTES) {
    errors.push(`required prepared asset ${label} exceeds the ${String(MAX_SCAN_BYTES)} byte scan cap`)
    return
  }
  const bytes = readFileSync(path)
  if (bytes.includes(Buffer.from(BAKED_HOST_PATH, 'utf8'))) {
    errors.push(`required prepared asset ${label} bakes the host path ${JSON.stringify(BAKED_HOST_PATH)}`)
  }
}

function scanAssetForWildcardHosts(path, label, errors) {
  const stat = statSync(path)
  if (stat.size > MAX_SCAN_BYTES) return
  const text = readFileSync(path, 'utf8')
  if (WILDCARD_HOST_RE.test(text)) {
    errors.push(`required prepared asset ${label} carries a wildcard aiapp.run host`)
  }
}

function auditOnePreparedCacheDir(cacheDir, pin, name) {
  const errors = []
  for (const assetPath of pin.requiredAssets) {
    const absPath = join(cacheDir, assetPath)
    if (!existsSync(absPath)) {
      errors.push(`required prepared asset missing: ${assetPath} (cache ${name})`)
      continue
    }
    const stat = statSync(absPath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      errors.push(`required prepared asset ${assetPath} (cache ${name}) must be a regular non-symlink file`)
      continue
    }
    const resolved = resolve(absPath)
    if (!isWithinRoot(resolve(cacheDir), resolved)) {
      errors.push(`required prepared asset ${assetPath} (cache ${name}) resolves outside the cache directory`)
      continue
    }
    if (assetPath.endsWith('prepared.json')) {
      let marker
      try {
        marker = JSON.parse(readFileSync(absPath, 'utf8'))
      } catch (error) {
        errors.push(`prepared.json marker is not valid JSON (cache ${name}): ${String(error)}`)
        continue
      }
      if (!isPlainObject(marker)) {
        errors.push(`prepared.json marker must be an object (cache ${name})`)
        continue
      }
      if (marker['format'] !== pin.preparation.format || marker['revision'] !== pin.commit) {
        errors.push(
          `prepared.json marker does not match the pinned identity (cache ${name}): format ${JSON.stringify(marker['format'])}, revision ${JSON.stringify(marker['revision'])}`,
        )
        continue
      }
      if (typeof marker['lockDigest'] !== 'string' || !/^[0-9a-f]{64}$/.test(marker['lockDigest'])) {
        errors.push(`prepared.json marker lockDigest must be a lowercase 64-hex digest (cache ${name})`)
        continue
      }
    }
    scanAssetForBakedPaths(absPath, `${assetPath} (cache ${name})`, errors)
    if (pin.hygiene.rejectWildcardHosts === true) {
      scanAssetForWildcardHosts(absPath, `${assetPath} (cache ${name})`, errors)
    }
  }
  return errors
}

export function auditPreparedCache(cacheRoot, pin) {
  if (!existsSync(cacheRoot)) {
    return [`prepared cache root missing at ${cacheRoot}`]
  }
  const rootStat = statSync(cacheRoot)
  if (!rootStat.isDirectory()) {
    return [`prepared cache root ${cacheRoot} must be a directory`]
  }
  const prefix = `${String(pin.preparation.format)}-${pin.commit}-`
  const matching = readdirSync(cacheRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink() && entry.name.startsWith(prefix))
    .map((entry) => entry.name)
    .sort()
  if (matching.length === 0) {
    return [`prepared cache missing for pinned commit ${pin.commit} (no ${JSON.stringify(prefix + '*')} directory)`]
  }
  const aggregated = []
  for (const name of matching) {
    const dirErrors = auditOnePreparedCacheDir(join(cacheRoot, name), pin, name)
    if (dirErrors.length === 0) {
      return []
    }
    aggregated.push(...dirErrors)
  }
  return aggregated
}

function auditLiveForkReadme(runtimeRepoDir, pin, errors) {
  const readmePath = join(runtimeRepoDir, 'packages/vivari-runtime/README.md')
  if (!existsSync(readmePath)) {
    errors.push(`live fork README missing at ${readmePath}`)
    return
  }
  const text = readFileSync(readmePath, 'utf8')
  if (!text.includes(pin.commit)) {
    errors.push(`commit drift: the live vivari-runtime README no longer records the pinned commit ${pin.commit}`)
  }
}

export function verifyVivariRuntimePin(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT)
  const pinPath = typeof options.pinPath === 'string' ? resolve(options.pinPath) : join(repoRoot, 'scripts/vivari-runtime-pin.json')
  const errors = []
  const checks = ['pin-document']

  let pin = null
  if (!existsSync(pinPath)) {
    errors.push(`runtime pin document missing at ${pinPath}`)
  } else {
    let raw
    try {
      raw = JSON.parse(readFileSync(pinPath, 'utf8'))
    } catch (error) {
      errors.push(`runtime pin document is not valid JSON at ${pinPath}: ${String(error)}`)
      raw = null
    }
    if (raw !== null) {
      const parsed = parseVivariRuntimePinDocument(raw)
      errors.push(...parsed.errors.map((entry) => `${entry} (${pinPath})`))
      pin = parsed.pin
    }
  }

  if (pin !== null && typeof options.preparedCacheRoot === 'string') {
    checks.push('prepared-cache')
    errors.push(
      ...auditPreparedCache(resolve(options.preparedCacheRoot), pin).map((entry) => `${entry} (cache root ${resolve(options.preparedCacheRoot)})`),
    )
  }

  const liveReadmeRoot =
    typeof options.runtimeRepoDir === 'string'
      ? resolve(options.runtimeRepoDir)
      : typeof options.dshDir === 'string'
        ? resolve(options.dshDir)
        : existsSync(join(repoRoot, 'packages/vivari-runtime/README.md'))
          ? repoRoot
          : null

  if (pin !== null && liveReadmeRoot !== null) {
    checks.push('live-fork-readme')
    auditLiveForkReadme(liveReadmeRoot, pin, errors)
  }

  return { ok: errors.length === 0, checks, pin, errors }
}

export function loadVivariRuntimePinDocument(pinPath = join(REPO_ROOT, 'scripts/vivari-runtime-pin.json')) {
  let raw
  try {
    raw = JSON.parse(readFileSync(pinPath, 'utf8'))
  } catch (error) {
    throw new Error(`runtime pin document is not valid JSON at ${pinPath}: ${String(error)}`)
  }
  return raw
}
