import {
  parseConsoleEntries,
  parsePreviewStatus,
  parseRunCommandResult,
  parseVivariOrigin,
} from './boundary.ts';
import {
  DEFAULT_CONSOLE_LIMIT,
  hasForbiddenOwnKeys,
  isPlainRecord,
  type VivariConsoleEntry,
  type VivariMessagePortLike,
  type VivariPreviewStatus,
  type VivariRunCommandResult,
  type VivariSyncFileEntry,
} from './protocol.ts';
import { registerVivariTools, type VivariDshToolRegistry, type VivariRuntimeBridge } from './tools.ts';

import {
  createVivariIframeConnection,
  type VivariIframeConnection,
  type VivariIframeLike,
} from './connector.ts';
export { createVivariIframeConnection };
export { VivariEmbedConnectionError } from './embed-bridge.ts';
export type { VivariEmbedConnectionErrorCode } from './embed-bridge.ts';
export type {
  CreateVivariIframeConnectionOptions,
  VivariIframeConnection,
  VivariIframeConnectionFailure,
  VivariIframeConnectionResult,
  VivariIframeContainerLike,
  VivariIframeLike,
  VivariIframeTarget,
  VivariIframeWindowLike,
  VivariParentWindowLike,
} from './connector.ts';

export const inject = ['tools'] as const;

const volatileStringSchema = {
  type: 'string',
  meta: { volatile: true },
  toJSON() {
    return { type: 'string', meta: { volatile: true } };
  },
};
const volatileBooleanSchema = {
  type: 'boolean',
  meta: { volatile: true },
  toJSON() {
    return { type: 'boolean', meta: { volatile: true } };
  },
};
export const Config = Object.assign(
  (input: unknown): Record<string, unknown> =>
    input !== null && typeof input === 'object' && !Array.isArray(input)
      ? { ...input }
      : {},
  {
    type: 'object',
    meta: {},
    dict: {
      vivariOrigin: volatileStringSchema,
      bridgeInstanceId: volatileStringSchema,
      showInSidebar: volatileBooleanSchema,
    },
    '~standard': {
      version: 1,
      vendor: 'aiapp',
      validate(value: unknown) {
        return {
          value:
            value !== null && typeof value === 'object' && !Array.isArray(value)
              ? { ...value }
              : {},
        };
      },
    },
    toJSON() {
      return {
        type: 'object',
        meta: {},
        dict: {
          vivariOrigin: volatileStringSchema,
          bridgeInstanceId: volatileStringSchema,
          showInSidebar: volatileBooleanSchema,
        },
      };
    },
  },
);

export interface VivariDshHostContext {
  readonly tools: VivariDshToolRegistry;
  readonly get?: (service: string) => unknown;
}

export interface VivariAiappAuthServiceLike {
  getServiceAuth(request: {
    readonly serviceAlias: string;
    readonly scopes: readonly string[];
  }): Promise<{ readonly mode: 'sso' } | { readonly mode: 'bearer'; readonly token: string }>;
}

export interface VivariDshBundleConfig {
  readonly vivariOrigin?: unknown;
  readonly serviceOrigin?: unknown;
  readonly serviceAlias?: unknown;
  readonly bearerToken?: unknown;
  readonly bridge?: VivariRuntimeBridge;
  readonly bridgeInstanceId?: unknown;
  readonly bridgePort?: unknown;
  readonly supportsRunCommand?: unknown;
  readonly showInSidebar?: unknown;
}

export type VivariOriginResolution =
  | { readonly configured: true; readonly origin: string }
  | { readonly configured: false; readonly reason: 'missing' | 'invalid' };

const SAFE_SERVICE_ALIAS_RE = /^[A-Za-z0-9._-]{1,64}$/;

// Fail-closed: an empty/invalid origin or a missing bridge registers nothing,
// so no capability exists against a runtime the bundle cannot talk to.
export function resolveVivariOrigin(config: VivariDshBundleConfig = {}): VivariOriginResolution {
  if (config === null || typeof config !== 'object') return { configured: false, reason: 'missing' };
  const raw = config.vivariOrigin;
  if (raw === undefined || raw === null || raw === '') return { configured: false, reason: 'missing' };
  const parsed = parseVivariOrigin(raw);
  if (!parsed.ok) return { configured: false, reason: 'invalid' };
  return { configured: true, origin: parsed.value };
}

