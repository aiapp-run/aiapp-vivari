import {
  DEFAULT_CONSOLE_LIMIT,
  HANDSHAKE_NONCE_LENGTH,
  MAX_CONSOLE_ENTRIES,
  MAX_SYNC_DELETE_PATHS,
  MAX_SYNC_FILES,
  MAX_SYNC_FILE_BYTES,
  REQUEST_ID_MAX_LENGTH,
  RUN_COMMAND_MAX_ARGS,
  RUN_COMMAND_MAX_ARG_LENGTH,
  RUN_COMMAND_MAX_OUTPUT_BYTES,
  RUN_COMMAND_MAX_TIMEOUT_MS,
  RUN_COMMAND_MIN_TIMEOUT_MS,
  SAFE_PATH_MAX_LENGTH,
  SAFE_PATH_MAX_SEGMENTS,
  VIVARI_EMBED_PROTOCOL_VERSION,
  type VivariConsoleEntry,
  type VivariHelloMessage,
  type VivariPreviewStatus,
  type VivariResultMessage,
  type VivariRunCommandResult,
  type VivariSyncFileEntry,
} from './protocol.ts';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._+@()-]{0,127}$/;
const COMMAND_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const ERROR_TEXT_MAX_LENGTH = 256;
const RUN_RESULT_TEXT_MAX_LENGTH = RUN_COMMAND_MAX_OUTPUT_BYTES + 1;
const CONSOLE_TEXT_MAX_LENGTH = 4096;
const REQUEST_ID_RE = new RegExp(`^[A-Za-z0-9._-]{1,${REQUEST_ID_MAX_LENGTH}}$`);
const NONCE_RE = new RegExp(`^[0-9a-f]{${HANDSHAKE_NONCE_LENGTH}}$`);

export type ParseFailure =
  | 'invalid_payload'
  | 'untrusted_origin'
  | 'unsafe_path'
  | 'unsafe_command'
  | 'unsafe_arg'
  | 'invalid_timeout'
  | 'invalid_nonce'
  | 'protocol_mismatch'
  | 'invalid_request_id'
  | 'too_many_entries'
  | 'oversized_content'
  | 'invalid_limit'
  | 'invalid_result'
  | 'invalid_preview_status'
  | 'invalid_console_entries';

export type ParseOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: ParseFailure };

function ok<T>(value: T): ParseOutcome<T> {
  return { ok: true, value };
}

function fail<T>(reason: ParseFailure): ParseOutcome<T> {
  return { ok: false, reason };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenOwnKeys(record: Record<string, unknown>): boolean {
  for (const key of Object.getOwnPropertyNames(record)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true;
  }
  return false;
}

function isSafeRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_RE.test(value);
}

const LOCALHOST_SUBDOMAIN_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.localhost$/i;

// https:// for any host; http:// only for exact loopback hosts or RFC 6761 *.localhost.
// Rejects credentials, path/query/fragment, control characters, and trailing-dot
// hostnames (which browsers would resolve outside the intended origin).
export function parseVivariOrigin(raw: unknown): ParseOutcome<string> {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048 || CONTROL_CHAR_RE.test(raw)) {
    return fail('invalid_payload');
  }
  // Accepted URLs always end at the host (no path/query/fragment), so a raw
  // trailing dot is a hostname trailing dot even after WHATWG normalization.
  if (raw.endsWith('.')) return fail('invalid_payload');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return fail('invalid_payload');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return fail('invalid_payload');
  if (parsed.protocol === 'http:') {
    const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
    if (!loopback.has(parsed.hostname) && !LOCALHOST_SUBDOMAIN_RE.test(parsed.hostname)) {
      return fail('untrusted_origin');
    }
  }
  if (parsed.username !== '' || parsed.password !== '') return fail('invalid_payload');
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return fail('invalid_payload');
  if (parsed.hostname.endsWith('.') || parsed.hostname.startsWith('.')) return fail('invalid_payload');
  return ok(parsed.origin);
}

export function isSafeRelativePath(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > SAFE_PATH_MAX_LENGTH) return false;
  if (raw.includes('\\') || CONTROL_CHAR_RE.test(raw)) return false;
  if (raw.endsWith('/')) return false;
  const segments = raw.split('/');
  if (segments.length > SAFE_PATH_MAX_SEGMENTS) return false;
  return segments.every((segment) => segment !== '.' && segment !== '..' && !segment.startsWith('.') && SAFE_PATH_SEGMENT_RE.test(segment));
}

