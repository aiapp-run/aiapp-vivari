export const browserDevelopmentApiPrefix = '/api/dsh-browser-development'
export const browserDevelopmentInternalPrefix = '/internal/browser-development'
export type BrowserDevelopmentOperation = 'read' | 'apply' | 'cancel' | 'poll' | 'output' | 'complete'

export function browserDevelopmentOrigin(value: string | undefined, parentOrigin?: string): string | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)
      && url.port !== '' && url.origin === value
      && (parentOrigin === undefined || new URL(parentOrigin).hostname !== url.hostname) ? value : undefined
  } catch { return undefined }
}

export function browserDevelopmentRoute(path: string, prefix = browserDevelopmentApiPrefix): {
  owner: string
  operation: BrowserDevelopmentOperation
} | undefined {
  if (!path.startsWith(prefix + '/')) return undefined
  const match = /^([A-Za-z0-9_-]{1,128})\/(read|apply|cancel|poll|output|complete)$/.exec(path.slice(prefix.length + 1))
  if (!match) return undefined
  const operation = match[2]
  if (operation !== 'read' && operation !== 'apply' && operation !== 'cancel'
    && operation !== 'poll' && operation !== 'output' && operation !== 'complete') return undefined
  return { owner: match[1]!, operation }
}