export interface RemoteVivariBridgeOptions {
  readonly serviceOrigin: string;
  readonly serviceAlias?: string;
  readonly bearerToken?: string;
  readonly resolveAiappAuth?: () => VivariAiappAuthServiceLike | undefined;
  readonly fetchImpl?: typeof fetch;
}

function normalizeServiceAlias(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return 'vivari';
  if (typeof raw !== 'string' || !SAFE_SERVICE_ALIAS_RE.test(raw)) return null;
  return raw;
}

const REMOTE_SERVICE_TIMEOUT_MS = 15_000;
const REMOTE_SERVICE_MAX_RESPONSE_BYTES = 1024 * 1024;

const FORBIDDEN_JSON_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function hasUnsafeJsonTree(value: unknown, maxDepth = 32): boolean {
  const seen = new Set<object>();
  const stack: { readonly node: unknown; readonly depth: number }[] = [{ node: value, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    const { node, depth } = current;
    if (node === null || typeof node !== 'object') continue;
    if (depth > maxDepth) return true;
    if (seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      if (node.length > 0 && depth + 1 > maxDepth) return true;
      for (let i = node.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node[i], depth: depth + 1 });
      }
      continue;
    }
    const keys = Object.getOwnPropertyNames(node);
    if (keys.length > 0 && depth + 1 > maxDepth) return true;
    for (const key of keys) {
      if (FORBIDDEN_JSON_KEYS.has(key)) return true;
      stack.push({ node: Reflect.get(node, key), depth: depth + 1 });
    }
  }
  return false;
}

function cancelResponseBody(res: Response): void {
  void res.body?.cancel().catch(() => {});
}

async function readBoundedRemoteJson(res: Response, maxBytes: number): Promise<unknown> {
  const rawLength = res.headers.get('content-length');
  if (rawLength !== null) {
    const trimmed = rawLength.trim();
    if (!/^[0-9]+$/.test(trimmed)) {
      cancelResponseBody(res);
      return null;
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      cancelResponseBody(res);
      return null;
    }
  }
  let text: string;
  if (res.body !== null) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const chunks: string[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
      chunks.push(decoder.decode());
      text = chunks.join('');
    } catch {
      await reader.cancel().catch(() => {});
      return null;
    } finally {
      reader.releaseLock();
    }
  } else {
    text = await res.text().catch(() => '');
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      return null;
    }
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return hasUnsafeJsonTree(parsed) ? null : parsed;
  } catch {
    return null;
  }
}

export function createRemoteVivariBridge(options: RemoteVivariBridgeOptions): VivariRuntimeBridge {
  const originParsed = parseVivariOrigin(options.serviceOrigin);
  if (!originParsed.ok) {
    throw new Error('vivari-dsh-bundle: invalid serviceOrigin');
  }
  const alias = normalizeServiceAlias(options.serviceAlias);
  if (alias === null) {
    throw new Error('vivari-dsh-bundle: invalid serviceAlias');
  }
  const serviceOrigin = originParsed.value;
  const bearerToken =
    typeof options.bearerToken === 'string' && options.bearerToken.length > 0
      ? options.bearerToken
      : undefined;
  const resolveAiappAuth = options.resolveAiappAuth;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const endpoint = `${serviceOrigin}/service/${encodeURIComponent(alias)}`;

  const callService = async (
    operation: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> => {
    let resolvedBearer = bearerToken;
    if (resolvedBearer === undefined) {
      const aiappAuth = resolveAiappAuth?.();
      if (aiappAuth !== undefined) {
        const auth = await aiappAuth.getServiceAuth({
          serviceAlias: alias,
          scopes: ['service:vivari:run'],
        });
        if (auth.mode === 'bearer') {
          resolvedBearer = auth.token;
        }
      }
    }
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': 'application/json',
      ...(resolvedBearer !== undefined ? { authorization: `Bearer ${resolvedBearer}` } : {}),
    };
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(REMOTE_SERVICE_TIMEOUT_MS)
        : undefined;
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      ...(resolvedBearer !== undefined ? {} : { credentials: 'same-origin' }),
      redirect: 'manual',
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify({ operation, payload }),
    });
    if (String(res.type) === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      cancelResponseBody(res);
      throw new Error(`vivari-dsh-bundle: remote service redirect blocked (${String(res.status)})`);
    }
    if (!res.ok) {
      cancelResponseBody(res);
      throw new Error(`vivari-dsh-bundle: remote service failed (${String(res.status)})`);
    }
    const parsed: unknown = await readBoundedRemoteJson(res, REMOTE_SERVICE_MAX_RESPONSE_BYTES);
    if (!isPlainRecord(parsed) || hasForbiddenOwnKeys(parsed) || parsed['ok'] === false) {
      throw new Error(`vivari-dsh-bundle: remote service failed (${String(res.status)})`);
    }
    return parsed;
  };

  return {
    async syncFiles(
      files: readonly VivariSyncFileEntry[],
      deletePaths: readonly string[],
    ): Promise<readonly string[]> {
      const data = await callService('vivariSyncFiles', { files, deletePaths });
      const rawPaths = data['appliedPaths'];
      if (!Array.isArray(rawPaths) || !rawPaths.every((item): item is string => typeof item === 'string')) {
        throw new Error('vivari-dsh-bundle: invalid syncFiles response');
      }
      return rawPaths;
    },
    async runCommand(
      command: string,
      args: readonly string[],
      timeoutMs: number,
    ): Promise<VivariRunCommandResult> {
      const data = await callService('vivariRunCommand', { command, args, timeoutMs });
      const parsed = parseRunCommandResult(data['result'] ?? data);
      if (!parsed.ok) {
        throw new Error(`vivari-dsh-bundle: ${parsed.reason}`);
      }
      return parsed.value;
    },
    async previewStatus(): Promise<VivariPreviewStatus> {
      const data = await callService('vivariPreviewStatus', {});
      const parsed = parsePreviewStatus(data['preview'] ?? data);
      if (!parsed.ok) {
        throw new Error(`vivari-dsh-bundle: ${parsed.reason}`);
      }
      return parsed.value;
    },
    async readConsole(limit?: number): Promise<readonly VivariConsoleEntry[]> {
      const data = await callService('vivariReadConsole', limit === undefined ? {} : { limit });
      const parsed = parseConsoleEntries(data['entries'], limit ?? DEFAULT_CONSOLE_LIMIT);
      if (!parsed.ok) {
        throw new Error(`vivari-dsh-bundle: ${parsed.reason}`);
      }
      return parsed.value;
    },
  };
}

