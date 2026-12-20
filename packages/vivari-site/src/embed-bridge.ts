export const VIVARI_EMBED_PROTOCOL_VERSION = 'vivari-embed/1';
export const RUN_COMMAND_MAX_OUTPUT_BYTES = 64 * 1024;
export const MAX_SYNC_FILES = 200;
export const MAX_SYNC_FILE_BYTES = 512 * 1024;
export const MAX_SYNC_DELETE_PATHS = 200;
export const MAX_CONSOLE_ENTRIES = 500;
export const DEFAULT_CONSOLE_LIMIT = 100;
const SAFE_PATH_MAX_LENGTH = 256;
const SAFE_PATH_MAX_SEGMENTS = 16;
const REQUEST_ID_MAX_LENGTH = 64;
const HANDSHAKE_NONCE_LENGTH = 32;
const ERROR_TEXT_MAX_LENGTH = 256;
const RUN_RESULT_TEXT_MAX_LENGTH = RUN_COMMAND_MAX_OUTPUT_BYTES;
const CONSOLE_TEXT_MAX_LENGTH = 4096;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._+@()-]{0,127}$/;
const COMMAND_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const REQUEST_ID_RE = new RegExp(`^[A-Za-z0-9._-]{1,${REQUEST_ID_MAX_LENGTH}}$`);
const NONCE_RE = new RegExp(`^[0-9a-f]{${HANDSHAKE_NONCE_LENGTH}}$`);

export interface VivariSyncFileEntry {
  readonly path: string;
  readonly content: string;
}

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
export interface VivariEmbedMessagePortLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  removeEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  start?(): void;
  close(): void;
}

export interface VivariEmbedParentMessageEvent {
  readonly origin: string;
  readonly data: unknown;
  readonly ports: readonly VivariEmbedMessagePortLike[];
}

export interface VivariEmbedWindowLike {
  addEventListener(type: 'message', listener: (event: VivariEmbedParentMessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: VivariEmbedParentMessageEvent) => void): void;
}

export interface VivariEmbedRuntimeAdapter {
  syncFiles(files: readonly VivariSyncFileEntry[], deletePaths: readonly string[]): Promise<readonly string[]>;
  runCommand(command: string, args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<VivariRunCommandResult>;
  cancelCommand(requestId: string): Promise<void>;
  previewStatus(): Promise<VivariPreviewStatus>;
  readConsole(limit: number): Promise<readonly VivariConsoleEntry[]>;
}

export interface VivariEmbedBridgeOptions {
  readonly window: VivariEmbedWindowLike;
  readonly adapter: VivariEmbedRuntimeAdapter;
  readonly allowedParentOrigins: readonly string[];
  readonly expectedNonce: string;
  readonly handshakeTimeoutMs?: number;
}

export interface VivariEmbedBridge {
  whenReady(): Promise<void>;
  dispose(): void;
}

export function isPlainEmbedRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasForbiddenEmbedKeys(record: Record<string, unknown>): boolean {
  for (const key of Object.getOwnPropertyNames(record)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true;
  }
  return false;
}

export function isSafeRelativePath(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > SAFE_PATH_MAX_LENGTH) return false;
  if (raw.includes('\\') || CONTROL_CHAR_RE.test(raw)) return false;
  if (raw.endsWith('/')) return false;
  const segments = raw.split('/');
  if (segments.length > SAFE_PATH_MAX_SEGMENTS) return false;
  return segments.every((segment) => segment !== '.' && segment !== '..' && !segment.startsWith('.') && SAFE_PATH_SEGMENT_RE.test(segment));
}

export function redactEmbedText(raw: string, maxLength: number): string {
  return raw.replaceAll(/[\x00-\x1f\x7f]/g, ' ').slice(0, maxLength);
}

function isSafeRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_RE.test(value);
}

function exactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.getOwnPropertyNames(record).sort().join(',') === [...keys].sort().join(',');
}

