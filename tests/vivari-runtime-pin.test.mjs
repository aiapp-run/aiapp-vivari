import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  AUTHORITATIVE_PIN_COMMIT,
  AUTHORITATIVE_PREPARATION_FORMAT,
  AUTHORITATIVE_UPSTREAM_URL,
  REQUIRED_MINIMUM_ASSETS,
  auditPreparedCache,
  loadVivariRuntimePinDocument,
  parseVivariRuntimePinDocument,
  verifyVivariRuntimePin,
} from '../scripts/verify-vivari-runtime-pin.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DRIFT_COMMIT = 'b'.repeat(40)
const LOCK_DIGEST = 'c'.repeat(64)

function makeTempRoot(label) {
  return mkdtempSync(join(tmpdir(), `vivari-pin-${label}-`))
}

function makePinDoc(overrides = {}) {
  return {
    schema: 'vivari-runtime-pin.v1',
    upstream: { url: AUTHORITATIVE_UPSTREAM_URL, sourceMode: 'fork-submodule', submodulePath: 'vendor/vivari' },
    commit: AUTHORITATIVE_PIN_COMMIT,
    fork: { upstreamCommit: 'd2719f9fdd9a0f4feafde7e2e5a9efd46d8c06ff', forkCommits: 16 },
    preparation: {
      format: AUTHORITATIVE_PREPARATION_FORMAT,
      cacheIdentity: '{format}-{revision}-{lockDigest12}',
      cacheRoot: '.local/vivari',
      lockDigestInputs: [
        'packages/dsh-vivari-runtime/inputs/vivari-package-lock.json',
        'vendor/vivari/packages/studio/bun.lock',
      ],
    },
    requiredAssets: [...REQUIRED_MINIMUM_ASSETS],
    hygiene: { rejectBakedHostPaths: true, rejectWildcardHosts: true },
    ...overrides,
  }
}

function makePreparedCache(root, { commit = AUTHORITATIVE_PIN_COMMIT, lockDigest = LOCK_DIGEST, omit = [], bakeHostPathIn = null, wildcardIn = null, markerLockDigest = LOCK_DIGEST } = {}) {
  const cacheDir = join(root, `${String(AUTHORITATIVE_PREPARATION_FORMAT)}-${commit}-${lockDigest.slice(0, 12)}`)
  const assets = {
    'prepared.json': JSON.stringify({ format: AUTHORITATIVE_PREPARATION_FORMAT, revision: commit, lockDigest: markerLockDigest }),
    'source/packages/core/dist/index.js': 'export const vivariCore = "pinned";\n',
    'source/packages/core/dist/index.d.ts': 'export declare const vivariCore: string;\n',
    'source/packages/studio/public/vendor/npm-pack.bin': 'packed\n',
    'studio/packages/studio/node_modules/vite/package.json': JSON.stringify({ name: 'vite', version: '0.0.0' }),
  }
  for (const [relPath, contents] of Object.entries(assets)) {
    if (omit.includes(relPath)) continue
    const absPath = join(cacheDir, relPath)
    mkdirSync(dirname(absPath), { recursive: true })
    let payload = contents
    if (bakeHostPathIn === relPath) payload = `${contents}// staging leftovers at /${'home'}/whc/vivari-prep\n`
    if (wildcardIn === relPath) payload = `${contents}// preview: https://*.vivari.${'aiapp'}.run\n`
    writeFileSync(absPath, payload, 'utf8')
  }
  return cacheDir
}

test('vivari runtime pin: the recorded repository pin matches the authoritative commit, format, and required assets', () => {
  const pin = loadVivariRuntimePinDocument(join(REPO_ROOT, 'scripts/vivari-runtime-pin.json'))
  assert.equal(pin.commit, AUTHORITATIVE_PIN_COMMIT)
  assert.equal(pin.upstream.url, AUTHORITATIVE_UPSTREAM_URL)
  assert.equal(pin.preparation.format, AUTHORITATIVE_PREPARATION_FORMAT)
  for (const required of REQUIRED_MINIMUM_ASSETS) {
    assert.ok(pin.requiredAssets.includes(required), `the pin must record ${required}`)
  }
  const parsed = parseVivariRuntimePinDocument(pin)
  assert.deepEqual(parsed.errors, [])
  assert.equal(parsed.ok, true)
  const result = verifyVivariRuntimePin()
  assert.equal(result.ok, true, result.errors.join('\n'))
  assert.deepEqual(result.errors, [])
  assert.ok(result.checks.includes('pin-document'))
})

