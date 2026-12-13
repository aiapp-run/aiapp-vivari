export type LocalRuntimeOperation = 'read' | 'poll' | 'output' | 'complete' | 'cancel'
export type LocalRuntimeRequest = (operation: LocalRuntimeOperation, body?: unknown) => Promise<unknown>

const operations = new Set<LocalRuntimeOperation>(['read', 'poll', 'output', 'complete', 'cancel'])
const channelName = (id: string) => {
  if (!/^[a-f0-9]{64}$/.test(id)) throw Error('Invalid local runtime connection')
  return `domonai:local-vivari:${id}`
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'

/** A same-origin connection across COOP browsing-context groups; never an HTTP relay. */
export function serveLocalRuntimeChannel(id: string, request: LocalRuntimeRequest) {
  const channel = new BroadcastChannel(channelName(id))
  let closed = false
  const active = new Set<string>()
  channel.onmessage = event => {
    const frame: unknown = event.data
    if (!record(frame) || frame.kind !== 'request' || typeof frame.id !== 'string'
      || typeof frame.operation !== 'string' || !operations.has(frame.operation as LocalRuntimeOperation)
      || active.has(frame.id) || closed) return
    const requestId = frame.id
    active.add(requestId)
    void Promise.resolve().then(() => request(frame.operation as LocalRuntimeOperation, frame.body)).then(
      result => { if (!closed) channel.postMessage({ kind: 'response', id: requestId, ok: true, result }) },
      () => { if (!closed) channel.postMessage({ kind: 'response', id: requestId, ok: false }) },
    ).finally(() => active.delete(requestId))
  }
  return { close() { closed = true; channel.close() } }
}

export function connectLocalRuntimeChannel(id: string, signal: AbortSignal, timeoutMs = 20_000) {
  signal.throwIfAborted()
  const channel = new BroadcastChannel(channelName(id))
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', close)
    channel.close()
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('Local runtime connection closed'))
    }
    pending.clear()
  }
  signal.addEventListener('abort', close, { once: true })
  channel.onmessage = event => {
    const frame: unknown = event.data
    if (!record(frame) || frame.kind !== 'response' || typeof frame.id !== 'string') return
    const entry = pending.get(frame.id)
    if (!entry) return
    pending.delete(frame.id)
    clearTimeout(entry.timer)
    if (frame.ok === true) entry.resolve(frame.result)
    else entry.reject(new Error('Local runtime request failed'))
  }
  const request: LocalRuntimeRequest = (operation, body) => {
    if (closed) return Promise.reject(new Error('Local runtime connection closed'))
    const requestId = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new Error('Local runtime did not respond'))
      }, timeoutMs)
      pending.set(requestId, { resolve, reject, timer })
      try { channel.postMessage({ kind: 'request', id: requestId, operation, body }) }
      catch {
        clearTimeout(timer); pending.delete(requestId)
        reject(new Error('Local runtime request could not be sent'))
      }
    })
  }
  return { request, close }
}
