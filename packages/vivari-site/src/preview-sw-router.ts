export interface PreviewFrameBinding {
  readonly port: number;
  readonly kernelToken: string;
  readonly updatedAtMs: number;
}

export interface StoredPreviewFrameBinding extends PreviewFrameBinding {
  readonly clientId: string;
}

export interface PreviewFrameBindingStore {
  loadAll(): Promise<readonly unknown[]>;
  saveAll(entries: readonly StoredPreviewFrameBinding[]): Promise<void>;
}

export interface PreviewRouterState {
  readonly servingOrigin: string;
  readonly frameBindings: ReadonlyMap<string, PreviewFrameBinding>;
}

export interface PreviewFetchInput {
  readonly url: string;
  readonly mode: 'navigate' | 'same-origin' | 'no-cors' | 'cors' | 'websocket';
  readonly clientId: string;
  readonly resultingClientId: string;
  readonly destination: string;
}

type UnknownFunction = (...args: never[]) => unknown;

export type PreviewFetchRoute =
  | { readonly kind: 'bypass-to-network' }
  | {
      readonly kind: 'proxy-initial-bootstrap';
      readonly port: number;
      readonly kernelToken: string;
      readonly cleanUrl: string;
      readonly bindClientId: string;
    }
  | {
      readonly kind: 'proxy-frame-request';
      readonly port: number;
      readonly kernelToken: string;
      readonly targetPathAndQuery: string;
      readonly inheritClientId?: string;
    };

/** The bypass decision carries no payload; a factory keeps every module
 * binding a pure function so the browser runtime library can be assembled
 * from function sources verbatim. */
export function bypassToNetwork(): PreviewFetchRoute {
  const route: PreviewFetchRoute = { kind: 'bypass-to-network' };
  return Object.freeze(route);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

export function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  try {
    const ownKeys = Reflect.ownKeys(record);
    return (
      ownKeys.length === keys.length &&
      ownKeys.every((key) => typeof key === 'string' && keys.includes(key)) &&
      keys.every((key) => Object.hasOwn(record, key))
    );
  } catch {
    return false;
  }
}

export function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export function isValidKernelToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

export function buildPreviewBootstrapUrl(
  servingOrigin: string,
  binding: { readonly port: number; readonly kernelToken: string },
): string | null {
  if (!isValidPort(binding.port) || !isValidKernelToken(binding.kernelToken)) return null;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(servingOrigin);
  } catch {
    return null;
  }
  const localHttpOrigin =
    parsedOrigin.protocol === 'http:' &&
    (parsedOrigin.hostname === '127.0.0.1' ||
      parsedOrigin.hostname === 'localhost' ||
      (parsedOrigin.hostname.endsWith('.localhost') &&
        !parsedOrigin.hostname.startsWith('.') &&
        !parsedOrigin.hostname.includes('..')));
  if (
    parsedOrigin.origin !== servingOrigin ||
    parsedOrigin.username !== '' ||
    parsedOrigin.password !== '' ||
    (parsedOrigin.protocol !== 'https:' && !localHttpOrigin)
  ) {
    return null;
  }
  const bootstrap = new URL('/', parsedOrigin);
  bootstrap.searchParams.set('__vv_port', String(binding.port));
  bootstrap.searchParams.set('__vv_kernel', binding.kernelToken);
  return bootstrap.href;
}

export function isValidClientId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    /^[A-Za-z0-9._:-]+$/.test(value) &&
    value !== '__proto__' &&
    value !== 'prototype' &&
    value !== 'constructor'
  );
}

export function isPreviewFrameBinding(value: unknown): value is PreviewFrameBinding {
  if (!isRecord(value) || !hasExactKeys(value, ['port', 'kernelToken', 'updatedAtMs'])) return false;
  return (
    isValidPort(value['port']) &&
    isValidKernelToken(value['kernelToken']) &&
    typeof value['updatedAtMs'] === 'number' &&
    Number.isFinite(value['updatedAtMs'])
  );
}

export function isStoredPreviewFrameBinding(value: unknown): value is StoredPreviewFrameBinding {
  if (!isRecord(value) || !hasExactKeys(value, ['clientId', 'port', 'kernelToken', 'updatedAtMs'])) return false;
  return (
    isValidClientId(value['clientId']) &&
    isValidPort(value['port']) &&
    isValidKernelToken(value['kernelToken']) &&
    typeof value['updatedAtMs'] === 'number' &&
    Number.isFinite(value['updatedAtMs'])
  );
}