export function createHandshakeNonce(): string {
  const cryptoRef = globalThis.crypto;
  if (typeof cryptoRef?.getRandomValues !== 'function') {
    throw new Error('vivari-dsh-bundle: web crypto unavailable for handshake nonce');
  }
  const bytes = new Uint8Array(16);
  cryptoRef.getRandomValues(bytes);
  let nonce = '';
  for (const byte of bytes) {
    nonce += byte.toString(16).padStart(2, '0');
  }
  return nonce;
}

const noopDisposer = (): void => {};

const isVivariAiappAuthService = (value: unknown): value is VivariAiappAuthServiceLike =>
  typeof value === 'object' && value !== null && 'getServiceAuth' in value && typeof value.getServiceAuth === 'function';

const resolveVivariAiappAuth = (ctx: VivariDshHostContext): VivariAiappAuthServiceLike | undefined => {
  const service: unknown = ctx.get?.('aiappAuth');
  return isVivariAiappAuthService(service) ? service : undefined;
};

const isVivariRuntimeBridge = (value: unknown): value is VivariRuntimeBridge =>
  typeof value === 'object' &&
  value !== null &&
  'syncFiles' in value &&
  typeof value.syncFiles === 'function' &&
  'runCommand' in value &&
  typeof value.runCommand === 'function' &&
  'previewStatus' in value &&
  typeof value.previewStatus === 'function' &&
  'readConsole' in value &&
  typeof value.readConsole === 'function';

const resolveHostVivariBridge = (ctx: VivariDshHostContext): VivariRuntimeBridge | undefined => {
  const service: unknown = ctx.get?.('vivariBridge');
  return isVivariRuntimeBridge(service) ? service : undefined;
};

interface BrowserIframeElement {
  src: string;
  hidden?: boolean;
  style?: Record<string, string>;
  readonly contentWindow: { postMessage(message: unknown, targetOrigin: string, transfer: MessagePort[]): void } | null;
  addEventListener(type: 'load', listener: () => void): void;
  removeEventListener(type: 'load', listener: () => void): void;
}

interface BrowserDocumentLike {
  readonly body?: {
    appendChild?(node: unknown): void;
    removeChild?(node: unknown): void;
  } | null;
  createElement(tag: string): BrowserIframeElement;
}

function isBrowserDocumentLike(value: unknown): value is BrowserDocumentLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    'createElement' in value &&
    typeof value.createElement === 'function'
  );
}

