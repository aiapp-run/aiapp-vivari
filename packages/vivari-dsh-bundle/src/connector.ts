import { createEmbedRuntimeBridge, VivariEmbedConnectionError, type VivariEmbedRuntimeBridge } from './embed-bridge.ts';
import { createHandshakeNonce, resolveVivariOrigin } from './host.ts';
import { buildVivariPanelEmbedUrl } from './panel.ts';
import { parseVivariOrigin } from './boundary.ts';

export interface VivariIframeWindowLike {
  postMessage(message: unknown, targetOrigin: string, transfer: MessagePort[]): void;
}

export interface VivariIframeLike {
  src: string;
  readonly contentWindow: VivariIframeWindowLike | null;
  addEventListener(type: 'load', listener: () => void): void;
  removeEventListener(type: 'load', listener: () => void): void;
}

export interface VivariIframeContainerLike {
  createIframe(): VivariIframeLike;
  appendIframe(iframe: VivariIframeLike): void;
  removeIframe(iframe: VivariIframeLike): void;
}

export type VivariIframeTarget =
  | { readonly kind: 'iframe'; readonly iframe: VivariIframeLike }
  | { readonly kind: 'container'; readonly container: VivariIframeContainerLike };

export interface VivariParentWindowLike {
  readonly location: { readonly origin: string };
}

export interface CreateVivariIframeConnectionOptions {
  readonly vivariOrigin: unknown;
  readonly allowedParentOrigin: unknown;
  readonly parentWindow: VivariParentWindowLike;
  readonly target: VivariIframeTarget;
  readonly handshakeTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
}

export type VivariIframeConnectionFailure =
  | 'origin_missing'
  | 'origin_invalid'
  | 'parent_origin_invalid'
  | 'parent_origin_mismatch'
  | 'target_origin_mismatch'
  | 'target_unavailable'
  | 'iframe_attach_failed'
  | 'crypto_unavailable'
  | 'message_channel_unavailable'
  | 'post_message_failed';

export interface VivariIframeConnection {
  readonly handshakeUrl: string;
  readonly nonce: string;
  readonly port: MessagePort;
  readonly bridge: VivariEmbedRuntimeBridge;
  readonly ready: Promise<void>;
  dispose(): void;
}

export type VivariIframeConnectionResult =
  | { readonly ok: true; readonly connection: VivariIframeConnection }
  | { readonly ok: false; readonly reason: VivariIframeConnectionFailure };

function iframeOriginMatches(src: string, expectedOrigin: string): boolean {
  if (src === '' || src === 'about:blank') return true;
  try {
    return new URL(src).origin === expectedOrigin;
  } catch {
    return false;
  }
}

export function createVivariIframeConnection(options: CreateVivariIframeConnectionOptions): VivariIframeConnectionResult {
  const vivari = resolveVivariOrigin({ vivariOrigin: options.vivariOrigin });
  if (!vivari.configured) return { ok: false, reason: vivari.reason === 'missing' ? 'origin_missing' : 'origin_invalid' };
  const origin = vivari.origin;

  const parent = parseVivariOrigin(options.allowedParentOrigin);
  if (!parent.ok) return { ok: false, reason: 'parent_origin_invalid' };
  if (options.parentWindow.location.origin !== parent.value) return { ok: false, reason: 'parent_origin_mismatch' };

  let iframe: VivariIframeLike;
  let container: VivariIframeContainerLike | null = null;
  if (options.target.kind === 'iframe') {
    iframe = options.target.iframe;
  } else {
    container = options.target.container;
    try {
      iframe = container.createIframe();
    } catch {
      return { ok: false, reason: 'target_unavailable' };
    }
  }
  if (options.target.kind === 'iframe' && !iframeOriginMatches(iframe.src, origin)) {
    return { ok: false, reason: 'target_origin_mismatch' };
  }

  let nonce: string;
  try {
    nonce = createHandshakeNonce();
  } catch {
    return { ok: false, reason: 'crypto_unavailable' };
  }
  const handshakeUrl = buildVivariPanelEmbedUrl(origin, nonce);
  if (handshakeUrl === null) return { ok: false, reason: 'origin_invalid' };
  if (typeof globalThis.MessageChannel !== 'function') return { ok: false, reason: 'message_channel_unavailable' };

  let channel: MessageChannel;
  try {
    channel = new globalThis.MessageChannel();
  } catch {
    return { ok: false, reason: 'message_channel_unavailable' };
  }
  const bridge = createEmbedRuntimeBridge(channel.port1, nonce, options);

  let disposed = false;
  let loadListenerInstalled = false;
  let rejectLocalReady: (error: VivariEmbedConnectionError) => void = () => {};
  const localReady = new Promise<void>((_resolve, reject) => {
    rejectLocalReady = (error: VivariEmbedConnectionError): void => reject(error);
  });
  void localReady.catch(() => undefined);
  const ready = Promise.race([bridge.whenReady(), localReady]);
  void ready.catch(() => {
    dispose();
  });

  const removeLoadListener = (): void => {
    if (!loadListenerInstalled) return;
    try {
      iframe.removeEventListener('load', onIframeLoad);
    } catch {
      // Continue disposing the bridge and ports if the host target is detached.
    }
    loadListenerInstalled = false;
  };

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    removeLoadListener();
    bridge.dispose();
    try {
      channel.port2.close();
    } catch {
      // The transferred endpoint may already be detached by the browser.
    }
    try {
      container?.removeIframe(iframe);
    } catch {
      // Cleanup must still leave the port and bridge disposed.
    }
  }

  function fail(code: 'target_unavailable' | 'post_message_failed'): void {
    rejectLocalReady(new VivariEmbedConnectionError(code));
    dispose();
  }

  function onIframeLoad(): void {
    removeLoadListener();
    if (disposed) return;
    const target = iframe.contentWindow;
    if (target === null) {
      fail('target_unavailable');
      return;
    }
    try {
      target.postMessage(null, origin, [channel.port2]);
    } catch {
      fail('post_message_failed');
    }
  }

  const connection: VivariIframeConnection = {
    handshakeUrl,
    nonce,
    port: channel.port1,
    bridge,
    ready,
    dispose,
  };

  try {
    loadListenerInstalled = true;
    iframe.addEventListener('load', onIframeLoad);
    iframe.src = handshakeUrl;
    container?.appendIframe(iframe);
  } catch {
    dispose();
    return { ok: false, reason: 'iframe_attach_failed' };
  }

  return { ok: true, connection };
}