export function createPreviewRouterState(servingOrigin: string): PreviewRouterState {
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(servingOrigin);
  } catch {
    throw new Error('The preview router requires an exact HTTP origin.');
  }
  if (
    (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') ||
    parsedOrigin.origin !== servingOrigin ||
    parsedOrigin.pathname !== '/' ||
    parsedOrigin.search !== '' ||
    parsedOrigin.hash !== '' ||
    parsedOrigin.username !== '' ||
    parsedOrigin.password !== ''
  ) {
    throw new Error('The preview router requires an exact HTTP origin.');
  }
  return { servingOrigin: parsedOrigin.origin, frameBindings: new Map() };
}

export function bindPreviewFrame(
  state: PreviewRouterState,
  clientId: string,
  binding: PreviewFrameBinding,
): PreviewRouterState {
  if (!isValidClientId(clientId) || !isPreviewFrameBinding(binding)) return state;
  const frameBindings = new Map(state.frameBindings);
  frameBindings.set(clientId, {
    port: binding.port,
    kernelToken: binding.kernelToken,
    updatedAtMs: binding.updatedAtMs,
  });
  return { servingOrigin: state.servingOrigin, frameBindings };
}

export function pruneDeadBindings(state: PreviewRouterState, liveClientIds: ReadonlySet<string>): PreviewRouterState {
  const frameBindings = new Map<string, PreviewFrameBinding>();
  for (const [clientId, binding] of state.frameBindings) {
    if (liveClientIds.has(clientId) && isValidClientId(clientId) && isPreviewFrameBinding(binding)) {
      frameBindings.set(clientId, binding);
    }
  }
  return { servingOrigin: state.servingOrigin, frameBindings };
}

export async function restorePreviewRouterState(
  store: PreviewFrameBindingStore,
  servingOrigin: string,
): Promise<PreviewRouterState> {
  const state = createPreviewRouterState(servingOrigin);
  const persistedEntries = await store.loadAll();
  const frameBindings = new Map<string, PreviewFrameBinding>();
  const duplicateClientIds = new Set<string>();
  if (!Array.isArray(persistedEntries)) return { servingOrigin: state.servingOrigin, frameBindings };
  for (const entry of persistedEntries) {
    if (!isStoredPreviewFrameBinding(entry)) continue;
    if (frameBindings.has(entry.clientId) || duplicateClientIds.has(entry.clientId)) {
      frameBindings.delete(entry.clientId);
      duplicateClientIds.add(entry.clientId);
      continue;
    }
    frameBindings.set(entry.clientId, {
      port: entry.port,
      kernelToken: entry.kernelToken,
      updatedAtMs: entry.updatedAtMs,
    });
  }
  return { servingOrigin: state.servingOrigin, frameBindings };
}

export async function persistPreviewRouterState(store: PreviewFrameBindingStore, state: PreviewRouterState): Promise<void> {
  const entries: StoredPreviewFrameBinding[] = [];
  for (const [clientId, binding] of state.frameBindings) {
    if (!isValidClientId(clientId) || !isPreviewFrameBinding(binding)) continue;
    entries.push({ clientId, port: binding.port, kernelToken: binding.kernelToken, updatedAtMs: binding.updatedAtMs });
  }
  entries.sort((left, right) => (left.clientId < right.clientId ? -1 : left.clientId > right.clientId ? 1 : 0));
  await store.saveAll(entries);
}

export function isReservedPreviewPath(pathname: string): boolean {
  return (
    pathname === '/studio' ||
    pathname.startsWith('/studio/') ||
    pathname === '/embed' ||
    pathname.startsWith('/embed/') ||
    pathname.startsWith('/__vv-') ||
    pathname === '/sw.js' ||
    pathname === '/health'
  );
}

export function parsePortParameter(value: string): number | null {
  if (!/^[1-9][0-9]{0,4}$/.test(value)) return null;
  const port = Number(value);
  return isValidPort(port) && String(port) === value ? port : null;
}

export function readBootstrapBinding(url: URL): { readonly port: number; readonly kernelToken: string } | null {
  const ports = url.searchParams.getAll('__vv_port');
  const tokens = url.searchParams.getAll('__vv_kernel');
  if (ports.length !== 1 || tokens.length !== 1) return null;
  const port = parsePortParameter(ports[0] ?? '');
  const kernelToken = tokens[0] ?? '';
  if (port === null || !isValidKernelToken(kernelToken)) return null;
  return { port, kernelToken };
}

