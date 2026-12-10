export const VIVARI_EMBED_PROTOCOL_VERSION = 'vivari-embed/1' as const;

export const VIVARI_OFFICIAL_SLOTS = ['sidebar.panellist', 'main'] as const;

export type VivariOfficialSlot = (typeof VIVARI_OFFICIAL_SLOTS)[number];

export const RUN_COMMAND_MAX_OUTPUT_BYTES = 64 * 1024;
export const RUN_COMMAND_MAX_ARGS = 32;
export const RUN_COMMAND_MAX_ARG_LENGTH = 4096;
export const RUN_COMMAND_MIN_TIMEOUT_MS = 1000;
export const RUN_COMMAND_MAX_TIMEOUT_MS = 120_000;
export const MAX_SYNC_FILES = 200;
export const MAX_SYNC_FILE_BYTES = 512 * 1024;
export const MAX_SYNC_DELETE_PATHS = 200;
export const MAX_CONSOLE_ENTRIES = 500;
export const DEFAULT_CONSOLE_LIMIT = 100;
export const SAFE_PATH_MAX_LENGTH = 256;
export const SAFE_PATH_MAX_SEGMENTS = 16;
export const REQUEST_ID_MAX_LENGTH = 64;
export const HANDSHAKE_NONCE_LENGTH = 32;

const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasForbiddenOwnKeys(record: Record<string, unknown>): boolean {
  for (const key of Object.getOwnPropertyNames(record)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) return true;
  }
  return false;
}

export interface VivariSyncFileEntry {
  readonly path: string;
  readonly content: string;
}

export interface VivariHelloMessage {
  readonly type: 'hello';
  readonly protocol: typeof VIVARI_EMBED_PROTOCOL_VERSION;
  readonly nonce: string;
}

export interface VivariReadyMessage {
  readonly type: 'ready';
  readonly protocol: typeof VIVARI_EMBED_PROTOCOL_VERSION;
  readonly nonce: string;
}

export interface VivariSyncFilesMessage {
  readonly type: 'sync-files';
  readonly requestId: string;
  readonly files: readonly VivariSyncFileEntry[];
  readonly deletePaths: readonly string[];
}

export interface VivariRunCommandMessage {
  readonly type: 'run-command';
  readonly requestId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

export interface VivariCancelCommandMessage {
  readonly type: 'cancel-command';
  readonly requestId: string;
}

export interface VivariPreviewStatusMessage {
  readonly type: 'preview-status';
  readonly requestId: string;
}

export interface VivariReadConsoleMessage {
  readonly type: 'read-console';
  readonly requestId: string;
  readonly limit: number;
}

export type VivariResultMessage =
  | { readonly type: 'result'; readonly requestId: string; readonly ok: true; readonly payload: unknown }
  | { readonly type: 'result'; readonly requestId: string; readonly ok: false; readonly error: string };

export type VivariEmbedToHostMessage =
  | VivariHelloMessage
  | VivariResultMessage;

export type VivariHostToEmbedMessage =
  | VivariReadyMessage
  | VivariSyncFilesMessage
  | VivariRunCommandMessage
  | VivariCancelCommandMessage
  | VivariPreviewStatusMessage
  | VivariReadConsoleMessage;

export type VivariBridgeMessage = VivariEmbedToHostMessage | VivariHostToEmbedMessage;

export interface VivariRunCommandResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly truncated: boolean;
  readonly durationMs: number;
}

export interface VivariPreviewStatus {
  readonly state: 'idle' | 'building' | 'ready' | 'error';
  readonly url: string | null;
  readonly message: string | null;
}

export interface VivariConsoleEntry {
  readonly level: 'log' | 'info' | 'warn' | 'error';
  readonly text: string;
  readonly atMs: number;
}

/** Structural port surface satisfied by the browser MessagePort and test doubles. */
export interface VivariMessagePortLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  close(): void;
}
