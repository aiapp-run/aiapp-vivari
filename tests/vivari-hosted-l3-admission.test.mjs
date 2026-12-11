import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import {
  aiappCoreDistStatus,
  resolveAiappCoreDir,
  stageVivariCandidateDirectory,
} from '../scripts/pack-vivari-candidate.mjs'
import { readTestPortBand } from './vivari-test-port-band.mjs'

const HOSTED_ORIGIN = 'https://vivari.aiapp.run'
const APP_ID = 'vivari'
const ENVIRONMENT = 'local'
const COMPATIBILITY_DATE = '2026-07-12'
const FIXED_NOW = '2026-12-10T00:00:01.000Z'
const PUBLISHER = 'vivari-hosted-l3-admission-test'

const CORE_DIR = resolveAiappCoreDir()
const DIST_STATUS = aiappCoreDistStatus(CORE_DIR)
const TEST_PORT_BAND = readTestPortBand(1)
const MISSING_TOOLING = ['node_modules/miniflare/package.json', 'node_modules/esbuild/package.json']
  .filter((entry) => !existsSync(join(CORE_DIR, entry)))

if (!DIST_STATUS.ready) {
  throw new Error(
    `aiapp-core dist unavailable at ${DIST_STATUS.coreDir}: missing ${DIST_STATUS.missing.join(', ')} (set AIAPP_CORE_DIR to an absolute checkout and build dist)`,
  )
}
if (MISSING_TOOLING.length > 0) {
  throw new Error(`aiapp-core L3 tooling unavailable at ${CORE_DIR}: missing ${MISSING_TOOLING.join(', ')}`)
}
let miniflarePort = -1

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireFunction(record, key) {
  const value = record[key]
  if (typeof value !== 'function') throw new TypeError(`Miniflare binding method ${key} is unavailable`)
  return (...args) => Reflect.apply(value, record, args)
}

function parseD1Database(value, counters) {
  if (!isRecord(value)) throw new TypeError('Miniflare D1 binding is unavailable')
  const rawPrepare = requireFunction(value, 'prepare')
  const rawBatch = requireFunction(value, 'batch')
  const rawExec = requireFunction(value, 'exec')
  const backingStatements = new WeakMap()

  function parseStatement(rawStatement) {
    if (!isRecord(rawStatement)) throw new TypeError('Miniflare D1 statement has an invalid shape')
    const rawBind = requireFunction(rawStatement, 'bind')
    const rawFirst = requireFunction(rawStatement, 'first')
    const rawAll = requireFunction(rawStatement, 'all')
    const rawRun = requireFunction(rawStatement, 'run')
    const statement = {
      bind(...values) {
        return parseStatement(Reflect.apply(rawBind, rawStatement, values))
      },
      async first() {
        const result = await Reflect.apply(rawFirst, rawStatement, [])
        return result === null ? null : result
      },
      async all() {
        const result = await Reflect.apply(rawAll, rawStatement, [])
        if (!isRecord(result) || !Array.isArray(result['results'])) {
          throw new TypeError('Miniflare D1 all() result has an invalid shape')
        }
        return { results: result['results'] }
      },
      async run() {
        counters.runs += 1
        const result = await Reflect.apply(rawRun, rawStatement, [])
        if (!isRecord(result) || !isRecord(result['meta']) || typeof result['meta']['changes'] !== 'number') {
          throw new TypeError('Miniflare D1 run() result has an invalid shape')
        }
        return { meta: { changes: result['meta']['changes'] } }
      },
    }
    backingStatements.set(statement, rawStatement)
    return statement
  }

  return {
    prepare(query) {
      return parseStatement(Reflect.apply(rawPrepare, value, [query]))
    },
    async batch(statements) {
      const rawStatements = statements.map((statement) => {
        const backing = backingStatements.get(statement)
        if (backing === undefined) throw new TypeError('D1 batch received a statement from another binding')
        return backing
      })
      counters.batches += 1
      const results = await Reflect.apply(rawBatch, value, [rawStatements])
      if (!Array.isArray(results)) throw new TypeError('Miniflare D1 batch() result has an invalid shape')
      return results.map((entry) => {
        if (!isRecord(entry) || !isRecord(entry['meta']) || typeof entry['meta']['changes'] !== 'number') {
          throw new TypeError('Miniflare D1 batch result entry has an invalid shape')
        }
        return { meta: { changes: entry['meta']['changes'] } }
      })
    },
    async exec(query) {
      return await Reflect.apply(rawExec, value, [query])
    },
  }
}

