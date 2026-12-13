import { Vivari, resetVfs } from '@vivari/core'
import { connectLocalRuntimeChannel } from './src/local-channel.ts'
import { CONNECTION_HANDOFF_TIMEOUT_MS, receiveEmbeddedConnectionKey } from './src/connection-handoff.ts'
import { connectBrowserRuntime } from './runtime-client.ts'
import { decodeRuntimeSource, snapshotRuntimeSource } from './src/runtime-source.ts'
import { resolveLocalVivariPreviewOrigin } from './src/local-preview-origin.ts'
import { browserDevelopmentPreviewOrigin, browserDevelopmentRuntimeBase } from './runtime-config.ts'

const status = document.createElement('p')
status.setAttribute('role', 'status')
status.textContent = 'Connecting to the local DSH workspace…'
document.getElementById('root')!.append(status)
const lifetime = new AbortController()
let runtime: Vivari | undefined
let connection: ReturnType<typeof connectLocalRuntimeChannel> | undefined
window.addEventListener('pagehide', () => {
  const active = connection
  if (active) void active.request('cancel').finally(() => active.close()).catch(() => undefined)
  lifetime.abort()
  runtime?.teardown()
}, { once: true })

async function boot() {
  const channel = connectLocalRuntimeChannel(await receiveEmbeddedConnectionKey(window, CONNECTION_HANDOFF_TIMEOUT_MS), lifetime.signal)
  connection = channel
  if (!crossOriginIsolated) throw Error('Local execution requires an isolated runtime window')
  if (!navigator.locks) throw Error('This browser does not provide workspace locking')
  await navigator.locks.request('vivari-runtime-lock', { ifAvailable: true }, async lock => {
    if (!lock) throw Error('Another browser runtime is open; close it before reconnecting')
    const payload = await channel.request('read')
    if (typeof payload !== 'object' || payload === null || !('snapshot' in payload)
      || !('executionEnabled' in payload) || payload.executionEnabled !== true) throw Error('Local execution is not enabled')
    const snapshot = decodeRuntimeSource(payload.snapshot)
    const storage = await navigator.storage.getDirectory()
    let previousDraft = false
    try { await storage.getDirectoryHandle('vv-vfs'); previousDraft = true }
    catch (error) { if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error }
    if (previousDraft && !window.confirm('Replace the previous execution copy? Your DSH project files are retained.'))
      throw Error('Previous execution copy retained')
    await resetVfs()
    runtime = await Vivari.boot({ previewOrigin: resolveLocalVivariPreviewOrigin(browserDevelopmentPreviewOrigin, location.origin), previewPopout: 'isolated',
      serviceWorkerUrl: `${browserDevelopmentRuntimeBase}sw.js`, signal: lifetime.signal })
    const root = ['', 'home', 'user', 'projects', `vivari-${crypto.randomUUID()}`].join('/')
    await runtime.fs.mkdir(root, { recursive: true })
    for (const directory of snapshot.directories.filter(Boolean).sort((a, b) => a.split('/').length - b.split('/').length))
      await runtime.fs.mkdir(`${root}/${directory}`, { recursive: true })
    for (const [path, encoded] of Object.entries(snapshot.files)) {
      const parent = path.split('/').slice(0, -1).join('/')
      if (parent) await runtime.fs.mkdir(`${root}/${parent}`, { recursive: true })
      await runtime.fs.writeFile(`${root}/${path}`, Uint8Array.from(atob(encoded), char => char.charCodeAt(0)))
    }
    status.textContent = 'Local runtime connected. Keep this window open until execution finishes.'
    await connectBrowserRuntime({ bridge: runtime.internal, root, signal: lifetime.signal,
      request: channel.request, snapshot: () => snapshotRuntimeSource(runtime!.internal, root, snapshot.root),
      status: (_state, message) => { status.textContent = message },
    })
  })
}

void boot().catch(() => {
  status.textContent = 'Local execution stopped. Your original DSH project is retained; reconnect from chat.'
}).finally(async () => {
  runtime?.teardown()
  try { await connection?.request('cancel') } catch { /* The parent may already have closed. */ }
  connection?.close()
})
