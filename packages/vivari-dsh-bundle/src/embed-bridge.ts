import {
  isSafeRelativePath,
  parseConsoleEntries,
  parseHandshakeHello,
  parsePreviewStatus,
  parseRunCommandResult,
  parseToolResponse,
  type HandshakeHelloFailure,
} from './boundary.ts';
import {
  DEFAULT_CONSOLE_LIMIT,
  type VivariConsoleEntry,
  type VivariMessagePortLike,
  type VivariPreviewStatus,
  type VivariResultMessage,
  type VivariRunCommandResult,
  type VivariSyncFileEntry,
  VIVARI_EMBED_PROTOCOL_VERSION,
} from './protocol.ts';

export function buildEmbedUrl(origin: string, nonce: string): string {
  const base = origin.endsWith('/') ? origin : `${origin}/`;
  return `${base}embed/?handshake=${encodeURIComponent(nonce)}`;
}

export type EmbedHandshakeRejection =
  | HandshakeHelloFailure
  | 'nonce_mismatch'
  | 'untrusted_origin';

export type VivariEmbedConnectionErrorCode =
  | HandshakeHelloFailure
  | 'nonce_mismatch'
  | 'handshake_timeout'
  | 'disposed'
  | 'not_connected'
  | 'target_unavailable'
  | 'post_message_failed';

export class VivariEmbedConnectionError extends Error {
  readonly code: VivariEmbedConnectionErrorCode;

  constructor(code: VivariEmbedConnectionErrorCode) {
    super(`vivari_embed: runtime_not_connected (${code})`);
    this.code = code;
  }
}

export type EmbedHandshakeOutcome =
  | { readonly ok: true; readonly protocol: typeof VIVARI_EMBED_PROTOCOL_VERSION }
  | { readonly ok: false; readonly reason: EmbedHandshakeRejection };

// Fail-closed on untrusted origins: the origin check runs before any payload
// parsing, so a spoofed frame never gets nonce feedback to brute-force.
export function verifyEmbedHandshake(event: { readonly origin: string; readonly data: unknown }, expectedOrigin: string, expectedNonce: string): EmbedHandshakeOutcome {
  if (event.origin !== expectedOrigin) return { ok: false, reason: 'untrusted_origin' };
  const parsed = parseHandshakeHello(event.data);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  if (parsed.value.nonce !== expectedNonce) return { ok: false, reason: 'nonce_mismatch' };
  return { ok: true, protocol: parsed.value.protocol };
}

const HANDSHAKE_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;

export interface EmbedRuntimeBridgeOptions {
  readonly requestTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
}

export interface VivariEmbedRuntimeBridge {
  whenReady(): Promise<void>;
  syncFiles(files: readonly VivariSyncFileEntry[], deletePaths: readonly string[]): Promise<readonly string[]>;
  runCommand(command: string, args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<VivariRunCommandResult>;
  previewStatus(): Promise<VivariPreviewStatus>;
  readConsole(limit?: number): Promise<readonly VivariConsoleEntry[]>;
  dispose(): void;
}

class Bridge {
  private open = false;
  private disposed = false;
  private readyPromise: Promise<void> | null = null;
  private readyResolve: (() => void) | null = null;
  private readyReject: ((error: Error) => void) | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly pending = new Map<string, PendingRequest>();
  private nextRequestId = 0;

  private readonly port: VivariMessagePortLike;
  private readonly expectedNonce: string;
  private readonly requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;

  constructor(port: VivariMessagePortLike, expectedNonce: string, requestTimeoutMs: number, handshakeTimeoutMs: number) {
    this.port = port;
    this.expectedNonce = expectedNonce;
    this.requestTimeoutMs = requestTimeoutMs;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.port.addEventListener('message', this.onMessage);
  }

  // Port-level protocol engine. The embed side proves itself by answering with
  // a `hello` carrying the nonce handed to it through the embed URL; any other
  // first message, a nonce mismatch, or silence closes the port (fail-closed).
  private readonly onMessage = (event: { readonly data: unknown }): void => {
    if (this.disposed) return;
    if (!this.open) {
      const handshake = parseHandshakeHello(event.data);
      if (!handshake.ok) {
        this.rejectReady(new VivariEmbedConnectionError(handshake.reason));
        this.closePort();
        return;
      }
      if (handshake.value.nonce !== this.expectedNonce) {
        this.rejectReady(new VivariEmbedConnectionError('nonce_mismatch'));
        this.closePort();
        return;
      }
      this.open = true;
      this.port.postMessage({ type: 'ready', protocol: VIVARI_EMBED_PROTOCOL_VERSION, nonce: this.expectedNonce });
      const resolve = this.readyResolve;
      this.readyResolve = null;
      this.readyReject = null;
      this.clearReadyTimer();
      resolve?.();
      return;
    }
    const parsed = parseToolResponse(event.data);
    if (!parsed.ok) return;
    this.settlePending(parsed.value);
  };

  whenReady(): Promise<void> {
    if (this.disposed) return Promise.reject(new VivariEmbedConnectionError('disposed'));
    if (this.open) return Promise.resolve();
    if (this.readyPromise === null) {
      this.readyPromise = new Promise<void>((resolve, reject) => {
        this.readyResolve = resolve;
        this.readyReject = reject;
        this.readyTimer = setTimeout(() => {
          this.rejectReady(new VivariEmbedConnectionError('handshake_timeout'));
          this.closePort();
        }, this.handshakeTimeoutMs);
      });
    }
    return this.readyPromise;
  }