function parseR2Bucket(value, counters) {
  if (!isRecord(value)) throw new TypeError('Miniflare R2 binding is unavailable')
  const rawGet = requireFunction(value, 'get')
  const rawPut = requireFunction(value, 'put')
  const rawHead = requireFunction(value, 'head')
  return {
    async get(key) {
      const object = await Reflect.apply(rawGet, value, [key])
      if (object === null) return null
      if (!isRecord(object)) throw new TypeError('Miniflare R2 object has an invalid shape')
      const rawArrayBuffer = requireFunction(object, 'arrayBuffer')
      return {
        async arrayBuffer() {
          const result = await Reflect.apply(rawArrayBuffer, object, [])
          if (!(result instanceof ArrayBuffer)) throw new TypeError('Miniflare R2 body is not an ArrayBuffer')
          return result
        },
      }
    },
    async put(key, bytes, options) {
      counters.puts += 1
      return await Reflect.apply(rawPut, value, [key, bytes, options])
    },
    async head(key) {
      return await Reflect.apply(rawHead, value, [key])
    },
  }
}

function parseWorkerBindings(value, counters) {
  if (!isRecord(value)) throw new TypeError('Miniflare bindings have an invalid shape')
  return {
    db: parseD1Database(value['CATALOG_DB'], counters),
    bucket: parseR2Bucket(value['ARTIFACTS_BUCKET'], counters),
  }
}

function isPortFree(port) {
  return new Promise((resolveFree) => {
    const server = net.createServer()
    server.once('error', () => resolveFree(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolveFree(true)))
  })
}

async function pickPortInBand() {
  for (let port = TEST_PORT_BAND.start; port <= TEST_PORT_BAND.end; port += 1) {
    if (await isPortFree(port)) return port
  }
  throw new Error(
    `no free port inside AIAPP_TEST_PORT_BAND ${String(TEST_PORT_BAND.start)}-${String(TEST_PORT_BAND.end)}`,
  )
}

async function bundleHostedWorker(outDir, coreDir) {
  const esbuild = createRequire(join(coreDir, 'package.json'))('esbuild')
  const result = await esbuild.build({
    entryPoints: { worker: join(coreDir, 'src/runtime/hosted-worker.ts') },
    bundle: true,
    entryNames: '[name]',
    format: 'esm',
    metafile: true,
    outdir: outDir,
    platform: 'neutral',
    external: ['node:*'],
    target: 'es2022',
    logLevel: 'silent',
  })
  const nodeSpecifiers = Object.values(result.metafile.inputs).flatMap((input) =>
    input.imports.map((dependency) => dependency.path).filter((specifier) => specifier.startsWith('node:')),
  )
  return { workerPath: join(outDir, 'worker.js'), nodeSpecifiers }
}

async function requestHostedEntry(miniflare, host, pathname = '/', method = 'GET', extraHeaders = {}) {
  await miniflare.ready
  return await new Promise((resolveRequest, rejectRequest) => {
    const outgoing = httpRequest(
      {
        hostname: '127.0.0.1',
        port: miniflarePort,
        path: pathname,
        method,
        headers: { host, ...extraHeaders },
      },
      (incoming) => {
        const chunks = []
        incoming.on('data', (chunk) => chunks.push(new Uint8Array(chunk)))
        incoming.on('end', () => {
          const headers = new Headers()
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value)
          }
          resolveRequest(
            new Response(Buffer.concat(chunks), {
              status: incoming.statusCode ?? 500,
              headers,
            }),
          )
        })
      },
    )
    outgoing.on('error', rejectRequest)
    outgoing.end()
  })
}

async function importCoreRuntimeModule(relPath) {
  return await import(pathToFileURL(join(CORE_DIR, relPath)).href)
}