function readBrowserParentOrigin(): string | null {
  const win: unknown = Reflect.get(globalThis, 'window');
  if (typeof win !== 'object' || win === null) return null;
  const loc: unknown = Reflect.get(win, 'location');
  if (typeof loc !== 'object' || loc === null) return null;
  const origin: unknown = Reflect.get(loc, 'origin');
  return typeof origin === 'string' && origin.length > 0 ? origin : null;
}

function createBrowserIframeVivariBridge(vivariOrigin: string): {
  readonly bridge: VivariRuntimeBridge;
  readonly dispose: () => void;
} | null {
  const rawDoc: unknown = Reflect.get(globalThis, 'document');
  const parentOrigin = readBrowserParentOrigin();
  const messageChannelCtor: unknown = Reflect.get(globalThis, 'MessageChannel');
  if (!isBrowserDocumentLike(rawDoc) || parentOrigin === null || typeof messageChannelCtor !== 'function') {
    return null;
  }
  const doc = rawDoc;

  let activeConnection: VivariIframeConnection | null = null;
  let pendingConnection: Promise<VivariIframeConnection> | null = null;
  let disposed = false;

  const ensureConnected = async (): Promise<VivariIframeConnection> => {
    if (disposed) {
      throw new Error('vivari-dsh-bundle: iframe bridge disposed');
    }
    if (activeConnection !== null) {
      await activeConnection.ready;
      return activeConnection;
    }
    if (pendingConnection !== null) {
      return pendingConnection;
    }
    pendingConnection = (async () => {
      const container = {
        createIframe() {
          const el = doc.createElement('iframe');
          el.hidden = true;
          if (el.style !== undefined) {
            el.style.display = 'none';
            el.style.width = '0px';
            el.style.height = '0px';
            el.style.border = '0';
          }
          return el;
        },
        appendIframe(el: unknown) {
          doc.body?.appendChild?.(el);
        },
        removeIframe(el: VivariIframeLike) {
          const removable = Reflect.get(el, 'remove');
          if (typeof removable === 'function') {
            Reflect.apply(removable, el, []);
          } else {
            doc.body?.removeChild?.(el);
          }
        },
      };
      const result = createVivariIframeConnection({
        vivariOrigin,
        allowedParentOrigin: parentOrigin,
        parentWindow: { location: { origin: parentOrigin } },
        target: { kind: 'container', container },
      });
      if (!result.ok) {
        throw new Error(`vivari-dsh-bundle: iframe connection failed (${result.reason})`);
      }
      activeConnection = result.connection;
      await result.connection.ready;
      return result.connection;
    })();
    try {
      return await pendingConnection;
    } finally {
      pendingConnection = null;
    }
  };

  return {
    bridge: {
      async syncFiles(files, deletePaths) {
        const conn = await ensureConnected();
        return conn.bridge.syncFiles(files, deletePaths);
      },
      async runCommand(command, args, timeoutMs) {
        const conn = await ensureConnected();
        return conn.bridge.runCommand(command, args, timeoutMs);
      },
      async previewStatus() {
        const conn = await ensureConnected();
        return conn.bridge.previewStatus();
      },
      async readConsole(limit) {
        const conn = await ensureConnected();
        return conn.bridge.readConsole(limit);
      },
    },
    dispose() {
      disposed = true;
      activeConnection?.dispose();
      activeConnection = null;
    },
  };
}

const VIVARI_BROADCAST_CHANNEL_PREFIX = 'aiapp-vivari-bridge-v1:';
const VIVARI_BRIDGE_INSTANCE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const VIVARI_BROADCAST_TIMEOUT_MS = 15_000;

function normalizeBridgeInstanceId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return VIVARI_BRIDGE_INSTANCE_RE.test(trimmed) ? trimmed : null;
}

function isMessagePortLike(value: unknown): value is VivariMessagePortLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'postMessage') === 'function' &&
    typeof Reflect.get(value, 'addEventListener') === 'function' &&
    typeof Reflect.get(value, 'removeEventListener') === 'function'
  );
}

interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  onmessage: ((event: unknown) => void) | null;
}