export type HandshakeHelloFailure = 'invalid_payload' | 'protocol_mismatch' | 'invalid_nonce';

export function parseHandshakeHello(raw: unknown): { readonly ok: true; readonly value: VivariHelloMessage } | { readonly ok: false; readonly reason: HandshakeHelloFailure } {
  if (!isPlainRecord(raw) || hasForbiddenOwnKeys(raw)) return { ok: false, reason: 'invalid_payload' };
  const keys = Object.getOwnPropertyNames(raw).sort().join(',');
  if (keys !== 'nonce,protocol,type') return { ok: false, reason: 'invalid_payload' };
  if (raw['type'] !== 'hello' || raw['protocol'] !== VIVARI_EMBED_PROTOCOL_VERSION) return { ok: false, reason: 'protocol_mismatch' };
  const nonce = raw['nonce'];
  if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) return { ok: false, reason: 'invalid_nonce' };
  return { ok: true, value: { type: 'hello', protocol: VIVARI_EMBED_PROTOCOL_VERSION, nonce } };
}

export function parseSyncFilesPayload(raw: unknown): ParseOutcome<{ readonly requestId: string; readonly files: readonly VivariSyncFileEntry[]; readonly deletePaths: readonly string[] }> {
  if (!isPlainRecord(raw) || hasForbiddenOwnKeys(raw)) return fail('invalid_payload');
  const requestId = raw['requestId'];
  if (!isSafeRequestId(requestId)) return fail('invalid_request_id');
  const rawFiles = raw['files'];
  if (!Array.isArray(rawFiles) || rawFiles.length > MAX_SYNC_FILES) return fail('too_many_entries');
  const files: VivariSyncFileEntry[] = [];
  const seenPaths = new Set<string>();
  for (const entry of rawFiles) {
    if (!isPlainRecord(entry) || hasForbiddenOwnKeys(entry)) return fail('invalid_payload');
    const keys = Object.getOwnPropertyNames(entry).sort().join(',');
    if (keys !== 'content,path') return fail('invalid_payload');
    const path = entry['path'];
    const content = entry['content'];
    if (!isSafeRelativePath(path)) return fail('unsafe_path');
    if (typeof content !== 'string' || content.length > MAX_SYNC_FILE_BYTES) return fail('oversized_content');
    if (seenPaths.has(path)) return fail('invalid_payload');
    seenPaths.add(path);
    files.push({ path, content });
  }
  const rawDeletes = raw['deletePaths'];
  if (!Array.isArray(rawDeletes) || rawDeletes.length > MAX_SYNC_DELETE_PATHS) return fail('too_many_entries');
  const deletePaths: string[] = [];
  for (const path of rawDeletes) {
    if (!isSafeRelativePath(path) || seenPaths.has(path)) return fail('unsafe_path');
    deletePaths.push(path);
  }
  return ok({ requestId, files, deletePaths });
}

export function parseRunCommandPayload(raw: unknown): ParseOutcome<{ readonly requestId: string; readonly command: string; readonly args: readonly string[]; readonly timeoutMs: number }> {
  if (!isPlainRecord(raw) || hasForbiddenOwnKeys(raw)) return fail('invalid_payload');
  const requestId = raw['requestId'];
  if (!isSafeRequestId(requestId)) return fail('invalid_request_id');
  const command = raw['command'];
  if (typeof command !== 'string' || !COMMAND_RE.test(command)) return fail('unsafe_command');
  const rawArgs = raw['args'];
  if (!Array.isArray(rawArgs) || rawArgs.length > RUN_COMMAND_MAX_ARGS) return fail('too_many_entries');
  for (const arg of rawArgs) {
    if (typeof arg !== 'string' || arg.length > RUN_COMMAND_MAX_ARG_LENGTH || CONTROL_CHAR_RE.test(arg)) {
      return fail('unsafe_arg');
    }
  }
  const timeoutMs = raw['timeoutMs'];
  if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs < RUN_COMMAND_MIN_TIMEOUT_MS || timeoutMs > RUN_COMMAND_MAX_TIMEOUT_MS) {
    return fail('invalid_timeout');
  }
  return ok({ requestId, command, args: rawArgs, timeoutMs });
}

export function parseConsoleLimit(raw: unknown): ParseOutcome<number> {
  if (raw === undefined) return ok(DEFAULT_CONSOLE_LIMIT);
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > MAX_CONSOLE_ENTRIES) {
    return fail('invalid_limit');
  }
  return ok(raw);
}