export type EmbedRequestFailure =
  | 'invalid_payload'
  | 'unsafe_path'
  | 'unsafe_command'
  | 'unsafe_arg'
  | 'invalid_timeout'
  | 'invalid_request_id'
  | 'too_many_entries'
  | 'oversized_content'
  | 'invalid_limit'
  | 'internal_invalid_result';

export type EmbedParseOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: EmbedRequestFailure };

function embedOk<T>(value: T): EmbedParseOutcome<T> {
  return { ok: true, value };
}

function embedFail<T = never>(reason: EmbedRequestFailure): EmbedParseOutcome<T> {
  return { ok: false, reason };
}

export interface ParsedSyncFilesRequest {
  readonly requestId: string;
  readonly files: readonly VivariSyncFileEntry[];
  readonly deletePaths: readonly string[];
}

export function parseEmbedSyncFiles(raw: unknown): EmbedParseOutcome<ParsedSyncFilesRequest> {
  if (!isPlainEmbedRecord(raw) || hasForbiddenEmbedKeys(raw)) return embedFail('invalid_payload');
  if (!exactKeys(raw, ['deletePaths', 'files', 'requestId', 'type'])) return embedFail('invalid_payload');
  const requestId = raw['requestId'];
  if (!isSafeRequestId(requestId)) return embedFail('invalid_request_id');
  const rawFiles = raw['files'];
  if (!Array.isArray(rawFiles) || rawFiles.length > MAX_SYNC_FILES) return embedFail('too_many_entries');
  const files: VivariSyncFileEntry[] = [];
  const seenPaths = new Set<string>();
  for (const entry of rawFiles) {
    if (!isPlainEmbedRecord(entry) || hasForbiddenEmbedKeys(entry)) return embedFail('invalid_payload');
    if (!exactKeys(entry, ['content', 'path'])) return embedFail('invalid_payload');
    const path = entry['path'];
    const content = entry['content'];
    if (!isSafeRelativePath(path)) return embedFail('unsafe_path');
    if (typeof content !== 'string' || content.length > MAX_SYNC_FILE_BYTES) return embedFail('oversized_content');
    if (seenPaths.has(path)) return embedFail('invalid_payload');
    seenPaths.add(path);
    files.push({ path, content });
  }
  const rawDeletes = raw['deletePaths'];
  if (!Array.isArray(rawDeletes) || rawDeletes.length > MAX_SYNC_DELETE_PATHS) return embedFail('too_many_entries');
  const deletePaths: string[] = [];
  for (const path of rawDeletes) {
    if (!isSafeRelativePath(path) || seenPaths.has(path)) return embedFail('unsafe_path');
    seenPaths.add(path);
    deletePaths.push(path);
  }
  return embedOk({ requestId, files, deletePaths });
}

export interface ParsedRunCommandRequest {
  readonly requestId: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

export function parseEmbedRunCommand(raw: unknown): EmbedParseOutcome<ParsedRunCommandRequest> {
  if (!isPlainEmbedRecord(raw) || hasForbiddenEmbedKeys(raw)) return embedFail('invalid_payload');
  if (!exactKeys(raw, ['args', 'command', 'requestId', 'timeoutMs', 'type'])) return embedFail('invalid_payload');
  const requestId = raw['requestId'];
  if (!isSafeRequestId(requestId)) return embedFail('invalid_request_id');
  const command = raw['command'];
  if (typeof command !== 'string' || !COMMAND_RE.test(command)) return embedFail('unsafe_command');
  const rawArgs = raw['args'];
  if (!Array.isArray(rawArgs) || rawArgs.length > 32) return embedFail('too_many_entries');
  for (const arg of rawArgs) {
    if (typeof arg !== 'string' || arg.length > 4096 || CONTROL_CHAR_RE.test(arg)) return embedFail('unsafe_arg');
  }
  const timeoutMs = raw['timeoutMs'];
  if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) {
    return embedFail('invalid_timeout');
  }
  return embedOk({ requestId, command, args: rawArgs, timeoutMs });
}