export function cleanBootstrapUrl(url: URL): string {
  const cleanUrl = new URL(url.href);
  cleanUrl.searchParams.delete('__vv_port');
  cleanUrl.searchParams.delete('__vv_kernel');
  return cleanUrl.href;
}

export function routePreviewFetch(input: PreviewFetchInput, state: PreviewRouterState): PreviewFetchRoute {
  if (input.url.length === 0 || input.url.length > 2048) return bypassToNetwork();
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    return bypassToNetwork();
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== state.servingOrigin) {
    return bypassToNetwork();
  }
  if (isReservedPreviewPath(url.pathname)) return bypassToNetwork();

  if (input.mode === 'navigate') {
    const bootstrap = readBootstrapBinding(url);
    if (bootstrap !== null && isValidClientId(input.resultingClientId)) {
      return {
        kind: 'proxy-initial-bootstrap',
        port: bootstrap.port,
        kernelToken: bootstrap.kernelToken,
        cleanUrl: cleanBootstrapUrl(url),
        bindClientId: input.resultingClientId,
      };
    }
  }

  if (!isValidClientId(input.clientId)) return bypassToNetwork();
  const binding = state.frameBindings.get(input.clientId);
  if (!isPreviewFrameBinding(binding)) return bypassToNetwork();

  const shouldInheritBinding =
    input.mode === 'navigate' || input.destination === 'worker' || input.destination === 'sharedworker';
  const inheritClientId =
    shouldInheritBinding && isValidClientId(input.resultingClientId)
      ? { inheritClientId: input.resultingClientId }
      : {};

  return {
    kind: 'proxy-frame-request',
    port: binding.port,
    kernelToken: binding.kernelToken,
    targetPathAndQuery: `${url.pathname}${url.search}`,
    ...inheritClientId,
  };
}

/** Synchronous inline script that rewrites the address bar before any user
 * framework runs. It removes exactly the two bootstrap query keys via the
 * already-cleaned URL and embeds nothing else from the request. */
export function previewBootstrapStripScript(cleanUrl: string): string {
  let target: URL;
  try {
    target = new URL(cleanUrl);
  } catch {
    return '';
  }
  target.searchParams.delete('__vv_port');
  target.searchParams.delete('__vv_kernel');
  const sameOriginTarget = `${target.pathname}${target.search}${target.hash}`;
  const literal = JSON.stringify(sameOriginTarget).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return `<script>history.replaceState(null,"",${literal});</script>`;
}

export function injectBootstrapStripScript(html: string, stripScript: string): string {
  const headOpen = /<head(\s[^>]*)?>/i.exec(html);
  const headTag = headOpen?.[0];
  if (headOpen !== null && headTag !== undefined) {
    const at = headOpen.index + headTag.length;
    return `${html.slice(0, at)}${stripScript}${html.slice(at)}`;
  }
  const htmlOpen = /<html(\s[^>]*)?>/i.exec(html);
  const htmlTag = htmlOpen?.[0];
  if (htmlOpen !== null && htmlTag !== undefined) {
    const at = htmlOpen.index + htmlTag.length;
    return `${html.slice(0, at)}${stripScript}${html.slice(at)}`;
  }
  return `${stripScript}${html}`;
}

const PREVIEW_SW_LIBRARY_FUNCTIONS: readonly UnknownFunction[] = [
  isRecord,
  hasExactKeys,
  isValidPort,
  isValidKernelToken,
  buildPreviewBootstrapUrl,
  isValidClientId,
  isPreviewFrameBinding,
  isStoredPreviewFrameBinding,
  bypassToNetwork,
  createPreviewRouterState,
  bindPreviewFrame,
  pruneDeadBindings,
  restorePreviewRouterState,
  persistPreviewRouterState,
  isReservedPreviewPath,
  parsePortParameter,
  readBootstrapBinding,
  cleanBootstrapUrl,
  routePreviewFetch,
  previewBootstrapStripScript,
  injectBootstrapStripScript,
];

/** The browser-runnable text of the whole router: type-stripped sources of
 * every runtime function joined as top-level declarations. Every binding the
 * function bodies reference is itself serialized, so the text needs no other
 * module. Async functions (restore/persist) serialize through the same path. */
export function previewSwRouterLibraryScript(): string {
  return PREVIEW_SW_LIBRARY_FUNCTIONS.map((fn) => fn.toString()).join('\n');
}
