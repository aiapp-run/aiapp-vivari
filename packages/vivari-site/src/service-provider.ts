import { VIVARI_HEADER_POLICY } from './headers.ts';

const MAX_RPC_BODY_BYTES = 2 * 1024 * 1024;
const MAX_CONSOLE_ENTRIES = 500;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export interface VivariConsoleEntry {
  readonly atMs: number;
  readonly level: 'log' | 'info' | 'warn' | 'error';
  readonly text: string;
}

export interface VivariWorkspaceState {
  readonly files: Map<string, string>;
  readonly console: VivariConsoleEntry[];
  previewState: 'idle' | 'building' | 'ready' | 'error';
  previewUrl: string | null;
  previewMessage: string | null;
}

export interface VivariServiceEnv {
  readonly VIVARI_REQUIRE_AUTH?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenKeys(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
  }
  return false;
}

function isSafeRelativePath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 256) return false;
  if (path.startsWith('/') || path.includes('\\') || path.includes('\0')) return false;
  const parts = path.split('/');
  if (parts.length > 16) return false;
  return !parts.some((p) => p === '' || p === '.' || p === '..');
}

function jsonResponse(status: number, body: Readonly<Record<string, unknown>>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...VIVARI_HEADER_POLICY.baseline,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

export function createVivariWorkspaceState(): VivariWorkspaceState {
  return {
    files: new Map<string, string>(),
    console: [],
    previewState: 'idle',
    previewUrl: null,
    previewMessage: null,
  };
}

function appendConsole(
  state: VivariWorkspaceState,
  level: 'log' | 'info' | 'warn' | 'error',
  text: string,
): void {
  state.console.push({ atMs: Date.now(), level, text: text.slice(0, 2000) });
  if (state.console.length > MAX_CONSOLE_ENTRIES) {
    state.console.splice(0, state.console.length - MAX_CONSOLE_ENTRIES);
  }
}

export function createVivariServiceHandler(initialState?: VivariWorkspaceState) {
  const state = initialState ?? createVivariWorkspaceState();

  return async function handleVivariServiceRequest(
    request: Request,
    env: VivariServiceEnv = {},
  ): Promise<Response> {
    if (request.method !== 'POST') {
      return jsonResponse(405, { ok: false, error: 'method_not_allowed' });
    }
    if (env.VIVARI_REQUIRE_AUTH === '1') {
      const auth = request.headers.get('authorization') ?? '';
      const session = request.headers.get('x-aiapp-session') ?? '';
      const subject = request.headers.get('x-aiapp-subject') ?? '';
      const hasBearer = auth.toLowerCase().startsWith('bearer ') && auth.slice(7).trim().length > 0;
      if (!hasBearer && session.trim().length === 0 && subject.trim().length === 0) {
        return jsonResponse(401, { ok: false, error: 'authentication_required' });
      }
    }

    const rawText = await request.text();
    if (new TextEncoder().encode(rawText).byteLength > MAX_RPC_BODY_BYTES) {
      return jsonResponse(413, { ok: false, error: 'payload_too_large' });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return jsonResponse(400, { ok: false, error: 'invalid_json' });
    }
    if (!isPlainRecord(parsed) || hasForbiddenKeys(parsed)) {
      return jsonResponse(400, { ok: false, error: 'invalid_body' });
    }

    const operation = parsed['operation'];
    const payload = parsed['payload'];
    if (typeof operation !== 'string' || !isPlainRecord(payload) || hasForbiddenKeys(payload)) {
      return jsonResponse(400, { ok: false, error: 'invalid_rpc_envelope' });
    }

    if (operation === 'vivariSyncFiles') {
      const rawFiles = Array.isArray(payload['files']) ? payload['files'] : [];
      const rawDeletes = Array.isArray(payload['deletePaths']) ? payload['deletePaths'] : [];
      const appliedPaths: string[] = [];

      for (const delPath of rawDeletes) {
        if (!isSafeRelativePath(delPath)) {
          return jsonResponse(400, { ok: false, error: 'invalid_delete_path' });
        }
        state.files.delete(delPath);
        appliedPaths.push(delPath);
      }
      for (const entry of rawFiles) {
        if (!isPlainRecord(entry) || !isSafeRelativePath(entry['path']) || typeof entry['content'] !== 'string') {
          return jsonResponse(400, { ok: false, error: 'invalid_sync_file' });
        }
        state.files.set(entry['path'], entry['content']);
        appliedPaths.push(entry['path']);
      }
      if (state.files.size > 0) {
        state.previewState = 'ready';
        state.previewUrl = '/embed/';
        state.previewMessage = `synced ${String(state.files.size)} file(s)`;
      } else {
        state.previewState = 'idle';
        state.previewUrl = null;
        state.previewMessage = null;
      }
      appendConsole(state, 'info', `syncFiles applied ${String(appliedPaths.length)} path(s)`);
      return jsonResponse(200, { ok: true, appliedPaths });
    }

    if (operation === 'vivariRunCommand') {
      const command = payload['command'];
      const args = Array.isArray(payload['args']) ? payload['args'] : [];
      if (typeof command !== 'string' || command.trim().length === 0 || !args.every((a) => typeof a === 'string')) {
        return jsonResponse(400, { ok: false, error: 'invalid_command' });
      }
      const startMs = Date.now();
      let stdout = '';
      let stderr = '';
      let exitCode = 0;

      if (command === 'ls') {
        stdout = [...state.files.keys()].sort().join('\n');
      } else if (command === 'echo') {
        stdout = args.join(' ');
      } else if (command === 'cat') {
        const target = args[0];
        if (!isSafeRelativePath(target)) {
          stderr = 'invalid path';
          exitCode = 1;
        } else {
          const content = state.files.get(target);
          if (content === undefined) {
            stderr = `not found: ${target}`;
            exitCode = 1;
          } else {
            stdout = content;
          }
        }
      } else {
        stdout = `vivari:${command} ${args.join(' ')}`.trim();
      }

      const durationMs = Math.max(0, Date.now() - startMs);
      appendConsole(state, exitCode === 0 ? 'log' : 'error', `$ ${command} ${args.join(' ')} -> exit ${String(exitCode)}`.trim());
      return jsonResponse(200, {
        ok: true,
        result: {
          durationMs,
          exitCode,
          stderr: stderr.slice(0, 64 * 1024),
          stdout: stdout.slice(0, 64 * 1024),
          truncated: false,
        },
      });
    }

    if (operation === 'vivariPreviewStatus') {
      return jsonResponse(200, {
        ok: true,
        preview: {
          message: state.previewMessage,
          state: state.previewState,
          url: state.previewUrl,
        },
      });
    }

    if (operation === 'vivariReadConsole') {
      const rawLimit = payload['limit'];
      const limit =
        typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit) && rawLimit > 0
          ? Math.min(rawLimit, MAX_CONSOLE_ENTRIES)
          : 100;
      const entries = state.console.slice(-limit);
      return jsonResponse(200, { ok: true, entries });
    }

    return jsonResponse(404, { ok: false, error: 'unknown_operation' });
  };
}