export function parseEmbedCancelCommand(raw: unknown): EmbedParseOutcome<string> {
  if (!isPlainEmbedRecord(raw) || hasForbiddenEmbedKeys(raw)) return embedFail('invalid_payload');
  if (!exactKeys(raw, ['requestId', 'type'])) return embedFail('invalid_payload');
  const requestId = raw['requestId'];
  if (!isSafeRequestId(requestId)) return embedFail('invalid_request_id');
  return embedOk(requestId);
}

export function parseEmbedPreviewStatusRequest(raw: unknown): EmbedParseOutcome<string> {
  if (!isPlainEmbedRecord(raw) || hasForbiddenEmbedKeys(raw)) return embedFail('invalid_payload');
  if (!exactKeys(raw, ['requestId', 'type'])) return embedFail('invalid_payload');
  const requestId = raw['requestId'];
  if (!isSafeRequestId(requestId)) return embedFail('invalid_request_id');
  return embedOk(requestId);
}

export interface ParsedReadConsoleRequest {
  readonly requestId: string;
  readonly limit: number;
}

export function parseEmbedReadConsole(raw: unknown): EmbedParseOutcome<ParsedReadConsoleRequest> {
  if (!isPlainEmbedRecord(raw) || hasForbiddenEmbedKeys(raw)) return embedFail('invalid_payload');
  if (!exactKeys(raw, ['limit', 'requestId', 'type'])) return embedFail('invalid_payload');
  const requestId = raw['requestId'];
  if (!isSafeRequestId(requestId)) return embedFail('invalid_request_id');
  const limit = raw['limit'];
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_CONSOLE_ENTRIES) {
    return embedFail('invalid_limit');
  }
  return embedOk({ requestId, limit });
}

export function parseEmbedRunCommandResult(raw: unknown): EmbedParseOutcome<VivariRunCommandResult> {
  if (!isPlainEmbedRecord(raw) || hasForbiddenEmbedKeys(raw)) return embedFail('invalid_payload');
  if (!exactKeys(raw, ['durationMs', 'exitCode', 'stderr', 'stdout', 'truncated'])) return embedFail('invalid_payload');
  const stdout = raw['stdout'];
  const stderr = raw['stderr'];
  if (typeof stdout !== 'string' || typeof stderr !== 'string') return embedFail('invalid_payload');
  if (stdout.length > RUN_RESULT_TEXT_MAX_LENGTH + 1 || stderr.length > RUN_RESULT_TEXT_MAX_LENGTH + 1) {
    return embedFail('oversized_content');
  }
  const exitCode = raw['exitCode'];
  if (exitCode !== null && (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255)) {
    return embedFail('invalid_payload');
  }
  const truncated = raw['truncated'];
  if (typeof truncated !== 'boolean') return embedFail('invalid_payload');
  const durationMs = raw['durationMs'];
  if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0) return embedFail('invalid_payload');
  return embedOk({ stdout, stderr, exitCode, truncated, durationMs });
}

export function parseEmbedPreviewStatus(raw: unknown): EmbedParseOutcome<VivariPreviewStatus> {
  if (!isPlainEmbedRecord(raw) || hasForbiddenEmbedKeys(raw)) return embedFail('invalid_payload');
  if (!exactKeys(raw, ['message', 'state', 'url'])) return embedFail('invalid_payload');
  const state = raw['state'];
  if (state !== 'idle' && state !== 'building' && state !== 'ready' && state !== 'error') return embedFail('invalid_payload');
  const url = raw['url'];
  if (url !== null && typeof url !== 'string') return embedFail('invalid_payload');
  const message = raw['message'];
  if (message !== null && typeof message !== 'string') return embedFail('invalid_payload');
  return embedOk({
    state,
    url: typeof url === 'string' ? url : null,
    message: typeof message === 'string' ? redactEmbedText(message, ERROR_TEXT_MAX_LENGTH) : null,
  });
}