function redactText(raw: string, maxLength: number): string {
  return raw.replaceAll(/[\x00-\x1f\x7f]/g, ' ').slice(0, maxLength);
}

export function parseToolResponse(raw: unknown): ParseOutcome<VivariResultMessage> {
  if (!isPlainRecord(raw) || hasForbiddenOwnKeys(raw)) return fail('invalid_payload');
  const requestId = raw['requestId'];
  if (!isSafeRequestId(requestId)) return fail('invalid_request_id');
  if (raw['type'] !== 'result') return fail('invalid_payload');
  const keys = Object.getOwnPropertyNames(raw).sort().join(',');
  if (raw['ok'] === true) {
    if (keys !== 'ok,payload,requestId,type') return fail('invalid_payload');
    return ok({ type: 'result', requestId, ok: true, payload: raw['payload'] ?? null });
  }
  if (raw['ok'] === false) {
    if (keys !== 'error,ok,requestId,type') return fail('invalid_payload');
    const error = raw['error'];
    if (typeof error !== 'string' || error.length === 0) return fail('invalid_result');
    return ok({ type: 'result', requestId, ok: false, error: redactText(error, ERROR_TEXT_MAX_LENGTH) });
  }
  return fail('invalid_payload');
}

export function parseRunCommandResult(raw: unknown): ParseOutcome<VivariRunCommandResult> {
  if (!isPlainRecord(raw) || hasForbiddenOwnKeys(raw)) return fail('invalid_payload');
  const keys = Object.getOwnPropertyNames(raw).sort().join(',');
  if (keys !== 'durationMs,exitCode,stderr,stdout,truncated') return fail('invalid_payload');
  const stdout = raw['stdout'];
  const stderr = raw['stderr'];
  if (typeof stdout !== 'string' || typeof stderr !== 'string') return fail('invalid_payload');
  if (stdout.length > RUN_RESULT_TEXT_MAX_LENGTH || stderr.length > RUN_RESULT_TEXT_MAX_LENGTH) return fail('oversized_content');
  const exitCode = raw['exitCode'];
  if (exitCode !== null && (typeof exitCode !== 'number' || !Number.isSafeInteger(exitCode) || exitCode < 0 || exitCode > 255)) {
    return fail('invalid_result');
  }
  const truncated = raw['truncated'];
  if (typeof truncated !== 'boolean') return fail('invalid_payload');
  const durationMs = raw['durationMs'];
  if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0) return fail('invalid_result');
  return ok({ stdout, stderr, exitCode, truncated, durationMs });
}

export function parsePreviewStatus(raw: unknown): ParseOutcome<VivariPreviewStatus> {
  if (!isPlainRecord(raw) || hasForbiddenOwnKeys(raw)) return fail('invalid_payload');
  const keys = Object.getOwnPropertyNames(raw).sort().join(',');
  if (keys !== 'message,state,url') return fail('invalid_payload');
  const state = raw['state'];
  if (state !== 'idle' && state !== 'building' && state !== 'ready' && state !== 'error') return fail('invalid_preview_status');
  const url = raw['url'];
  if (url !== null && typeof url !== 'string') return fail('invalid_preview_status');
  const message = raw['message'];
  if (message !== null && typeof message !== 'string') return fail('invalid_preview_status');
  return ok({
    state,
    url: typeof url === 'string' ? url : null,
    message: typeof message === 'string' ? redactText(message, ERROR_TEXT_MAX_LENGTH) : null,
  });
}

export function parseConsoleEntries(raw: unknown, limit: number): ParseOutcome<readonly VivariConsoleEntry[]> {
  if (!Array.isArray(raw) || raw.length > limit) return fail('too_many_entries');
  const entries: VivariConsoleEntry[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry) || hasForbiddenOwnKeys(entry)) return fail('invalid_payload');
    const keys = Object.getOwnPropertyNames(entry).sort().join(',');
    if (keys !== 'atMs,level,text') return fail('invalid_payload');
    const level = entry['level'];
    if (level !== 'log' && level !== 'info' && level !== 'warn' && level !== 'error') return fail('invalid_console_entries');
    const text = entry['text'];
    if (typeof text !== 'string' || text.length > CONSOLE_TEXT_MAX_LENGTH) return fail('invalid_console_entries');
    const atMs = entry['atMs'];
    if (typeof atMs !== 'number' || !Number.isSafeInteger(atMs) || atMs < 0) return fail('invalid_console_entries');
    entries.push({ level, text: redactText(text, CONSOLE_TEXT_MAX_LENGTH), atMs });
  }
  return ok(entries);
}
