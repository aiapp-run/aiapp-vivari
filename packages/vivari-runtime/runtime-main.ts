import { Vivari, resetVfs } from '@vivari/core'
import { consumedLaunch } from './launch.ts'
import { browserDevelopmentPreviewOrigin } from './runtime-config.ts'
import { connectBrowserRuntime } from './runtime-client.ts'
import { readBoundedRelayJson } from './src/relay-contract.ts'
import { decodeRuntimeSource, snapshotRuntimeSource } from './src/runtime-source.ts'

const status = document.createElement('p')
status.setAttribute('role', 'status')
status.textContent = 'Starting browser execution environment…'
document.getElementById('root')!.append(status)
const lifetime = new AbortController()
let runtime: Vivari | undefined
const launch = consumedLaunch.launch
const request = async (operation: 'read' | 'cancel' | 'poll' | 'output' | 'complete', body?: unknown, keepalive = false): Promise<unknown> => {
  if (!launch) throw Error(consumedLaunch.error)
  const response = await fetch(new URL(`/api/dsh-browser-development/${encodeURIComponent(launch.owner)}/${operation}`, launch.apiOrigin), {
    method: 'POST', mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error', keepalive,
    headers: { Authorization: `Bearer ${launch.capability}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw Error(`Computer connection failed (${response.status}); reconnect from DSH`)
  }
  return readBoundedRelayJson(response)
}
window.addEventListener('pagehide', () => {
  lifetime.abort()
  runtime?.teardown()
  if (launch) void request('cancel', undefined, true).catch(() => undefined)
}, { once: true })

async function boot() {
  if (!launch) throw Error(consumedLaunch.error)
  if (!crossOriginIsolated) throw Error('Browser runtime requires cross-origin isolation')
  // Never overwrite another live kernel sharing the same browser storage.
  if (!navigator.locks) throw Error('This browser does not provide workspace locking')
  await navigator.locks.request('vivari-runtime-lock', { ifAvailable: true }, async lock => {
    if (!lock) throw Error('Another browser runtime is open; close it before reconnecting')
    const payload = await request('read')
    if (typeof payload !== 'object' || payload === null || !('snapshot' in payload)
      || !('executionEnabled' in payload) || payload.executionEnabled !== true) throw Error('Browser execution is not enabled')
    const snapshot = decodeRuntimeSource(payload.snapshot)
    const storage = await navigator.storage.getDirectory()
    let previousDraft = false
    try { await storage.getDirectoryHandle('vv-vfs'); previousDraft = true }
    catch (error) { if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error }
    if (previousDraft && !window.confirm('Replace the previous browser working copy? Computer files are retained. Export any unsaved browser draft first.'))
      throw Error('Previous browser draft retained; reconnect when ready')
    await resetVfs()
    runtime = await Vivari.boot({ previewOrigin: browserDevelopmentPreviewOrigin, previewPopout: 'isolated', signal: lifetime.signal })
    const root = ['', 'home', 'user', 'projects', `vivari-${crypto.randomUUID()}`].join('/')
    await runtime.fs.mkdir(root, { recursive: true })
    for (const directory of snapshot.directories.filter(Boolean).sort((a, b) => a.split('/').length - b.split('/').length))
      await runtime.fs.mkdir(`${root}/${directory}`, { recursive: true })
    for (const [path, encoded] of Object.entries(snapshot.files)) {
      const parent = path.split('/').slice(0, -1).join('/')
      if (parent) await runtime.fs.mkdir(`${root}/${parent}`, { recursive: true })
      await runtime.fs.writeFile(`${root}/${path}`, Uint8Array.from(atob(encoded), char => char.charCodeAt(0)))
    }
    status.textContent = `Connected: ${snapshot.root}. Use the original DSH bash tool at this directory. Keep this window open.`
    await connectBrowserRuntime({ bridge: runtime.internal, root, signal: lifetime.signal,
      request, snapshot: () => snapshotRuntimeSource(runtime!.internal, root, snapshot.root),
      status: (_state, message) => { status.textContent = message },
    })
    runtime.teardown()
  })
}
void boot().catch(error => {
  status.textContent = error instanceof Error ? error.message : 'Browser execution failed'
  runtime?.teardown()
  if (launch) void request('cancel').catch(() => undefined)
})