export function parseEmbedConsoleEntries(raw: unknown, limit: number): EmbedParseOutcome<readonly VivariConsoleEntry[]> {
  if (!Array.isArray(raw) || raw.length > limit) return embedFail('too_many_entries');
  const entries: VivariConsoleEntry[] = [];
  for (const entry of raw) {
    if (!isPlainEmbedRecord(entry) || hasForbiddenEmbedKeys(entry)) return embedFail('invalid_payload');
    if (!exactKeys(entry, ['atMs', 'level', 'text'])) return embedFail('invalid_payload');
    const level = entry['level'];
    if (level !== 'log' && level !== 'info' && level !== 'warn' && level !== 'error') return embedFail('invalid_payload');
    const text = entry['text'];
    if (typeof text !== 'string' || text.length > CONSOLE_TEXT_MAX_LENGTH) return embedFail('invalid_payload');
    const atMs = entry['atMs'];
    if (typeof atMs !== 'number' || !Number.isSafeInteger(atMs) || atMs < 0) return embedFail('invalid_payload');
    entries.push({ level, text, atMs });
  }
  return embedOk(entries);
}

function clipEmbedOutput(text: string): { readonly text: string; readonly clipped: boolean } {
  return text.length > RUN_COMMAND_MAX_OUTPUT_BYTES
    ? { text: text.slice(0, RUN_COMMAND_MAX_OUTPUT_BYTES), clipped: true }
    : { text, clipped: false };
}

interface InFlightCommand {
  readonly controller: AbortController;
  timer: ReturnType<typeof setTimeout> | null;
}

/** The /embed/ side of `vivari-embed/1`: trusts only configured parent
 * origins, proves itself with the hello nonce over the transferred port,
 * and answers exactly-shaped host requests through the runtime adapter.
 * Wire shapes mirror the DSH bundle's boundary parsers byte-for-byte; the
 * end-to-end test pairs this with the real bundle client. */
