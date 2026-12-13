export interface PreviewFrameBinding {
  readonly port: number
  readonly kernelToken: string
  readonly updatedAtMs: number
}

export interface StoredPreviewFrameBinding extends PreviewFrameBinding {
  readonly clientId: string
}

export interface PreviewFrameBindingStore {
  loadAll(): Promise<readonly unknown[]>
  saveAll(entries: readonly StoredPreviewFrameBinding[]): Promise<void>
}

export interface PreviewRouterState {
  readonly servingOrigin: string
  readonly frameBindings: ReadonlyMap<string, PreviewFrameBinding>
}

export interface PreviewFetchInput {
  readonly url: string
  readonly mode: 'navigate' | 'same-origin' | 'no-cors' | 'cors' | 'websocket'
  readonly clientId: string
  readonly resultingClientId: string
  readonly destination: string
}

export type PreviewFetchRoute =
  | { readonly kind: 'bypass-to-network' }
  | {
      readonly kind: 'proxy-initial-bootstrap'
      readonly port: number
      readonly kernelToken: string
      readonly cleanUrl: string
      readonly bindClientId: string
    }
  | {
      readonly kind: 'proxy-frame-request'
      readonly port: number
      readonly kernelToken: string
      readonly targetPathAndQuery: string
      readonly inheritClientId?: string
    }

const MAX_CLIENT_ID_LENGTH = 512
const MAX_KERNEL_TOKEN_LENGTH = 512
const RESERVED_PATH_PREFIX = '/__vv-'
const bootstrapQueryKeys = ['__vv_port', '__vv_kernel'] as const
const bypassRoute: PreviewFetchRoute = Object.freeze({ kind: 'bypass-to-network' })

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
  } catch {
    return false
  }
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  try {
    const ownKeys = Reflect.ownKeys(record)
    return ownKeys.length === keys.length
      && ownKeys.every(key => typeof key === 'string' && keys.includes(key))
      && keys.every(key => Object.hasOwn(record, key))
      && keys.every(key => {
        const descriptor = Object.getOwnPropertyDescriptor(record, key)
        return descriptor !== undefined && Object.hasOwn(descriptor, 'value')
      })
  } catch {
    return false
  }
}

function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 65535
}

function isValidKernelToken(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_KERNEL_TOKEN_LENGTH
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function isValidClientId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_CLIENT_ID_LENGTH
    && /^[A-Za-z0-9._:-]+$/.test(value)
    && value !== '__proto__'
    && value !== 'prototype'
    && value !== 'constructor'
}

export function isPreviewFrameBinding(value: unknown): value is PreviewFrameBinding {
  if (!isRecord(value) || !hasExactKeys(value, ['port', 'kernelToken', 'updatedAtMs'])) return false
  return isValidPort(value.port)
    && isValidKernelToken(value.kernelToken)
    && typeof value.updatedAtMs === 'number'
    && Number.isFinite(value.updatedAtMs)
}

function isStoredPreviewFrameBinding(value: unknown): value is StoredPreviewFrameBinding {
  if (!isRecord(value) || !hasExactKeys(value, ['clientId', 'port', 'kernelToken', 'updatedAtMs'])) return false
  return isValidClientId(value.clientId)
    && isValidPort(value.port)
    && isValidKernelToken(value.kernelToken)
    && typeof value.updatedAtMs === 'number'
    && Number.isFinite(value.updatedAtMs)
}

