export const CONNECTION_HANDOFF_REQUEST_TYPE = 'dsh-vivari/connection-key-request'
export const CONNECTION_HANDOFF_RESPONSE_TYPE = 'dsh-vivari/connection-key-response'

export interface VivariConnectionHandoffRequest {
  readonly type: typeof CONNECTION_HANDOFF_REQUEST_TYPE
}

export interface VivariConnectionHandoffResponse {
  readonly type: typeof CONNECTION_HANDOFF_RESPONSE_TYPE
  readonly connection: string
}

const CONNECTION_KEY = /^[a-f0-9]{64}$/
const FAIL_CLOSED = 'Reconnect this runtime from the local chat workspace'
export const CONNECTION_HANDOFF_TIMEOUT_MS = 10_000

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'

export function isConnectionHandoffRequest(value: unknown): value is VivariConnectionHandoffRequest {
  return record(value) && value.type === CONNECTION_HANDOFF_REQUEST_TYPE
}

export function parseConnectionHandoffResponse(value: unknown): VivariConnectionHandoffResponse | null {
  if (!record(value) || value.type !== CONNECTION_HANDOFF_RESPONSE_TYPE) return null
  const connection = value.connection
  return typeof connection === 'string' && CONNECTION_KEY.test(connection)
    ? { type: CONNECTION_HANDOFF_RESPONSE_TYPE, connection }
    : null
}

export interface ConnectionHandoffWindowFace {
  readonly parent: unknown
  readonly origin: string
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void
}

function postMessageFace(target: unknown): ((message: unknown, targetOrigin: string) => void) | null {
  if (typeof target !== 'object' || target === null) return null
  const post = Reflect.get(target, 'postMessage')
  return typeof post === 'function' ? post : null
}

/** The embedded receiver asks its parent once for the connection key; the
 * only accepted answer carries a 64-lowercase-hex key, matches our origin,
 * and comes from the parent window itself. Anything else is ignored, and a
 * bounded wait fails closed so the receiver never boots without a key. */
export function receiveEmbeddedConnectionKey(
  win: ConnectionHandoffWindowFace,
  timeoutMs: number = CONNECTION_HANDOFF_TIMEOUT_MS,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (win.parent === win) {
      reject(Error(FAIL_CLOSED))
      return
    }
    const post = postMessageFace(win.parent)
    if (post === null) {
      reject(Error(FAIL_CLOSED))
      return
    }
    let onMessage: ((event: MessageEvent) => void) | null = null
    const detach = (): void => {
      if (onMessage !== null) win.removeEventListener('message', onMessage)
      clearTimeout(timer)
    }
    const timer = setTimeout(() => {
      detach()
      reject(Error(FAIL_CLOSED))
    }, timeoutMs)
    onMessage = (event: MessageEvent): void => {
      const response = parseConnectionHandoffResponse(event.data)
      if (response === null || event.origin !== win.origin || event.source !== win.parent) return
      detach()
      resolve(response.connection)
    }
    win.addEventListener('message', onMessage)
    Reflect.apply(post, win.parent, [{ type: CONNECTION_HANDOFF_REQUEST_TYPE }, win.origin])
  })
}
