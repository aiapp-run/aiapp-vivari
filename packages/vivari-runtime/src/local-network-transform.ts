import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'

const FETCHER_ANCHOR = 'async function doFetch(url, init) {'
const PROCESS_ANCHOR = 'self.onmessage = async (event) => {'
const FETCHER_MARKER = '/* domonai-browser-local-fetch-boundary:fetcher */'
const PROCESS_MARKER = '/* domonai-browser-local-fetch-boundary:process */'
/** Rendered-bundle shape proving the boundary install call was injected; artifact output carries no comments. */
export const NETWORK_BOUNDARY_TRANSFORM_SIGNATURES: readonly (string | RegExp)[] = ['self.location.origin,self)']
const EXPECTED_FETCHER_NATIVE_FETCH_CALLS = 4

export interface VivariFetcherNetworkPlugin {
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

/** Transform only the two source modules that can issue guest-controlled fetches. */
export function transformVivariNetworkWorker(
  code: string,
  id: string,
  fetcherWorkerPath: string,
  processWorkerPath: string,
  networkBoundaryPath: string,
): { readonly code: string; readonly map: null } | null {
  const cleanId = withoutQuery(id)
  if (cleanId.startsWith('\0')) return null
  const sourcePath = canonicalPath(cleanId)
  const isFetcher = sourcePath === canonicalPath(fetcherWorkerPath)
  const isProcess = sourcePath === canonicalPath(processWorkerPath)
  if (!isFetcher && !isProcess) return null

  const anchor = isFetcher ? FETCHER_ANCHOR : PROCESS_ANCHOR
  const marker = isFetcher ? FETCHER_MARKER : PROCESS_MARKER
  const structuralMismatch = countOccurrences(code, anchor) !== 1
    || (isFetcher && countOccurrences(code, 'fetch(') !== EXPECTED_FETCHER_NATIVE_FETCH_CALLS)
    || (isProcess && countOccurrences(code, 'bootProcess({') !== 1)

  if (code.includes(FETCHER_MARKER) || code.includes(PROCESS_MARKER) || structuralMismatch) {
    throw new Error(`Pinned Vivari ${isFetcher ? 'Fetcher' : 'process-worker'} source changed; browser-local network policy was not installed.`)
  }

  const importStatement = `import { installBrowserLocalNetworkBoundary as __installBrowserLocalNetworkBoundary } from ${JSON.stringify(resolve(networkBoundaryPath))};\n`
  const installCall = `${marker}\n__installBrowserLocalNetworkBoundary(self.location.origin, self);\n\n`
  const at = code.indexOf(anchor)
  const transformed = `${code.slice(0, at)}${installCall}${code.slice(at)}`
  return { code: `${importStatement}${transformed}`, map: null }
}

/** A fresh Vite worker plugin instance, as required by worker.plugins. */
export function createVivariNetworkBoundaryPlugin(
  fetcherWorkerPath: string,
  processWorkerPath: string,
  networkBoundaryPath: string,
): VivariFetcherNetworkPlugin {
  const expectedFetcherPath = requiredCanonicalPath(fetcherWorkerPath, 'fetcher worker source')
  const expectedProcessPath = requiredCanonicalPath(processWorkerPath, 'process worker source')
  const boundaryPath = requiredCanonicalPath(networkBoundaryPath, 'network boundary source')
  return {
    name: 'domonai-vivari-browser-local-fetch-boundary',
    enforce: 'pre',
    transform(code, id) {
      return transformVivariNetworkWorker(code, id, expectedFetcherPath, expectedProcessPath, boundaryPath)
    },
  }
}