function openVivariBroadcastChannel(name: string): BroadcastChannelLike | null {
  const ctor: unknown = Reflect.get(globalThis, 'BroadcastChannel');
  if (typeof ctor !== 'function') return null;
  try {
    const channel: unknown = Reflect.construct(ctor, [name]);
    if (
      typeof channel === 'object' &&
      channel !== null &&
      typeof Reflect.get(channel, 'postMessage') === 'function' &&
      typeof Reflect.get(channel, 'close') === 'function'
    ) {
      const unref: unknown = Reflect.get(channel, 'unref');
      if (typeof unref === 'function') {
        Reflect.apply(unref, channel, []);
      }
      return channel as BroadcastChannelLike;
    }
    return null;
  } catch {
    return null;
  }
}

function createRpcBridgeOverEndpoint(
  vivariOrigin: string,
  instanceId: string,
  endpoint: {
    postMessage(message: unknown): void;
    close(): void;
    onMessage(listener: (event: unknown) => void): () => void;
  },
): {
  readonly bridge: VivariRuntimeBridge;
  readonly dispose: () => void;
} {
  let disposed = false;
  let seq = 0;
  const pending = new Map<
    string,
    {
      readonly resolve: (value: unknown) => void;
      readonly reject: (reason: Error) => void;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  >();

  const detach = endpoint.onMessage((event: unknown) => {
    const data: unknown = typeof event === 'object' && event !== null ? Reflect.get(event, 'data') : undefined;
    if (!isPlainRecord(data)) return;
    if (Reflect.get(data, 'kind') !== 'vivari-rpc-res') return;
    if (Reflect.get(data, 'instanceId') !== instanceId) return;
    const id: unknown = Reflect.get(data, 'id');
    if (typeof id !== 'string') return;
    const entry = pending.get(id);
    if (entry === undefined) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    if (Reflect.get(data, 'ok') === true) {
      entry.resolve(Reflect.get(data, 'result'));
    } else {
      const errMsg: unknown = Reflect.get(data, 'error');
      entry.reject(new Error(typeof errMsg === 'string' && errMsg.length > 0 ? errMsg : 'vivari_bridge_error'));
    }
  });

  const callOp = (
    op: 'syncFiles' | 'runCommand' | 'previewStatus' | 'readConsole',
    payload: Record<string, unknown>,
  ): Promise<unknown> => {
    if (disposed) {
      return Promise.reject(new Error('vivari-dsh-bundle: rpc bridge disposed'));
    }
    seq += 1;
    const id = `viv_${String(Date.now())}_${String(seq)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('vivari-dsh-bundle: client iframe bridge timeout'));
      }, VIVARI_BROADCAST_TIMEOUT_MS);
      if (typeof timer === 'object' && timer !== null && typeof Reflect.get(timer, 'unref') === 'function') {
        Reflect.apply(Reflect.get(timer, 'unref') as () => void, timer, []);
      }
      pending.set(id, { resolve, reject, timer });
      endpoint.postMessage({
        kind: 'vivari-rpc-req',
        instanceId,
        id,
        vivariOrigin,
        op,
        payload,
      });
    });
  };

  return {
    bridge: {
      async syncFiles(files, deletePaths) {
        const res = await callOp('syncFiles', { files, deletePaths });
        return Array.isArray(res) ? res.filter((v): v is string => typeof v === 'string') : [];
      },
      async runCommand(command, args, timeoutMs) {
        const res = await callOp('runCommand', { command, args, timeoutMs });
        const parsed = parseRunCommandResult(res);
        if (!parsed.ok) {
          throw new Error(`vivari-dsh-bundle: invalid runCommand result (${parsed.reason})`);
        }
        return parsed.value;
      },
      async previewStatus() {
        const res = await callOp('previewStatus', {});
        const parsed = parsePreviewStatus(res);
        if (!parsed.ok) {
          throw new Error(`vivari-dsh-bundle: invalid previewStatus result (${parsed.reason})`);
        }
        return parsed.value;
      },
      async readConsole(limit) {
        const effectiveLimit = limit ?? DEFAULT_CONSOLE_LIMIT;
        const res = await callOp('readConsole', { limit: effectiveLimit });
        const parsed = parseConsoleEntries(res, effectiveLimit);
        if (!parsed.ok) {
          throw new Error(`vivari-dsh-bundle: invalid readConsole result (${parsed.reason})`);
        }
        return parsed.value;
      },
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error('vivari-dsh-bundle: rpc bridge disposed'));
        pending.delete(id);
      }
      detach();
      endpoint.close();
    },
  };
}

function createMessagePortVivariBridge(
  vivariOrigin: string,
  instanceId: string,
  port: VivariMessagePortLike,
): {
  readonly bridge: VivariRuntimeBridge;
  readonly dispose: () => void;
} {
  return createRpcBridgeOverEndpoint(vivariOrigin, instanceId, {
    postMessage: (msg) => port.postMessage(msg),
    close: () => port.close(),
    onMessage: (listener) => {
      port.addEventListener('message', listener);
      const startFn: unknown = Reflect.get(port, 'start');
      if (typeof startFn === 'function') {
        Reflect.apply(startFn, port, []);
      }
      return () => port.removeEventListener('message', listener);
    },
  });
}

function createBroadcastChannelVivariBridge(
  vivariOrigin: string,
  instanceId: string,
): {
  readonly bridge: VivariRuntimeBridge;
  readonly dispose: () => void;
} | null {
  const channel = openVivariBroadcastChannel(`${VIVARI_BROADCAST_CHANNEL_PREFIX}${instanceId}`);
  if (channel === null) return null;

  return createRpcBridgeOverEndpoint(vivariOrigin, instanceId, {
    postMessage: (msg) => channel.postMessage(msg),
    close: () => channel.close(),
    onMessage: (listener) => {
      if (typeof channel.addEventListener === 'function') {
        channel.addEventListener('message', listener);
        return () => channel.removeEventListener?.('message', listener);
      }
      channel.onmessage = listener;
      return () => {
        channel.onmessage = null;
      };
    },
  });
}

function resolveDshWorkerTabInstanceId(): string | null {
  const workerName: unknown = Reflect.get(globalThis, 'name');
  if (typeof workerName !== 'string') return null;
  const match = /^dsh-host:([A-Za-z0-9._-]{1,64})$/.exec(workerName.trim());
  return match?.[1] ?? null;
}

export function apply(ctx: VivariDshHostContext, config: VivariDshBundleConfig = {}): () => void {
  const cfg: VivariDshBundleConfig = config !== null && typeof config === 'object' ? config : {};
  const origin = resolveVivariOrigin(cfg);
  if (!origin.configured) return noopDisposer;

  if (cfg.bridge !== undefined) {
    return registerVivariTools(ctx, cfg.bridge);
  }

  const hostBridge = resolveHostVivariBridge(ctx);
  if (hostBridge !== undefined) {
    return registerVivariTools(ctx, hostBridge);
  }

  const supportsRunCommand = cfg.supportsRunCommand === true;
  const rawPort: unknown = cfg.bridgePort ?? ctx.get?.('vivariBridgePort');
  const instanceId =
    normalizeBridgeInstanceId(cfg.bridgeInstanceId) ??
    normalizeBridgeInstanceId(ctx.get?.('vivariBridgeInstanceId')) ??
    resolveDshWorkerTabInstanceId() ??
    createHandshakeNonce();

  if (isMessagePortLike(rawPort)) {
    const portBridge = createMessagePortVivariBridge(origin.origin, instanceId, rawPort);
    const disposeTools = registerVivariTools(ctx, portBridge.bridge, { supportsRunCommand });
    return () => {
      disposeTools();
      portBridge.dispose();
    };
  }

  if (cfg.serviceOrigin === undefined || cfg.serviceOrigin === null || cfg.serviceOrigin === '') {
    const iframeBridge = createBrowserIframeVivariBridge(origin.origin);
    if (iframeBridge !== null) {
      const disposeTools = registerVivariTools(ctx, iframeBridge.bridge, { supportsRunCommand });
      return () => {
        disposeTools();
        iframeBridge.dispose();
      };
    }
    const channelBridge = createBroadcastChannelVivariBridge(origin.origin, instanceId);
    if (channelBridge !== null) {
      const disposeTools = registerVivariTools(ctx, channelBridge.bridge, { supportsRunCommand });
      return () => {
        disposeTools();
        channelBridge.dispose();
      };
    }
    return noopDisposer;
  }

  const parsedServiceOrigin = parseVivariOrigin(cfg.serviceOrigin);
  if (!parsedServiceOrigin.ok) return noopDisposer;

  const alias = normalizeServiceAlias(cfg.serviceAlias);
  if (alias === null) return noopDisposer;

  const bridge = createRemoteVivariBridge({
    serviceOrigin: parsedServiceOrigin.value,
    serviceAlias: alias,
    resolveAiappAuth: () => resolveVivariAiappAuth(ctx),
    ...(typeof cfg.bearerToken === 'string' && cfg.bearerToken.length > 0
      ? { bearerToken: cfg.bearerToken }
      : {}),
  });
  return registerVivariTools(ctx, bridge);
}
