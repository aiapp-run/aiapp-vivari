import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  aiappCoreDistStatus,
  createArtifactFaceFromWorkDir,
  createCatalogFaceFromLock,
  importAiappCore,
  packVivariCandidate,
} from '../scripts/pack-vivari-candidate.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HOSTED_ORIGIN = 'https://vivari.aiapp.run'
const BAND_LOCAL_ORIGIN = 'http://127.0.0.1:19640'
const DEFAULT_LOCAL_ORIGIN = 'http://127.0.0.1:19690'
const CORE_STATUS = aiappCoreDistStatus()

function makeTempDir(label) {
  return mkdtempSync(join(tmpdir(), `vivari-assembly-${label}-`))
}

function releaseArtifactFaceBytes(packed, digest) {
  return readFileSync(join(packed.outDir, 'artifacts', digest.slice('sha256:'.length)))
}

test('vivari core assembly: buildApp builds the candidate for the band-local loopback origin and the hosted origin', async (t) => {
  if (!CORE_STATUS.ready) {
    return t.skip(`aiapp-core dist unavailable at ${CORE_STATUS.coreDir}: missing ${CORE_STATUS.missing.join(', ')}`)
  }
  const localPacked = await packVivariCandidate({ origin: BAND_LOCAL_ORIGIN, outDir: makeTempDir('local') })
  assert.match(localPacked.releaseId, /^sha256:[0-9a-f]{64}$/)
  assert.equal(localPacked.hostedOriginAllowlist, undefined)
  assert.deepEqual(localPacked.lock.app.domains, [BAND_LOCAL_ORIGIN])
  assert.equal(localPacked.lock.app.id, 'vivari')
  assert.equal(localPacked.shellAudit.kind, 'pass')
  const stagedLocal = JSON.parse(readFileSync(localPacked.stagedAppJsonPath, 'utf8'))
  assert.deepEqual(stagedLocal.domains, [BAND_LOCAL_ORIGIN])
  assert.deepEqual(
    stagedLocal.plugins,
    [{ id: 'vivari-shell', version: '0.1.0', exports: ['shell'] }],
  )

  const hostedPacked = await packVivariCandidate({ origin: HOSTED_ORIGIN, outDir: makeTempDir('hosted') })
  assert.match(hostedPacked.releaseId, /^sha256:[0-9a-f]{64}$/)
  assert.deepEqual(hostedPacked.hostedOriginAllowlist, [HOSTED_ORIGIN])
  assert.deepEqual(hostedPacked.lock.app.domains, [HOSTED_ORIGIN])
  assert.equal(hostedPacked.shellAudit.kind, 'pass')
  assert.notEqual(localPacked.releaseId, hostedPacked.releaseId, 'different domains must derive a different releaseId')
})

test('vivari core assembly: building twice in two separate temp directories yields byte-identical lock.json and identical releaseId', async (t) => {
  if (!CORE_STATUS.ready) {
    return t.skip(`aiapp-core dist unavailable at ${CORE_STATUS.coreDir}: missing ${CORE_STATUS.missing.join(', ')}`)
  }
  const first = await packVivariCandidate({ origin: DEFAULT_LOCAL_ORIGIN, outDir: makeTempDir('det-a') })
  const second = await packVivariCandidate({ origin: DEFAULT_LOCAL_ORIGIN, outDir: makeTempDir('det-b') })
  assert.equal(first.releaseId, second.releaseId)
  assert.equal(Buffer.compare(first.lockBytes, second.lockBytes), 0, 'lock.json bytes must be identical across builds')
})

test('vivari core assembly: handleHostedRequest serves the hosted candidate at https://vivari.aiapp.run/ with canonical Link, x-aiapp-release, and script-free layer-1 html', async (t) => {
  if (!CORE_STATUS.ready) {
    return t.skip(`aiapp-core dist unavailable at ${CORE_STATUS.coreDir}: missing ${CORE_STATUS.missing.join(', ')}`)
  }
  const { handleHostedRequest } = await importAiappCore()
  const packed = await packVivariCandidate({ origin: HOSTED_ORIGIN, outDir: makeTempDir('serve') })
  const catalog = createCatalogFaceFromLock(packed.lock, packed.releaseId)
  const artifacts = createArtifactFaceFromWorkDir(packed.outDir)

  const response = await handleHostedRequest({
    method: 'GET',
    url: `${HOSTED_ORIGIN}/`,
    catalog,
    artifacts,
  })
  assert.equal(response.status, 200)
  assert.equal(response.headers['x-aiapp-release'], packed.releaseId)
  assert.equal(response.headers.link, `<${HOSTED_ORIGIN}/>; rel="canonical"`)
  assert.equal(response.headers['content-type'], 'text/html; charset=utf-8')
  const bodyText = response.body === null ? '' : Buffer.from(response.body).toString('utf8')
  assert.equal(/<\s*script\b/i.test(bodyText), false, 'the served layer-1 html must carry zero script tags')
  assert.ok(bodyText.includes('Vivari Studio'), 'the served html must carry the authored shell brand')
  const indexHtmlRecord = packed.lock.artifacts.find((artifact) => artifact.role === 'index-html')
  assert.ok(indexHtmlRecord !== undefined, 'the lock must declare an index-html artifact')
  const pinnedBytes = releaseArtifactFaceBytes(packed, indexHtmlRecord.digest)
  assert.equal(bodyText, Buffer.from(pinnedBytes).toString('utf8'), 'served bytes must be the digest-pinned artifact bytes')

  const foreignOrigin = await handleHostedRequest({
    method: 'GET',
    url: 'http://127.0.0.1:19999/',
    catalog,
    artifacts,
  })
  assert.equal(foreignOrigin.status, 404)

  const unknownAsset = await handleHostedRequest({
    method: 'GET',
    url: `${HOSTED_ORIGIN}/assets/${'0'.repeat(64)}.js`,
    catalog,
    artifacts,
  })
  assert.equal(unknownAsset.status, 404)

  const postDenied = await handleHostedRequest({
    method: 'POST',
    url: `${HOSTED_ORIGIN}/`,
    catalog,
    artifacts,
  })
  assert.equal(postDenied.status, 405)
})

test('vivari core assembly: validatePluginDirDualNamespaces admits packages/vivari-dsh-bundle cleanly', async (t) => {
  if (!CORE_STATUS.ready) {
    return t.skip(`aiapp-core dist unavailable at ${CORE_STATUS.coreDir}: missing ${CORE_STATUS.missing.join(', ')}`)
  }
  const { validatePluginDirDualNamespaces } = await importAiappCore()
  const validated = await validatePluginDirDualNamespaces(
    { 'vivari-dsh-bundle': join(REPO_ROOT, 'packages/vivari-dsh-bundle') },
    'vivari-core-assembly',
  )
  const parsed = validated.packages.get('vivari-dsh-bundle')
  assert.ok(parsed !== undefined, 'the dsh bundle package must be admitted as a dual-namespace package')
  assert.equal(parsed.name, '@aiapp-vivari/dsh-bundle')
  assert.ok(parsed.dsh !== undefined, 'the dsh namespace must parse')
})