test('vivari hosted L3 admission: live miniflare D1+R2 admission, hosted-worker serving, replay idempotency, and monotonic revocation for https://vivari.aiapp.run', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vivari-hosted-l3-'))
  let miniflare
  try {
    const coreRequire = createRequire(join(CORE_DIR, 'package.json'))
    const miniflareModule = coreRequire('miniflare')
    const Miniflare = typeof miniflareModule === 'function' ? miniflareModule : miniflareModule.Miniflare
    if (typeof Miniflare !== 'function') throw new TypeError('miniflare binding did not expose a Miniflare constructor')

    const bundle = await bundleHostedWorker(join(root, 'bundle'), CORE_DIR)
    assert.deepEqual(bundle.nodeSpecifiers, [], 'the hosted worker bundle must stay free of node:* imports')

    const port = await pickPortInBand()
    miniflarePort = port
    miniflare = new Miniflare({
      modules: true,
      modulesRoot: dirname(bundle.workerPath),
      scriptPath: bundle.workerPath,
      compatibilityDate: COMPATIBILITY_DATE,
      host: '127.0.0.1',
      port,
      d1Databases: { CATALOG_DB: 'vivari-hosted-catalog' },
      r2Buckets: { ARTIFACTS_BUCKET: 'vivari-hosted-artifacts' },
      d1Persist: join(root, 'd1'),
      r2Persist: join(root, 'r2'),
    })

    const counters = { batches: 0, runs: 0, puts: 0 }
    const { db, bucket } = parseWorkerBindings(await miniflare.getBindings(), counters)

    const migrationSql = readFileSync(join(CORE_DIR, 'db/d1/migrations/0001_hosted_catalog.sql'), 'utf8')
    const migrationStatements = migrationSql
      .replace(/^\s*--.*$/gm, '')
      .split(';')
      .map((statement) => statement.trim())
      .filter(Boolean)
    assert.ok(migrationStatements.length >= 1, 'the hosted catalog migration must carry statements')
    for (const statement of migrationStatements) {
      await db.prepare(statement).run()
    }

    const staged = await stageVivariCandidateDirectory({
      origin: HOSTED_ORIGIN,
      outDir: join(root, 'candidate-root'),
    })
    const { loadHostedCandidateWorkDir } = await importCoreRuntimeModule('dist/control/store-publish/hosted-workdir-loader.js')
    const loaded = loadHostedCandidateWorkDir(staged.candidateDir, {
      appId: APP_ID,
      environment: ENVIRONMENT,
      allowedOrigins: [HOSTED_ORIGIN],
      candidateReleaseId: staged.releaseId,
      workRoot: staged.workRoot,
    })

    const tamperedRoot = join(root, 'tampered-candidate')
    const tamperedDir = join(tamperedRoot, 'candidate')
    mkdirSync(join(tamperedDir, 'artifacts'), { recursive: true })
    writeFileSync(join(tamperedDir, 'lock.json'), readFileSync(join(staged.candidateDir, 'lock.json')))
    writeFileSync(join(tamperedDir, 'candidate.json'), readFileSync(join(staged.candidateDir, 'candidate.json')))
    const tamperedIndexHtml = loaded.lock.artifacts.find((artifact) => artifact.role === 'index-html')
    if (tamperedIndexHtml === undefined) throw new Error('the candidate lock declares no index-html artifact')
    writeFileSync(
      join(tamperedDir, 'artifacts', tamperedIndexHtml.digest.slice('sha256:'.length)),
      'tampered candidate bytes',
    )
    assert.throws(() =>
      loadHostedCandidateWorkDir(tamperedDir, {
        appId: APP_ID,
        environment: ENVIRONMENT,
        allowedOrigins: [HOSTED_ORIGIN],
        candidateReleaseId: staged.releaseId,
        workRoot: tamperedRoot,
      }),
    )

    const admissionInput = (operationId, expectedGeneration) => ({
      db,
      bucket,
      scope: {
        appId: APP_ID,
        environment: ENVIRONMENT,
        allowedOrigins: [HOSTED_ORIGIN],
        candidateReleaseId: staged.releaseId,
      },
      publisher: PUBLISHER,
      operationId,
      expectedGeneration,
      lock: loaded.lock,
      artifacts: loaded.artifacts,
      now: FIXED_NOW,
    })

    const { admitHostedCandidateToD1AndR2, revokeHostedEntryInD1 } = await importCoreRuntimeModule(
      'dist/control/store-publish/hosted-admission.js',
    )
    const firstPublish = await admitHostedCandidateToD1AndR2(admissionInput('vivari-admit-0001', 0))
    assert.equal(firstPublish.status, 'published')
    assert.equal(firstPublish.duplicate, false)
    assert.equal(firstPublish.generation, 1)

    const indexHtmlRecord = loaded.lock.artifacts.find((artifact) => artifact.role === 'index-html')
    if (indexHtmlRecord === undefined) throw new Error('the candidate lock declares no index-html artifact')
    const indexHtmlBytes = loaded.artifacts.get(indexHtmlRecord.digest)
    if (indexHtmlBytes === undefined) throw new Error('the loaded candidate lacks index-html bytes')

    const okResponse = await requestHostedEntry(miniflare, 'vivari.aiapp.run')
    assert.equal(okResponse.status, 200)
    const okBody = new Uint8Array(await okResponse.arrayBuffer())
    assert.deepEqual(okBody, indexHtmlBytes)
    const okText = Buffer.from(okBody).toString('utf8')
    assert.equal(/<\s*script\b/i.test(okText), false, 'the served layer-1 html must carry zero script tags')
    assert.ok(okText.includes('Vivari Studio'), 'the served html must carry the bilingual Vivari Studio face')
    assert.equal(okResponse.headers.get('link'), `<${HOSTED_ORIGIN}/>; rel="canonical"`)
    assert.equal(okResponse.headers.get('x-aiapp-release'), staged.releaseId)
    const { BASELINE_SECURITY_HEADERS } = await importCoreRuntimeModule('dist/runtime/security-headers.js')
    for (const [name, value] of Object.entries(BASELINE_SECURITY_HEADERS)) {
      assert.equal(okResponse.headers.get(name), value, `baseline security header ${name} must match`)
    }

    const foreignHost = await requestHostedEntry(miniflare, 'other.aiapp.run')
    assert.equal(foreignHost.status, 404)
    assert.equal((await foreignHost.arrayBuffer()).byteLength, 0, 'the 404 must stay bare')

    const trailingDotHost = await requestHostedEntry(miniflare, `${HOSTED_ORIGIN.replace('https://', '')}.`)
    assert.equal(trailingDotHost.status, 404)

    const spoofedForwardedHost = await requestHostedEntry(miniflare, 'other.aiapp.run', '/', 'GET', {
      'x-forwarded-host': 'vivari.aiapp.run',
    })
    assert.equal(spoofedForwardedHost.status, 404, 'a spoofed forwarded host must never bypass the host header gate')

    const writesBeforeReplay = { batches: counters.batches, runs: counters.runs, puts: counters.puts }
    const replay = await admitHostedCandidateToD1AndR2(admissionInput('vivari-admit-0001', 0))
    assert.equal(replay.duplicate, true)
    assert.equal(replay.generation, 1)
    assert.equal(counters.batches, writesBeforeReplay.batches, 'the replay must issue zero extra D1 batches')
    assert.equal(counters.runs, writesBeforeReplay.runs, 'the replay must issue zero extra D1 runs')
    assert.equal(counters.puts, writesBeforeReplay.puts, 'the replay must issue zero extra R2 puts')
    const replayResponse = await requestHostedEntry(miniflare, 'vivari.aiapp.run')
    assert.equal(replayResponse.status, 200)
    assert.deepEqual(new Uint8Array(await replayResponse.arrayBuffer()), indexHtmlBytes)

    const revocation = await revokeHostedEntryInD1(db, { origin: HOSTED_ORIGIN })
    assert.equal(revocation.revoked, true)
    const revokedResponse = await requestHostedEntry(miniflare, 'vivari.aiapp.run')
    assert.equal(revokedResponse.status, 404)
    assert.equal((await revokedResponse.arrayBuffer()).byteLength, 0)

    const revocationReplay = await revokeHostedEntryInD1(db, { origin: HOSTED_ORIGIN })
    assert.equal(revocationReplay.revoked, false, 'revocation must be monotonic')
    assert.equal(revocationReplay.bindingGeneration, revocation.bindingGeneration)
    const stillRevokedResponse = await requestHostedEntry(miniflare, 'vivari.aiapp.run')
    assert.equal(stillRevokedResponse.status, 404)
  } finally {
    if (miniflare !== undefined) await miniflare.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
