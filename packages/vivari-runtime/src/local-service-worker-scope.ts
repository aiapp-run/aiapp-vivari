import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'

const BRIDGE_WORKER_URL_ANCHOR = 'this.swUrl = url;'
const REGISTRATION_SCOPE_ANCHOR = 'await navigator.serviceWorker.register(url, { scope: "/" });'
const SERVICE_WORKER_SCOPE_MARKER = '/* domonai-browser-local-service-worker-scope */'
/** Minifiers render the replacement literal quoted or as a template literal, hence the quote alternation. */
export const SERVICE_WORKER_SCOPE_TRANSFORM_SIGNATURES: readonly (string | RegExp)[] = [/this\.swUrl=["'`]\/sw\.js["'`]/]

export interface LocalServiceWorkerScopePlugin {
  readonly name: string
  readonly enforce: 'pre'
  transform(code: string, id: string): { readonly code: string; readonly map: null } | null
}

function withoutQuery(id: string): string {
  const query = id.indexOf('?')
  return query < 0 ? id : id.slice(0, query)
}

function canonicalPath(id: string): string {
  const path = resolve(withoutQuery(id))
  try { return realpathSync(path) } catch { return path }
}

function requiredCanonicalPath(path: string, role: string): string {
  try { return realpathSync(path) }
  catch { throw new Error(`The pinned Vivari ${role} is unavailable at ${path}; refusing to install the browser-local transform.`) }
}

function countOccurrences(source: string, value: string): number {
  let count = 0
  let offset = 0
  while ((offset = source.indexOf(value, offset)) >= 0) {
    count += 1
    offset += value.length
  }
  return count
}

/** Keep the editor SW inside the local artifact, while Mode B's other origin keeps its own root SW. */
export function transformLocalServiceWorkerScope(
  code: string,
  id: string,
  bridgeSourcePath: string,
): { readonly code: string; readonly map: null } | null {
  const cleanId = withoutQuery(id)
  if (cleanId.startsWith('\0') || canonicalPath(cleanId) !== canonicalPath(bridgeSourcePath)) return null

  if (code.includes(SERVICE_WORKER_SCOPE_MARKER) || countOccurrences(code, BRIDGE_WORKER_URL_ANCHOR) !== 1
    || countOccurrences(code, REGISTRATION_SCOPE_ANCHOR) !== 1) {
    throw new Error('Pinned Vivari bridge source changed; browser-local Service Worker scope was not installed.')
  }

  const previewWorkerUrl = 'this.swUrl = "/sw.js";'
  const directoryScopedRegistration = 'await navigator.serviceWorker.register(url);'
  const transformed = code
    .replace(BRIDGE_WORKER_URL_ANCHOR, previewWorkerUrl)
    .replace(REGISTRATION_SCOPE_ANCHOR, directoryScopedRegistration)
  return { code: `${SERVICE_WORKER_SCOPE_MARKER}\n${transformed}`, map: null }
}

export function createLocalServiceWorkerScopePlugin(bridgeSourcePath: string): LocalServiceWorkerScopePlugin {
  const expectedBridgePath = requiredCanonicalPath(bridgeSourcePath, 'bridge source')
  return {
    name: 'domonai-vivari-browser-local-service-worker-scope',
    enforce: 'pre',
    transform(code, id) {
      return transformLocalServiceWorkerScope(code, id, expectedBridgePath)
    },
  }
}
