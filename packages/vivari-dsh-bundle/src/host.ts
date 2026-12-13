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
  type VivariPreviewStatus,
  type VivariRunCommandResult,
  type VivariSyncFileEntry,
} from './protocol.ts';
import { registerVivariTools, type VivariDshToolRegistry, type VivariRuntimeBridge } from './tools.ts';

export { createVivariIframeConnection } from './connector.ts';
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

export interface VivariDshHostContext {
  readonly tools: VivariDshToolRegistry;
  readonly get?: (service: string) => unknown;
}

export interface VivariDomonAuthServiceLike {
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
}

export type VivariOriginResolution =
  | { readonly configured: true; readonly origin: string }
  | { readonly configured: false; readonly reason: 'missing' | 'invalid' };

const SAFE_SERVICE_ALIAS_RE = /^[A-Za-z0-9._-]{1,64}$/;

// Fail-closed: an empty/invalid origin or a missing bridge registers nothing,
// so no capability exists against a runtime the bundle cannot talk to.
export function resolveVivariOrigin(config: VivariDshBundleConfig): VivariOriginResolution {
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
  readonly resolveDomonAuth?: () => VivariDomonAuthServiceLike | undefined;
  readonly fetchImpl?: typeof fetch;
}

function normalizeServiceAlias(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === '') return 'vivari';
  if (typeof raw !== 'string' || !SAFE_SERVICE_ALIAS_RE.test(raw)) return null;
  return raw;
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
  const resolveDomonAuth = options.resolveDomonAuth;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const endpoint = `${serviceOrigin}/service/${encodeURIComponent(alias)}`;

  const callService = async (
    operation: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> => {
    let resolvedBearer = bearerToken;
    if (resolvedBearer === undefined) {
      const domonAuth = resolveDomonAuth?.();
      if (domonAuth !== undefined) {
        const auth = await domonAuth.getServiceAuth({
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
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      ...(resolvedBearer !== undefined ? {} : { credentials: 'same-origin' }),
      body: JSON.stringify({ operation, payload }),
    });
    const parsed: unknown = await res.json().catch(() => null);
    if (!res.ok || !isPlainRecord(parsed) || hasForbiddenOwnKeys(parsed) || parsed['ok'] === false) {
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

const isVivariDomonAuthService = (value: unknown): value is VivariDomonAuthServiceLike =>
  typeof value === 'object' && value !== null && 'getServiceAuth' in value && typeof value.getServiceAuth === 'function';

const resolveVivariDomonAuth = (ctx: VivariDshHostContext): VivariDomonAuthServiceLike | undefined => {
  const service: unknown = ctx.get?.('domonAuth');
  return isVivariDomonAuthService(service) ? service : undefined;
};

export function apply(ctx: VivariDshHostContext, config: VivariDshBundleConfig): () => void {
  const origin = resolveVivariOrigin(config);
  if (!origin.configured) return noopDisposer;

  if (config.bridge !== undefined) {
    return registerVivariTools(ctx, config.bridge);
  }

  const parsedServiceOrigin = parseVivariOrigin(config.serviceOrigin);
  if (!parsedServiceOrigin.ok) return noopDisposer;

  const alias = normalizeServiceAlias(config.serviceAlias);
  if (alias === null) return noopDisposer;

  const bridge = createRemoteVivariBridge({
    serviceOrigin: parsedServiceOrigin.value,
    serviceAlias: alias,
    resolveDomonAuth: () => resolveVivariDomonAuth(ctx),
    ...(typeof config.bearerToken === 'string' && config.bearerToken.length > 0
      ? { bearerToken: config.bearerToken }
      : {}),
  });
  return registerVivariTools(ctx, bridge);
}
