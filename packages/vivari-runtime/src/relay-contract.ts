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

const DEFAULT_RELAY_JSON_MAX_BYTES = 8 * 1024 * 1024
const MAX_RELAY_JSON_DEPTH = 64
const FORBIDDEN_RELAY_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])

function hasForbiddenRelayKeys(root: unknown): boolean {
  const seen = new Set<object>()
  const stack: Array<{ readonly value: unknown; readonly depth: number }> = [{ value: root, depth: 0 }]
  while (stack.length > 0) {
    const entry = stack.pop()
    if (entry === undefined) continue
    if (entry.depth > MAX_RELAY_JSON_DEPTH) return true
    const { value: current, depth } = entry
    if (typeof current !== 'object' || current === null) continue
    if (seen.has(current)) continue
    seen.add(current)
    if (Array.isArray(current)) {
      for (const item of current) stack.push({ value: item, depth: depth + 1 })
      continue
    }
    for (const key of Object.getOwnPropertyNames(current)) {
      if (FORBIDDEN_RELAY_KEYS.has(key)) return true
      stack.push({ value: Reflect.get(current, key), depth: depth + 1 })
    }
  }
  return false
}

export async function readBoundedRelayJson(
  response: Response,
  maxBytes: number = DEFAULT_RELAY_JSON_MAX_BYTES,
): Promise<unknown> {
  const rawLength = response.headers.get('content-length')
  if (rawLength !== null) {
    const trimmed = rawLength.trim()
    if (!/^[0-9]+$/.test(trimmed)) {
      await response.body?.cancel().catch(() => undefined)
      throw Error('Invalid relay Content-Length header')
    }
    const declared = Number(trimmed)
    if (!Number.isSafeInteger(declared)) {
      await response.body?.cancel().catch(() => undefined)
      throw Error('Invalid relay Content-Length header')
    }
    if (declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined)
      throw Error('Relay response exceeds size limit')
    }
  }
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })
  let text: string
  if (response.body === null) {
    text = await response.text()
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw Error('Relay response exceeds size limit')
    }
  } else {
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value === undefined) continue
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined)
          throw Error('Relay response exceeds size limit')
        }
        chunks.push(value)
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined)
      throw error
    } finally {
      reader.releaseLock()
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    text = decoder.decode(merged)
  }
  const parsed: unknown = JSON.parse(text)
  if (hasForbiddenRelayKeys(parsed)) {
    throw Error('Relay response contains forbidden prototype key')
  }
  return parsed
}
