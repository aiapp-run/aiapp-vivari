export interface BrowserLocalNetworkGlobals {
  fetch: typeof globalThis.fetch
}

const BLOCKED_MESSAGE = 'Blocked browser-local network request.'

function inputUrl(input: RequestInfo | URL, origin: string): URL {
  if (input instanceof Request) return new URL(input.url)
  return new URL(input instanceof URL ? input.href : input, origin)
}

function atOrBelow(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

function blockedLocalPath(pathname: string): boolean {
  return atOrBelow(pathname, '/api')
    || atOrBelow(pathname, '/agents')
    || atOrBelow(pathname, '/r2')
    || atOrBelow(pathname, '/ws')
}

const MAX_PATH_DECODE_ROUNDS = 4

function decodePathnameIteratively(rawPathname: string): string {
  let current = rawPathname
  for (let round = 0; round < MAX_PATH_DECODE_ROUNDS; round += 1) {
    if (!current.includes('%')) return current
    const next = decodeURIComponent(current)
    if (next === current) return current
    current = next
  }
  if (current.includes('%')) {
    throw new TypeError(BLOCKED_MESSAGE)
  }
  return current
}

function normalizePathname(pathname: string): string {
  const segments: string[] = []
  for (const part of pathname.replaceAll('\\', '/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..') segments.pop()
    else segments.push(part)
  }
  return `/${segments.join('/')}`
}

export interface BrowserLocalNetworkOptions {
  readonly allowOriginPaths?: readonly string[]
}

/**
 * Keep page-local agents from sending browser credentials to platform routes.
 * Install beneath the original Host tunnel wrapper so its `/api/` requests
 * continue to use that private tunnel; direct/native requests are restricted
 * unless explicitly listed in `allowOriginPaths`.
 */
export function installBrowserLocalNetworkBoundary(
  origin: string | URL,
  globals: BrowserLocalNetworkGlobals = globalThis,
  options: BrowserLocalNetworkOptions = {},
): () => void {
  let expectedOrigin: string
  try {
    expectedOrigin = new URL(origin).origin
    if (expectedOrigin === 'null') throw new TypeError()
  } catch {
    throw new TypeError('Invalid browser-local network origin.')
  }

  const allowedOriginPrefixes = (options.allowOriginPaths ?? [])
    .map(p => normalizePathname(p.trim()))
    .filter(p => p.length > 1)

  const originalFetch = globals.fetch
  const installedFetch: typeof globalThis.fetch = (input, init) => {
    let url: URL
    try {
      url = inputUrl(input, expectedOrigin)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return Promise.reject(new TypeError(BLOCKED_MESSAGE))
      }
      // Match single- and multi-encoded route separators, backslashes, and dot-segments as a server may normalize them.
      const normalizedPathname = normalizePathname(decodePathnameIteratively(url.pathname))
      if (
        !url.username &&
        !url.password &&
        url.origin === expectedOrigin &&
        allowedOriginPrefixes.some(prefix => atOrBelow(normalizedPathname, prefix))
      ) {
        return originalFetch.call(globals, input, init)
      }
      if (url.username || url.password
        || (url.origin === expectedOrigin && blockedLocalPath(normalizedPathname))) {
        return Promise.reject(new TypeError(BLOCKED_MESSAGE))
      }
    } catch {
      return Promise.reject(new TypeError(BLOCKED_MESSAGE))
    }

    // Preserve the original Request object/body and all init overrides; only
    // the ambient cookie/HTTP-auth policy is forced to omit.
    return originalFetch.call(globals, input, { ...init, credentials: 'omit' })
  }

  globals.fetch = installedFetch
  return () => {
    if (globals.fetch === installedFetch) globals.fetch = originalFetch
  }
}