  async syncFiles(files: readonly VivariSyncFileEntry[], deletePaths: readonly string[]): Promise<readonly string[]> {
    const payload = await this.request({ type: 'sync-files', requestId: this.nextId('sync'), files, deletePaths });
    if (!Array.isArray(payload)) throw new Error('vivari_embed: invalid_sync_result');
    for (const path of payload) {
      if (!isSafeRelativePath(path)) throw new Error('vivari_embed: invalid_sync_result');
    }
    return payload;
  }

  async runCommand(command: string, args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<VivariRunCommandResult> {
    const safeTimeoutMs =
      typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.min(Math.floor(timeoutMs), 300_000)
        : this.requestTimeoutMs;
    // The outer request timeout runs past the embed-side execution timeout so
    // the runtime's own timeout surfaces as a result, while cancellation still
    // delivers a cancel-command on the wire.
    const payload = await this.request(
      { type: 'run-command', requestId: this.nextId('run'), command, args, timeoutMs: safeTimeoutMs },
      safeTimeoutMs + 5_000,
      signal,
    );
    const parsed = parseRunCommandResult(payload);
    if (!parsed.ok) throw new Error('vivari_embed: invalid_run_result');
    return parsed.value;
  }

  async previewStatus(): Promise<VivariPreviewStatus> {
    const payload = await this.request({ type: 'preview-status', requestId: this.nextId('status') });
    const parsed = parsePreviewStatus(payload);
    if (!parsed.ok) throw new Error('vivari_embed: invalid_preview_status');
    return parsed.value;
  }

  async readConsole(limit: number = DEFAULT_CONSOLE_LIMIT): Promise<readonly VivariConsoleEntry[]> {
    const payload = await this.request({ type: 'read-console', requestId: this.nextId('console'), limit });
    const parsed = parseConsoleEntries(payload, limit);
    if (!parsed.ok) throw new Error('vivari_embed: invalid_console_entries');
    return parsed.value;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.port.removeEventListener('message', this.onMessage);
    for (const entry of this.pending.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(new VivariEmbedConnectionError('disposed'));
    }
    this.pending.clear();
    this.rejectReady(new VivariEmbedConnectionError('disposed'));
    this.closePort();
  }

  private nextId(kind: string): string {
    const id = `${kind}-${this.nextRequestId}`;
    this.nextRequestId += 1;
    return id;
  }

  private request(payload: Readonly<{ type: string; requestId: string } & Record<string, unknown>>, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    const rawTimeoutMs = timeoutMs ?? this.requestTimeoutMs;
    const effectiveTimeoutMs =
      typeof rawTimeoutMs === 'number' && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
        ? Math.min(Math.floor(rawTimeoutMs), 305_000)
        : this.requestTimeoutMs;
    if (this.disposed) return Promise.reject(new VivariEmbedConnectionError('disposed'));
    if (!this.open) return Promise.reject(new VivariEmbedConnectionError('not_connected'));
    return new Promise((resolve, reject) => {
      const entry: PendingRequest = { resolve, reject, timer: null, cleanupAbort: null };
      this.pending.set(payload.requestId, entry);
      entry.timer = setTimeout(() => {
        this.dropPending(payload.requestId, new Error('vivari_embed: timed_out'));
        this.port.postMessage({ type: 'cancel-command', requestId: payload.requestId });
      }, effectiveTimeoutMs);
      const onAbort = (): void => {
        if (!this.pending.has(payload.requestId)) return;
        this.dropPending(payload.requestId, new Error('vivari_embed: cancelled'));
        this.port.postMessage({ type: 'cancel-command', requestId: payload.requestId });
      };
      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }
      try {
        this.port.postMessage(payload);
      } catch {
        this.dropPending(payload.requestId, new VivariEmbedConnectionError('post_message_failed'));
      }
    });
  }

  private dropPending(requestId: string, error: Error): void {
    const entry = this.pending.get(requestId);
    if (entry === undefined) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    this.pending.delete(requestId);
    entry.reject(error);
  }

  private settlePending(message: VivariResultMessage): void {
    const entry = this.pending.get(message.requestId);
    if (entry === undefined) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    this.pending.delete(message.requestId);
    if (message.ok) {
      entry.resolve(message.payload);
    } else {
      entry.reject(new Error(`vivari_embed: ${message.error}`));
    }
  }

  private rejectReady(error: Error): void {
    const reject = this.readyReject;
    this.readyResolve = null;
    this.readyReject = null;
    this.clearReadyTimer();
    reject?.(error);
  }

  private clearReadyTimer(): void {
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }

  private closePort(): void {
    try {
      this.port.close();
    } catch {
      // port already closed by the peer
    }
  }
}

export function createEmbedRuntimeBridge(port: VivariMessagePortLike, expectedNonce: string, options: EmbedRuntimeBridgeOptions = {}): VivariEmbedRuntimeBridge {
  return new Bridge(port, expectedNonce, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS, options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
}

interface PendingRequest {
  readonly resolve: (payload: unknown) => void;
  readonly reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  cleanupAbort: (() => void) | null;
}