test('vivari runtime pin: a complete prepared cache with a matching marker audits clean', () => {
  const root = makeTempRoot('clean')
  try {
    makePreparedCache(root)
    const pin = parseVivariRuntimePinDocument(makePinDoc()).pin
    if (pin === null) throw new Error('fixture pin must parse')
    assert.deepEqual(auditPreparedCache(root, pin), [])
    const result = verifyVivariRuntimePin({
      pinPath: (() => {
        const pinPath = join(root, 'vivari-runtime-pin.json')
        writeFileSync(pinPath, JSON.stringify(makePinDoc(), null, 2))
        return pinPath
      })(),
      preparedCacheRoot: root,
    })
    assert.equal(result.ok, true, result.errors.join('\n'))
    assert.ok(result.checks.includes('prepared-cache'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('vivari runtime pin: fails closed on commit drift inside the pin document', () => {
  const parsed = parseVivariRuntimePinDocument(makePinDoc({ commit: DRIFT_COMMIT }))
  assert.equal(parsed.ok, false)
  assert.ok(parsed.errors.some((error) => error.includes('commit drift') && error.includes(DRIFT_COMMIT)))
})

test('vivari runtime pin: fails closed on a stale preparation format 1', () => {
  const parsed = parseVivariRuntimePinDocument(makePinDoc({ preparation: { format: 1 } }))
  assert.equal(parsed.ok, false)
  assert.ok(parsed.errors.some((error) => error.includes('stale preparation format 1')))
})

test('vivari runtime pin: fails closed on a prepared cache missing a required asset', () => {
  const root = makeTempRoot('missing-asset')
  try {
    makePreparedCache(root, { omit: ['studio/packages/studio/node_modules/vite/package.json'] })
    const pin = parseVivariRuntimePinDocument(makePinDoc()).pin
    if (pin === null) throw new Error('fixture pin must parse')
    const errors = auditPreparedCache(root, pin)
    assert.equal(errors.length >= 1, true)
    assert.ok(errors.some((error) => error.includes('required prepared asset missing: studio/packages/studio/node_modules/vite/package.json')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('vivari runtime pin: fails closed on prototype-polluted pin documents', () => {
  const pollutedText = JSON.stringify(makePinDoc()).replace('"commit"', '"__proto__":{"polluted":true},"commit"')
  const parsed = parseVivariRuntimePinDocument(JSON.parse(pollutedText))
  assert.equal(parsed.ok, false)
  assert.ok(parsed.errors.some((error) => error.includes('forbidden key "__proto__"')))
  const constructorPolluted = JSON.parse(JSON.stringify(makePinDoc({ upstream: { url: AUTHORITATIVE_UPSTREAM_URL } })))
  Object.defineProperty(constructorPolluted.upstream, 'constructor', {
    value: { polluted: true },
    enumerable: true,
    configurable: true,
    writable: true,
  })
  const constructorParsed = parseVivariRuntimePinDocument(constructorPolluted)
  assert.equal(constructorParsed.ok, false)
  assert.ok(constructorParsed.errors.some((error) => error.includes('forbidden key "constructor"')))
})

test('vivari runtime pin: fails closed on baked host paths inside prepared assets', () => {
  const root = makeTempRoot('baked-path')
  try {
    makePreparedCache(root, { bakeHostPathIn: 'source/packages/core/dist/index.js' })
    const pin = parseVivariRuntimePinDocument(makePinDoc()).pin
    if (pin === null) throw new Error('fixture pin must parse')
    const errors = auditPreparedCache(root, pin)
    assert.equal(errors.length >= 1, true)
    assert.ok(errors.some((error) => error.includes('bakes the host path') && error.includes('source/packages/core/dist/index.js')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('vivari runtime pin: fails closed on wildcard aiapp.run hosts inside prepared assets', () => {
  const root = makeTempRoot('wildcard')
  try {
    makePreparedCache(root, { wildcardIn: 'source/packages/core/dist/index.js' })
    const pin = parseVivariRuntimePinDocument(makePinDoc()).pin
    if (pin === null) throw new Error('fixture pin must parse')
    const errors = auditPreparedCache(root, pin)
    assert.ok(errors.some((error) => error.includes('carries a wildcard aiapp.run host') && error.includes('source/packages/core/dist/index.js')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('vivari runtime pin: the live fork README cross-check drifts fail closed and matching readmes pass', () => {
  const driftRoot = makeTempRoot('readme-drift')
  const matchRoot = makeTempRoot('readme-match')
  try {
    mkdirSync(join(driftRoot, 'packages/dsh-vivari-runtime'), { recursive: true })
    writeFileSync(
      join(driftRoot, 'packages/dsh-vivari-runtime/README.md'),
      `The pin is the fork branch tip ${DRIFT_COMMIT} (stale).\n`,
      'utf8',
    )
    mkdirSync(join(matchRoot, 'packages/dsh-vivari-runtime'), { recursive: true })
    writeFileSync(
      join(matchRoot, 'packages/dsh-vivari-runtime/README.md'),
      `The pin is the fork branch tip ${AUTHORITATIVE_PIN_COMMIT} (16 fork commits).\n`,
      'utf8',
    )

    const driftResult = verifyVivariRuntimePin({ dshDir: driftRoot })
    assert.equal(driftResult.ok, false)
    assert.ok(driftResult.errors.some((error) => error.includes('commit drift: the live dsh-vivari-runtime README no longer records the pinned commit')))

    const matchResult = verifyVivariRuntimePin({ dshDir: matchRoot })
    assert.equal(matchResult.ok, true, matchResult.errors.join('\n'))
    assert.ok(matchResult.checks.includes('live-fork-readme'))
  } finally {
    rmSync(driftRoot, { recursive: true, force: true })
    rmSync(matchRoot, { recursive: true, force: true })
  }
})

test('vivari runtime pin: fails closed when the pin document is absent or unparseable', () => {
  const missing = verifyVivariRuntimePin({ pinPath: join(REPO_ROOT, 'scripts/definitely-absent-pin.json') })
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.some((error) => error.includes('runtime pin document missing')))

  const root = makeTempRoot('unparseable')
  try {
    const pinPath = join(root, 'vivari-runtime-pin.json')
    writeFileSync(pinPath, '{ "schema": "vivari-runtime-pin.v1", ', 'utf8')
    const result = verifyVivariRuntimePin({ pinPath })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((error) => error.includes('runtime pin document is not valid JSON')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
