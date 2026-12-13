import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { startVivariDevelopment } from './src/server.ts'
import { browserDevelopmentLaunchUrl } from './src/launch-contract.ts'
import { requireVivariPreparation } from './src/prepared.ts'

const apiPort = Number(process.env.DSH_VIVARI_FIXTURE_API_PORT ?? 19960)
const apiOrigin = `http://localhost:${apiPort}`
const editorOrigin = `http://127.0.0.1:${process.env.DSH_VIVARI_FIXTURE_EDITOR_PORT ?? 19963}`
const previewOrigin = `http://127.0.0.1:${process.env.DSH_VIVARI_FIXTURE_PREVIEW_PORT ?? 19964}`
const owner = 'local-fixture-owner'
const capability = 'a'.repeat(64)
const expiresAt = Date.now() + 15 * 60_000
const checkOnly = process.argv.includes('--check-only')
const debugStudio = process.argv.includes('--studio')
if (process.argv.slice(2).some(arg => !['--check-only', '--studio'].includes(arg))) throw Error('Only --check-only/--studio are supported')
let delivered = false
let completed = false
const fixtureSnapshot = {
  root: '/local-probe/browser-project',
  files: {
    'package.json': btoa(JSON.stringify({ name: 'browser-project', private: true, scripts: { build: 'node build.cjs' } })),
    'build.cjs': btoa("console.log('local Vivari receiver fixture')\n"),
    'src/message.txt': btoa('This file came from the local-only receiver fixture.\n'),
  },
  directories: ['', 'src'],
}

async function jsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Uint8Array[] = []
  for await (const chunk of request) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.statusCode = status
  response.setHeader('Content-Type', 'application/json; charset=utf-8')
  response.end(JSON.stringify(value))
}

function serviceWorkerAssetPaths(source: string): string[] {
  const marker = 'const __VV_PRECACHE__ = '
  const markerAt = source.indexOf(marker)
  const end = source.indexOf(';', markerAt)
  if (markerAt < 0 || end < 0) return []
  const manifest: unknown = JSON.parse(source.slice(markerAt + marker.length, end))
  if (typeof manifest !== 'object' || manifest === null || !('assets' in manifest) || !Array.isArray(manifest.assets)) return []
  return manifest.assets.every((asset): asset is string => typeof asset === 'string') ? manifest.assets : []
}

function listen(server: ReturnType<typeof createServer>, port: number, host: string): Promise<void> {
  server.listen(port, host)
  return once(server, 'listening').then(() => undefined)
}