export function createPreviewRouterState(servingOrigin: string): PreviewRouterState {
  let parsedOrigin: URL
  try {
    parsedOrigin = new URL(servingOrigin)
  } catch {
    throw new Error('The preview router requires an exact HTTP origin.')
  }
  if ((parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:')
    || parsedOrigin.origin !== servingOrigin || parsedOrigin.pathname !== '/' || parsedOrigin.search
    || parsedOrigin.hash || parsedOrigin.username || parsedOrigin.password) {
    throw new Error('The preview router requires an exact HTTP origin.')
  }
  return { servingOrigin: parsedOrigin.origin, frameBindings: new Map() }
}

export function bindPreviewFrame(
  state: PreviewRouterState,
  clientId: string,
  binding: PreviewFrameBinding,
): PreviewRouterState {
  if (!isValidClientId(clientId) || !isPreviewFrameBinding(binding)) return state
  const frameBindings = new Map(state.frameBindings)
  frameBindings.set(clientId, {
    port: binding.port,
    kernelToken: binding.kernelToken,
    updatedAtMs: binding.updatedAtMs,
  })
  return { servingOrigin: state.servingOrigin, frameBindings }
}

export function pruneDeadBindings(
  state: PreviewRouterState,
  liveClientIds: ReadonlySet<string>,
): PreviewRouterState {
  const frameBindings = new Map<string, PreviewFrameBinding>()
  for (const [clientId, binding] of state.frameBindings) {
    if (liveClientIds.has(clientId) && isValidClientId(clientId) && isPreviewFrameBinding(binding)) {
      frameBindings.set(clientId, binding)
    }
  }
  return { servingOrigin: state.servingOrigin, frameBindings }
}

export async function restorePreviewRouterState(
  store: PreviewFrameBindingStore,
  servingOrigin: string,
): Promise<PreviewRouterState> {
  const emptyState = createPreviewRouterState(servingOrigin)
  const persistedEntries = await store.loadAll()
  const frameBindings = new Map<string, PreviewFrameBinding>()
  const duplicateClientIds = new Set<string>()

  if (!Array.isArray(persistedEntries)) return { ...emptyState, frameBindings }

  for (const entry of persistedEntries) {
    if (!isStoredPreviewFrameBinding(entry)) continue
    if (frameBindings.has(entry.clientId)) {
      frameBindings.delete(entry.clientId)
      duplicateClientIds.add(entry.clientId)
      continue
    }
    if (duplicateClientIds.has(entry.clientId)) continue
    frameBindings.set(entry.clientId, {
      port: entry.port,
      kernelToken: entry.kernelToken,
      updatedAtMs: entry.updatedAtMs,
    })
  }

  return { ...emptyState, frameBindings }
}

export async function persistPreviewRouterState(
  store: PreviewFrameBindingStore,
  state: PreviewRouterState,
): Promise<void> {
  const entries: StoredPreviewFrameBinding[] = []
  for (const [clientId, binding] of state.frameBindings) {
    if (!isValidClientId(clientId) || !isPreviewFrameBinding(binding)) continue
    entries.push({
      clientId,
      port: binding.port,
      kernelToken: binding.kernelToken,
      updatedAtMs: binding.updatedAtMs,
    })
  }
  entries.sort((left, right) => left.clientId.localeCompare(right.clientId))
  await store.saveAll(entries)
}

function isReservedPath(pathname: string): boolean {
  return pathname === '/studio'
    || pathname.startsWith('/studio/')
    || pathname === '/embed'
    || pathname.startsWith('/embed/')
    || pathname.startsWith(RESERVED_PATH_PREFIX)
}

function parsePortParameter(value: string): number | null {
  if (!/^[1-9]\d{0,4}$/.test(value)) return null
  const port = Number(value)
  return isValidPort(port) && String(port) === value ? port : null
}

function readBootstrapBinding(url: URL): { readonly port: number; readonly kernelToken: string } | null {
  const ports = url.searchParams.getAll(bootstrapQueryKeys[0])
  const tokens = url.searchParams.getAll(bootstrapQueryKeys[1])
  if (ports.length !== 1 || tokens.length !== 1) return null
  const port = parsePortParameter(ports[0] ?? '')
  const kernelToken = tokens[0]
  if (port === null || !isValidKernelToken(kernelToken)) return null
  return { port, kernelToken }
}

function cleanBootstrapUrl(url: URL): string {
  const cleanUrl = new URL(url.href)
  for (const key of bootstrapQueryKeys) cleanUrl.searchParams.delete(key)
  return cleanUrl.href
}

export function routePreviewFetch(input: PreviewFetchInput, state: PreviewRouterState): PreviewFetchRoute {
  let url: URL
  try {
    url = new URL(input.url)
  } catch {
    return bypassRoute
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== state.servingOrigin) return bypassRoute
  if (isReservedPath(url.pathname)) return bypassRoute

  if (input.mode === 'navigate') {
    const bootstrap = readBootstrapBinding(url)
    if (bootstrap !== null && isValidClientId(input.resultingClientId)) {
      return {
        kind: 'proxy-initial-bootstrap',
        port: bootstrap.port,
        kernelToken: bootstrap.kernelToken,
        cleanUrl: cleanBootstrapUrl(url),
        bindClientId: input.resultingClientId,
      }
    }
  }

  if (!isValidClientId(input.clientId)) return bypassRoute
  const binding = state.frameBindings.get(input.clientId)
  if (!isPreviewFrameBinding(binding)) return bypassRoute

  const shouldInheritBinding = input.mode === 'navigate'
    || input.destination === 'worker'
    || input.destination === 'sharedworker'
  const inheritClientId = shouldInheritBinding && isValidClientId(input.resultingClientId)
    ? { inheritClientId: input.resultingClientId }
    : {}

  return {
    kind: 'proxy-frame-request',
    port: binding.port,
    kernelToken: binding.kernelToken,
    targetPathAndQuery: `${url.pathname}${url.search}`,
    ...inheritClientId,
  }
}