export function startVivariEmbedBridge(options: VivariEmbedBridgeOptions): VivariEmbedBridge {
  const nonce = options.expectedNonce;
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) {
    throw new Error('vivari_embed_bridge: the handshake nonce must be 32 lowercase hex characters.');
  }
  const allowedOrigins = new Set(options.allowedParentOrigins);
  let disposed = false;
  let readyVerified = false;
  let port: VivariEmbedMessagePortLike | null = null;
  let readyResolve: (() => void) | null = null;
  let readyReject: ((error: Error) => void) | null = null;
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  const inFlight = new Map<string, InFlightCommand>();

  const whenReady = new Promise<void>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // Bridge-internal failures (timeout, nonce mismatch, dispose) reject this
  // promise; consumers that never await it must not trip unhandled rejections.
  whenReady.catch(() => undefined);

  function failBridge(error: Error): void {
    if (handshakeTimer !== null) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
    const reject = readyReject;
    readyResolve = null;
    readyReject = null;
    reject?.(error);
  }

  function closePort(): void {
    if (port === null) return;
    port.removeEventListener('message', onPortMessage);
    try {
      port.close();
    } catch {
      // the peer already closed this port
    }
    port = null;
  }

  function postResult(requestId: string, message: Readonly<{ readonly ok: true; readonly payload: unknown } | { readonly ok: false; readonly error: string }>): void {
    if (disposed || !readyVerified || port === null) return;
    port.postMessage(
      message.ok
        ? { type: 'result', requestId, ok: true, payload: message.payload ?? null }
        : { type: 'result', requestId, ok: false, error: redactEmbedText(message.error, ERROR_TEXT_MAX_LENGTH) },
    );
  }

  function adapterError(error: unknown): string {
    if (error instanceof Error && error.message.startsWith('vivari_runtime:')) {
      return redactEmbedText(error.message, ERROR_TEXT_MAX_LENGTH);
    }
    return 'operation_failed';
  }

  function internalInvalidResult(requestId: string): void {
    postResult(requestId, { ok: false, error: 'internal_invalid_result' });
  }

  function onPortMessage(event: { readonly data: unknown }): void {
    if (disposed || port === null) return;
    if (!readyVerified) {
      const record = isPlainEmbedRecord(event.data) && !hasForbiddenEmbedKeys(event.data) ? event.data : null;
      if (
        record === null ||
        !exactKeys(record, ['nonce', 'protocol', 'type']) ||
        record['type'] !== 'ready' ||
        record['protocol'] !== VIVARI_EMBED_PROTOCOL_VERSION ||
        record['nonce'] !== nonce
      ) {
        failBridge(new Error('vivari_embed_bridge: handshake nonce or protocol mismatch'));
        closePort();
        options.window.removeEventListener('message', onWindowMessage);
        return;
      }
      readyVerified = true;
      if (handshakeTimer !== null) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      const resolve = readyResolve;
      readyResolve = null;
      readyReject = null;
      resolve?.();
      return;
    }
    if (!isPlainEmbedRecord(event.data) || hasForbiddenEmbedKeys(event.data)) return;
    dispatchEmbedRequest(event.data);
  }

  function onWindowMessage(event: VivariEmbedParentMessageEvent): void {
    if (disposed || readyVerified || port !== null) return;
    // Origin before anything else: an untrusted parent gets no nonce
    // feedback to brute-force, and its messages are never inspected.
    if (!allowedOrigins.has(event.origin)) return;
    const transferred = event.ports[0];
    if (transferred === undefined) return;
    port = transferred;
    port.addEventListener('message', onPortMessage);
    if (typeof port.start === 'function') port.start();
    port.postMessage({ type: 'hello', protocol: VIVARI_EMBED_PROTOCOL_VERSION, nonce });
  }

  function onHandshakeTimeout(): void {
    if (disposed || readyVerified) return;
    failBridge(new Error('vivari_embed_bridge: handshake timed out'));
    closePort();
    options.window.removeEventListener('message', onWindowMessage);
  }

  function dispatchEmbedRequest(raw: Record<string, unknown>): void {
    const type = raw['type'];
    if (type === 'sync-files') {
      const requestId = raw['requestId'];
      if (!isSafeRequestId(requestId)) return;
      const parsed = parseEmbedSyncFiles(raw);
      if (!parsed.ok) {
        postResult(requestId, { ok: false, error: parsed.reason });
        return;
      }
      void (async () => {
        try {
          const applied = await options.adapter.syncFiles(parsed.value.files, parsed.value.deletePaths);
          if (!Array.isArray(applied) || !applied.every((path) => isSafeRelativePath(path))) {
            internalInvalidResult(requestId);
            return;
          }
          postResult(requestId, { ok: true, payload: applied });
        } catch (error) {
          postResult(requestId, { ok: false, error: adapterError(error) });
        }
      })();
      return;
    }
    if (type === 'run-command') {
      const requestId = raw['requestId'];
      if (!isSafeRequestId(requestId)) return;
      const parsed = parseEmbedRunCommand(raw);
      if (!parsed.ok) {
        postResult(requestId, { ok: false, error: parsed.reason });
        return;
      }
      startEmbedCommand(parsed.value);
      return;
    }
    if (type === 'cancel-command') {
      const parsed = parseEmbedCancelCommand(raw);
      if (!parsed.ok) return;
      const entry = inFlight.get(parsed.value);
      if (entry === undefined) {
        postResult(parsed.value, { ok: true, payload: null });
        return;
      }
      entry.controller.abort();
      void Promise.resolve(options.adapter.cancelCommand(parsed.value)).catch(() => undefined);
      return;
    }
    if (type === 'preview-status') {
      const requestId = raw['requestId'];
      if (!isSafeRequestId(requestId)) return;
      const parsed = parseEmbedPreviewStatusRequest(raw);
      if (!parsed.ok) {
        postResult(requestId, { ok: false, error: parsed.reason });
        return;
      }
      void (async () => {
        try {
          const status = parseEmbedPreviewStatus(await options.adapter.previewStatus());
          if (!status.ok) {
            internalInvalidResult(requestId);
            return;
          }
          postResult(requestId, { ok: true, payload: status.value });
        } catch (error) {
          postResult(requestId, { ok: false, error: adapterError(error) });
        }
      })();
      return;
    }
    if (type === 'read-console') {
      const requestId = raw['requestId'];
      if (!isSafeRequestId(requestId)) return;
      const parsed = parseEmbedReadConsole(raw);
      if (!parsed.ok) {
        postResult(requestId, { ok: false, error: parsed.reason });
        return;
      }
      void (async () => {
        try {
          const entries = parseEmbedConsoleEntries(await options.adapter.readConsole(parsed.value.limit), parsed.value.limit);
          if (!entries.ok) {
            internalInvalidResult(requestId);
            return;
          }
          postResult(requestId, { ok: true, payload: entries.value });
        } catch (error) {
          postResult(requestId, { ok: false, error: adapterError(error) });
        }
      })();
    }
  }

  function startEmbedCommand(parsed: ParsedRunCommandRequest): void {
    const controller = new AbortController();
    const entry: InFlightCommand = { controller, timer: null };
    inFlight.set(parsed.requestId, entry);
    const startedAtMs = Date.now();
    let settled = false;
    const settle = (message: Readonly<{ readonly ok: true; readonly payload: unknown } | { readonly ok: false; readonly error: string }>): void => {
      if (settled) return;
      settled = true;
      if (entry.timer !== null) clearTimeout(entry.timer);
      inFlight.delete(parsed.requestId);
      postResult(parsed.requestId, message);
    };
    entry.timer = setTimeout(() => {
      controller.abort();
      void Promise.resolve(options.adapter.cancelCommand(parsed.requestId)).catch(() => undefined);
      settle({
        ok: true,
        payload: {
          stdout: '',
          stderr: 'vivari_runtime: command timed out',
          exitCode: null,
          truncated: false,
          durationMs: Date.now() - startedAtMs,
        },
      });
    }, parsed.timeoutMs);
    void Promise.resolve(options.adapter.runCommand(parsed.command, parsed.args, parsed.timeoutMs, controller.signal)).then(
      (rawResult) => {
        const stdout = clipEmbedOutput(rawResult.stdout);
        const stderr = clipEmbedOutput(rawResult.stderr);
        const result = parseEmbedRunCommandResult({
          stdout: stdout.text,
          stderr: stderr.text,
          exitCode: rawResult.exitCode,
          truncated: rawResult.truncated || stdout.clipped || stderr.clipped,
          durationMs: Date.now() - startedAtMs,
        });
        if (!result.ok) {
          settle({ ok: false, error: 'internal_invalid_result' });
          return;
        }
        settle({ ok: true, payload: result.value });
      },
      (error: unknown) => {
        settle({ ok: false, error: adapterError(error) });
      },
    );
  }

  options.window.addEventListener('message', onWindowMessage);
  handshakeTimer = setTimeout(onHandshakeTimeout, options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);

  return {
    whenReady(): Promise<void> {
      return whenReady;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      options.window.removeEventListener('message', onWindowMessage);
      for (const [requestId, entry] of inFlight) {
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.controller.abort();
        void Promise.resolve(options.adapter.cancelCommand(requestId)).catch(() => undefined);
      }
      inFlight.clear();
      failBridge(new Error('vivari_embed_bridge: disposed'));
      closePort();
    },
  };
}