function close(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

const api = createServer((request, response) => {
  const origin = request.headers.origin
  if (origin !== editorOrigin) {
    response.statusCode = 403
    response.end()
    return
  }
  response.setHeader('Access-Control-Allow-Origin', editorOrigin)
  response.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type')
  response.setHeader('Vary', 'Origin')
  if (request.method === 'OPTIONS') {
    response.statusCode = 204
    response.end()
    return
  }
  if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${capability}`) {
    response.statusCode = 403
    response.end()
    return
  }
  const pathname = new URL(request.url ?? '/', apiOrigin).pathname
  const prefix = `/api/dsh-browser-development/${owner}/`
  if (!pathname.startsWith(prefix)) {
    response.statusCode = 404
    response.end()
    return
  }
  const operation = pathname.slice(prefix.length)
  void (async () => {
    if (operation === 'read') {
      sendJson(response, 200, { snapshot: fixtureSnapshot, expiresAt, executionEnabled: !debugStudio })
      return
    }
    if (operation === 'poll' && !debugStudio) {
      sendJson(response, 200, delivered ? (completed ? {} : { activeId: 'fixture-runtime-task' }) : {
        activeId: 'fixture-runtime-task', task: { id: 'fixture-runtime-task', timeoutMs: 60_000,
          source: `node -e 'require("fs").writeFileSync("src/message.txt","SDK runtime chain"); console.log("sdk-node-ok")' && node -e 'console.log(require("fs").readFileSync("src/message.txt","utf8"))'` },
      })
      delivered = true
      return
    }
    if (operation === 'output' && !debugStudio) {
      const body = await jsonBody(request)
      assert(typeof body === 'object' && body !== null && 'id' in body && body.id === 'fixture-runtime-task')
      sendJson(response, 200, { accepted: true })
      return
    }
    if (operation === 'complete' && !debugStudio) {
      const body = await jsonBody(request)
      assert(typeof body === 'object' && body !== null && 'code' in body && body.code === 0 && 'snapshot' in body)
      const snapshot = body.snapshot as typeof fixtureSnapshot
      assert.equal(atob(snapshot.files['src/message.txt']), 'SDK runtime chain')
      completed = true
      console.log(JSON.stringify({ event: 'vivari_sdk_runtime_chain_passed', actualBrowser: true, sourceReturned: true, code: body.code }))
      sendJson(response, 200, { applied: true })
      return
    }
    if (operation === 'apply') {
      const body = await jsonBody(request)
      if (typeof body !== 'object' || body === null || !('snapshot' in body)) {
        sendJson(response, 400, { error: 'INVALID_FIXTURE_APPLY' })
        return
      }
      const snapshot = body.snapshot
      const fileCount = typeof snapshot === 'object' && snapshot !== null && 'files' in snapshot
        && typeof snapshot.files === 'object' && snapshot.files !== null ? Object.keys(snapshot.files).length : 0
      const packageJson = typeof snapshot === 'object' && snapshot !== null && 'files' in snapshot
        && typeof snapshot.files === 'object' && snapshot.files !== null && 'package.json' in snapshot.files
        && typeof snapshot.files['package.json'] === 'string'
        ? Buffer.from(snapshot.files['package.json'], 'base64').toString('utf8') : ''
      console.log(JSON.stringify({ event: 'fixture_apply', fileCount, editedPackageJson: packageJson.includes('browser-project-edited') }))
      sendJson(response, 200, { applied: true })
      return
    }
    if (operation === 'cancel') {
      sendJson(response, 200, { cancelled: true })
      return
    }
    response.statusCode = 404
    response.end()
  })().catch(() => sendJson(response, 400, { error: 'INVALID_FIXTURE_REQUEST' }))
})

let studio: Awaited<ReturnType<typeof startVivariDevelopment>> | undefined
let closing: Promise<void> | undefined
const stop = () => { void closeAll().catch(error => { console.error(error); process.exitCode = 1 }) }
const closeAll = () => closing ??= (async () => {
  try { await studio?.close() }
  finally { await close(api) }
})()

process.once('SIGINT', stop)
process.once('SIGTERM', stop)

try {
  await listen(api, apiPort, '127.0.0.1')
  const prepared = requireVivariPreparation()
  studio = await startVivariDevelopment({
    studioRoot: `${prepared.source}/packages/studio`,
    toolchainRoot: prepared.studioToolchain,
    apiOrigin,
    editorPort: Number(process.env.DSH_VIVARI_FIXTURE_EDITOR_PORT ?? 19963),
    previewPort: Number(process.env.DSH_VIVARI_FIXTURE_PREVIEW_PORT ?? 19964),
    studio: debugStudio,
  })

  const editorHtml = await fetch(`${editorOrigin}/`)
  assert.equal(editorHtml.status, 200, 'the isolated editor should load')
  assert.equal(editorHtml.headers.get('cross-origin-opener-policy'), 'same-origin')
  assert.equal(editorHtml.headers.get('cross-origin-embedder-policy'), 'require-corp')
  assert.match(await editorHtml.text(), /src="\/assets\/[^\"]+\.js"/, 'the editor origin should serve the production Studio bundle')
  const editorWorker = await fetch(`${editorOrigin}/sw.js`)
  assert.equal(editorWorker.status, 200)
  assert.equal(editorWorker.headers.get('cross-origin-embedder-policy'), 'require-corp')
  assert.equal(editorWorker.headers.get('service-worker-allowed'), '/')

  const previewRoot = await fetch(`${previewOrigin}/`)
  assert.equal(previewRoot.status, 404, 'the preview origin must not serve the capability receiver UI')
  assert.equal((await fetch(`${previewOrigin}/index.html`)).status, 404)
  assert.equal((await fetch(`${previewOrigin}/unrelated-path`)).status, 404, 'unknown paths must not fall back to the receiver page')
  const previewEntry = await fetch(`${previewOrigin}/assets/index-not-a-runtime-asset.js`)
  assert.equal(previewEntry.status, 404, 'the preview origin must not serve non-runtime browser assets')
  const serviceWorker = await fetch(`${previewOrigin}/sw.js`)
  assert.equal(serviceWorker.status, 200)
  assert.equal(serviceWorker.headers.get('cross-origin-embedder-policy'), 'credentialless')
  assert.equal(serviceWorker.headers.get('cross-origin-resource-policy'), 'cross-origin')
  assert.equal(serviceWorker.headers.get('service-worker-allowed'), '/')
  const runtimeAssets = serviceWorkerAssetPaths(await serviceWorker.text())
  assert.ok(runtimeAssets.length > 0)
  const runtimeAsset = await fetch(new URL(runtimeAssets[0]!, previewOrigin))
  assert.equal(runtimeAsset.status, 200)
  assert.equal(runtimeAsset.headers.get('cross-origin-embedder-policy'), 'credentialless')
  const bridge = await fetch(`${previewOrigin}/__vv-bridge.html`)
  assert.equal(bridge.status, 200)
  assert.equal(bridge.headers.get('cross-origin-embedder-policy'), 'credentialless')
  assert.equal(bridge.headers.get('cross-origin-resource-policy'), 'cross-origin')

  const deniedFile = await fetch(`${editorOrigin}/@fs/restricted-host/packages/api/.dev.vars`)
  assert.ok([403, 404].includes(deniedFile.status), 'the editor origin must not expose product-local secrets')
  await deniedFile.body?.cancel()

  if (checkOnly) {
    await closeAll()
    console.log(JSON.stringify({ event: 'vivari_receiver_http_checks_passed', inference: false, gpu: false, actualBrowser: false }))
  } else {
    const launchUrl = browserDevelopmentLaunchUrl({
      origin: editorOrigin, owner, capability, expiresAt,
    }, apiOrigin)
    console.log(JSON.stringify({ event: 'vivari_fixture_ready', launchUrl, editorOrigin, previewOrigin,
      apiOrigin, auth: 'fake local fixture only', inference: false, gpu: false }))
  }
} catch (error) {
  await closeAll()
  throw error
}
