import { parseVivariOrigin } from './boundary.ts';
import { registerVivariTools, type VivariDshToolRegistry, type VivariRuntimeBridge } from './tools.ts';

export { createVivariIframeConnection } from './connector.ts';
export { VivariEmbedConnectionError } from './client.ts';
export type { VivariEmbedConnectionErrorCode } from './client.ts';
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
}

export interface VivariDshBundleConfig {
  readonly vivariOrigin?: unknown;
  readonly bridge?: VivariRuntimeBridge;
}

export type VivariOriginResolution =
  | { readonly configured: true; readonly origin: string }
  | { readonly configured: false; readonly reason: 'missing' | 'invalid' };

// Fail-closed: an empty/invalid origin or a missing bridge registers nothing,
// so no capability exists against a runtime the bundle cannot talk to.
export function resolveVivariOrigin(config: VivariDshBundleConfig): VivariOriginResolution {
  const raw = config.vivariOrigin;
  if (raw === undefined || raw === null || raw === '') return { configured: false, reason: 'missing' };
  const parsed = parseVivariOrigin(raw);
  if (!parsed.ok) return { configured: false, reason: 'invalid' };
  return { configured: true, origin: parsed.value };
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

export function apply(ctx: VivariDshHostContext, config: VivariDshBundleConfig): () => void {
  const origin = resolveVivariOrigin(config);
  if (!origin.configured) return noopDisposer;
  if (config.bridge === undefined) return noopDisposer;
  const bridge = config.bridge;
  return registerVivariTools(ctx, bridge);
}
