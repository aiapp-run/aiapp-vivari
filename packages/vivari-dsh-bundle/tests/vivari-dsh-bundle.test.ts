import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { MessageChannel, MessagePort } from 'node:worker_threads';

import {
  isSafeRelativePath,
  parseConsoleEntries,
  parseHandshakeHello,
  parseRunCommandPayload,
  parseRunCommandResult,
  parseSyncFilesPayload,
  parseToolResponse,
  parseVivariOrigin,
} from '../src/boundary.ts';
import {
  apply as applyClient,
  buildEmbedUrl,
  createEmbedRuntimeBridge,
  verifyEmbedHandshake,
} from '../src/client.ts';
import {
  resolveVivariOrigin,
  apply as applyHost,
  createHandshakeNonce,
  createRemoteVivariBridge,
  createVivariIframeConnection,
  VivariEmbedConnectionError,
} from '../src/host.ts';
import { buildVivariPanelEmbedUrl, buildVivariPanelViewModel, registerVivariPanelSlots } from '../src/panel.ts';
import {
  redactVivariToolError,
  registerVivariTools,
  type VivariDshToolDefinition,
  type VivariDshToolRegistry,
  type VivariRuntimeBridge,
  VIVARI_PREVIEW_STATUS_TOOL_NAME,
  VIVARI_READ_CONSOLE_TOOL_NAME,
  VIVARI_RUN_COMMAND_TOOL_NAME,
  VIVARI_SYNC_WORKSPACE_TOOL_NAME,
} from '../src/tools.ts';
import {
  RUN_COMMAND_MAX_OUTPUT_BYTES,
  VIVARI_EMBED_PROTOCOL_VERSION,
  type VivariMessagePortLike,
} from '../src/protocol.ts';
import {
  startVivariEmbedBridge,
  type VivariEmbedParentMessageEvent,
  type VivariEmbedRuntimeAdapter,
  type VivariEmbedWindowLike,
} from '../../vivari-site/src/embed-bridge.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(HERE, '..');
const SRC_DIR = join(PKG_DIR, 'src');
const NONCE = 'a'.repeat(32);
const ORIGIN = 'https://vivari.example';

type Listener = (event: { readonly data: unknown }) => void;

interface FakePort extends VivariMessagePortLike {
  readonly sent: readonly unknown[];
  readonly closed: boolean;
}

function createLinkedPorts(): readonly [FakePort, FakePort] {
  const sentA: unknown[] = [];
  const sentB: unknown[] = [];
  const listenersA = new Set<Listener>();
  const listenersB = new Set<Listener>();
  let closedA = false;
  let closedB = false;
  const deliver = (listeners: Set<Listener>, message: unknown): void => {
    queueMicrotask(() => {
      const clone = JSON.parse(JSON.stringify(message)) as unknown;
      for (const listener of [...listeners]) listener({ data: clone });
    });
  };
  const makePort = (sent: unknown[], listeners: Set<Listener>, peer: Set<Listener>, isClosed: () => boolean, setClosed: () => void): FakePort => ({
    sent,
    get closed() {
      return isClosed();
    },
    postMessage(message: unknown): void {
      if (isClosed()) throw new Error('port closed');
      sent.push(message);
      deliver(peer, message);
    },
    addEventListener(_type: 'message', listener: Listener): void {
      listeners.add(listener);
    },
    removeEventListener(_type: 'message', listener: Listener): void {
      listeners.delete(listener);
    },
    close(): void {
      setClosed();
    },
  });
  const portA = makePort(sentA, listenersA, listenersB, () => closedA, () => {
    closedA = true;
  });
  const portB = makePort(sentB, listenersB, listenersA, () => closedB, () => {
    closedB = true;
  });
  return [portA, portB];
}

interface EmbedStubOptions {
  readonly nonce?: string;
  readonly handshake?: boolean;
  readonly runDelayMs?: number;
  readonly hangRun?: boolean;
  readonly hangSync?: boolean;
  readonly stdoutLength?: number;
}

interface EmbedStub {
  readonly received: ReadonlyArray<{ readonly type: string; readonly message: Record<string, unknown> }>;
  readonly files: Map<string, string>;
  readonly cancelled: string[];
  stop(): void;
}

function createEmbedStub(port: FakePort, options: EmbedStubOptions = {}): EmbedStub {
  const nonce = options.nonce ?? NONCE;
  const files = new Map<string, string>();
  const received: Array<{ type: string; message: Record<string, unknown> }> = [];
  const cancelled: string[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const open = options.handshake !== false;
  let ready = false;
  let nextRunId = 0;

  const reply = (message: unknown): void => {
    port.postMessage(message);
  };
  const listener = (event: { readonly data: unknown }): void => {
    const message = event.data as Record<string, unknown>;
    const type = typeof message?.['type'] === 'string' ? message['type'] : 'unknown';
    received.push({ type, message });
    if (!ready) {
      if (type === 'ready') ready = true;
      return;
    }
    if (type === 'sync-files') {
      if (options.hangSync === true) return;
      const incoming = (message['files'] ?? []) as Array<{ path: string; content: string }>;
      const deletePaths = (message['deletePaths'] ?? []) as string[];
      for (const entry of incoming) {
        files.set(entry.path, entry.content);
      }
      for (const path of deletePaths) {
        files.delete(path);
      }
      reply({
        type: 'result',
        requestId: message['requestId'],
        ok: true,
        payload: [...incoming.map((entry) => entry.path), ...deletePaths],
      });
      return;
    }
    if (type === 'run-command') {
      if (options.hangRun === true) return;
      const id = nextRunId;
      nextRunId += 1;
      const requestedLength = options.stdoutLength ?? 11;
      const truncated = requestedLength > RUN_COMMAND_MAX_OUTPUT_BYTES;
      const stdout = 'x'.repeat(truncated ? RUN_COMMAND_MAX_OUTPUT_BYTES : requestedLength);
      const timer = setTimeout(() => {
        timers.delete(timer);
        reply({
          type: 'result',
          requestId: message['requestId'],
          ok: true,
          payload: { stdout, stderr: '', exitCode: 0, truncated, durationMs: 4 + id },
        });
      }, options.runDelayMs ?? 1);
      timers.add(timer);
      return;
    }
    if (type === 'cancel-command') {
      cancelled.push(String(message['requestId']));
      for (const timer of timers) {
        clearTimeout(timer);
        timers.delete(timer);
      }
      return;
    }
    if (type === 'preview-status') {
      reply({
        type: 'result',
        requestId: message['requestId'],
        ok: true,
        payload: { state: 'ready', url: '/?__vv_port=4173', message: null },
      });
      return;
    }
    if (type === 'read-console') {
      const limit = typeof message['limit'] === 'number' ? message['limit'] : 0;
      reply({
        type: 'result',
        requestId: message['requestId'],
        ok: true,
        payload: Array.from({ length: Math.min(limit, 2) }, (_, i) => ({ level: 'error', text: `boom ${i}`, atMs: 5 + i })),
      });
      return;
    }
  };
  port.addEventListener('message', listener);
  if (open) {
    port.postMessage({ type: 'hello', protocol: VIVARI_EMBED_PROTOCOL_VERSION, nonce });
  }
  return {
    received,
    files,
    cancelled,
    stop(): void {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      port.removeEventListener('message', listener);
    },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ---- origin boundary (adversarial) --------------------------------------------

test('parseVivariOrigin accepts https and exact loopback http origins, normalizing to origin', () => {
  for (const [raw, expected] of [
    ['https://vivari.example', 'https://vivari.example'],
    ['https://vivari.example:8443', 'https://vivari.example:8443'],
    ['http://127.0.0.1', 'http://127.0.0.1'],
    ['http://127.0.0.1:8920', 'http://127.0.0.1:8920'],
    ['http://localhost:3000', 'http://localhost:3000'],
    ['http://[::1]:4000', 'http://[::1]:4000'],
  ] as const) {
    const parsed = parseVivariOrigin(raw);
    assert.equal(parsed.ok, true, raw);
    assert.equal(parsed.ok ? parsed.value : '', expected);
  }
});

test('parseVivariOrigin rejects non-loopback http, credentials, paths, queries, fragments', () => {
  for (const raw of [
    'http://vivari.example',
    'http://127.0.0.2',
    'http://[::2]',
    'http://0.0.0.0:5000',
    'https://user:pass@vivari.example',
    'https://vivari.example/embed/',
    'https://vivari.example/?handshake=abc',
    'https://vivari.example#frag',
    'ftp://vivari.example',
    'ws://127.0.0.1',
    'https://[vivari.example]',
    '',
    'not a url',
    'https://exa\nmple.com',
    42,
    null,
    undefined,
  ]) {
    const parsed = parseVivariOrigin(raw);
    assert.equal(parsed.ok, false, String(raw));
  }
});

test('parseVivariOrigin rejects trailing-dot hostnames that resolve outside the origin', () => {
  const parsed = parseVivariOrigin('https://vivari.example.');
  assert.equal(parsed.ok, false);
  const loopbackDot = parseVivariOrigin('http://127.0.0.1.');
  assert.equal(loopbackDot.ok, false);
});

// ---- safe relative paths -------------------------------------------------------

test('isSafeRelativePath accepts bounded relative project paths', () => {
  for (const path of ['src/main.ts', 'a/b/c.txt', 'package.json', 'a/b/deep/nested/file.css', 'a..b/name.v1']) {
    assert.equal(isSafeRelativePath(path), true, path);
  }
});

test('isSafeRelativePath rejects traversal, absolute, dotfiles, control chars, and malformed segments', () => {
  for (const path of [
    '../secret',
    'a/../../b',
    '/absolute/path',
    'C:/temp/x',
    '.hidden',
    'dir/.env',
    'a//b',
    'trailing/',
    'a\\b',
    'a\nb',
    'with space',
    '',
    '..',
    '.',
    `${'a'.repeat(257)}`,
    `${'a/'.repeat(17)}x`,
    '../',
  ]) {
    assert.equal(isSafeRelativePath(path), false, path);
  }
});

// ---- payload parsers (handshake / sync / run / response) ----------------------

test('parseHandshakeHello accepts exactly the versioned hello and rejects everything else', () => {
  const good = parseHandshakeHello({ type: 'hello', protocol: VIVARI_EMBED_PROTOCOL_VERSION, nonce: NONCE });
  assert.equal(good.ok, true);
  assert.equal(parseHandshakeHello({ type: 'hello', protocol: 'vivari-embed/2', nonce: NONCE }).ok, false);
  assert.equal(parseHandshakeHello({ type: 'ready', protocol: VIVARI_EMBED_PROTOCOL_VERSION, nonce: NONCE }).ok, false);
  assert.equal(parseHandshakeHello({ type: 'hello', protocol: VIVARI_EMBED_PROTOCOL_VERSION, nonce: 'zz' }).ok, false);
  assert.equal(parseHandshakeHello({ type: 'hello', protocol: VIVARI_EMBED_PROTOCOL_VERSION, nonce: `${NONCE}extra` }).ok, false);
  assert.equal(parseHandshakeHello({ type: 'hello', protocol: VIVARI_EMBED_PROTOCOL_VERSION, nonce: NONCE, extra: 1 }).ok, false);
});

test('handshake and payload parsers reject prototype-pollution keys', () => {
  const poisoned = JSON.parse('{"type":"hello","protocol":"vivari-embed/1","nonce":"' + NONCE + '","__proto__":{"x":1}}') as object;
  assert.equal(parseHandshakeHello(poisoned).ok, false);
  const constructorKey = JSON.parse('{"requestId":"r1","files":[],"deletePaths":[],"constructor":{"x":1}}') as object;
  assert.equal(parseSyncFilesPayload(constructorKey).ok, false);
  const nested = parseSyncFilesPayload({
    requestId: 'r1',
    files: [{ path: 'a.ts', content: 'x', constructor: {} }],
    deletePaths: [],
  });
  assert.equal(nested.ok, false);
});

test('parseSyncFilesPayload bounds files, contents, and delete lists', () => {
  const good = parseSyncFilesPayload({ requestId: 'r1', files: [{ path: 'src/main.ts', content: 'export {};' }], deletePaths: ['old.ts'] });
  assert.equal(good.ok, true);
  assert.equal(parseSyncFilesPayload({ requestId: 'r1', files: [{ path: '../escape.ts', content: 'x' }], deletePaths: [] }).ok, false);
  assert.equal(parseSyncFilesPayload({ requestId: 'r1', files: [{ path: '.env', content: 'x' }], deletePaths: [] }).ok, false);
  assert.equal(parseSyncFilesPayload({ requestId: 'r1', files: [{ path: 'a.ts', content: 'x'.repeat(512 * 1024 + 1) }], deletePaths: [] }).ok, false);
  assert.equal(parseSyncFilesPayload({ requestId: 'r1', files: Array.from({ length: 201 }, (_, i) => ({ path: `f${i}.txt`, content: 'x' })), deletePaths: [] }).ok, false);
  assert.equal(parseSyncFilesPayload({ requestId: 'r1', files: [], deletePaths: ['../gone'] }).ok, false);
  assert.equal(parseSyncFilesPayload({ requestId: 'r1', files: [{ path: 'a.ts', content: 'x' }], deletePaths: ['a.ts'] }).ok, false);
  assert.equal(parseSyncFilesPayload({ requestId: 'bad id', files: [], deletePaths: [] }).ok, false);
  assert.equal(parseSyncFilesPayload({ requestId: 'r1', files: [{ path: 'a.ts', content: 'x' }], deletePaths: ['a.ts'], extra: true }).ok, false);
});

test('parseRunCommandPayload bounds command, args, and timeout', () => {
  const good = parseRunCommandPayload({ requestId: 'r1', command: 'node', args: ['--version'], timeoutMs: 5000 });
  assert.equal(good.ok, true);
  assert.equal(parseRunCommandPayload({ requestId: 'r1', command: 'sh -c evil', args: [], timeoutMs: 5000 }).ok, false);
  assert.equal(parseRunCommandPayload({ requestId: 'r1', command: 'node;rm', args: [], timeoutMs: 5000 }).ok, false);
  assert.equal(parseRunCommandPayload({ requestId: 'r1', command: 'node', args: ['a\nb'], timeoutMs: 5000 }).ok, false);
  assert.equal(parseRunCommandPayload({ requestId: 'r1', command: 'node', args: Array.from({ length: 33 }, () => 'a'), timeoutMs: 5000 }).ok, false);
  assert.equal(parseRunCommandPayload({ requestId: 'r1', command: 'node', args: [], timeoutMs: 500 }).ok, false);
  assert.equal(parseRunCommandPayload({ requestId: 'r1', command: 'node', args: [], timeoutMs: 121_000 }).ok, false);
  assert.equal(parseRunCommandPayload({ requestId: 'r1', command: 'node', args: [], timeoutMs: 5000.5 }).ok, false);
});

test('parseToolResponse validates and redacts the result envelope', () => {
  const okResult = parseToolResponse({ type: 'result', requestId: 'r1', ok: true, payload: { stdout: 'x' } });
  assert.equal(okResult.ok, true);
  const badResult = parseToolResponse({ type: 'result', requestId: 'r1', ok: false, error: 'line1\nline2' });
  assert.equal(badResult.ok, true);
  assert.equal(badResult.ok && badResult.value.ok ? '' : (badResult.value as { error: string }).error, 'line1 line2');
  assert.equal(parseToolResponse({ type: 'result', requestId: 'r1', ok: 'yes', payload: null }).ok, false);
  assert.equal(parseToolResponse({ type: 'result', requestId: 'r1', ok: true }).ok, false);
  assert.equal(parseToolResponse({ type: 'other', requestId: 'r1', ok: true, payload: null }).ok, false);
});

test('parseRunCommandResult enforces the 64 KiB output cap and strict shape', () => {
  const good = parseRunCommandResult({ stdout: 'out', stderr: '', exitCode: 0, truncated: false, durationMs: 3 });
  assert.equal(good.ok, true);
  assert.equal(parseRunCommandResult({ stdout: 'x'.repeat(64 * 1024 + 2), stderr: '', exitCode: 0, truncated: true, durationMs: 3 }).ok, false);
  assert.equal(parseRunCommandResult({ stdout: 'x', stderr: '', exitCode: 300, truncated: false, durationMs: 3 }).ok, false);
  assert.equal(parseRunCommandResult({ stdout: 'x', stderr: '', exitCode: 0, truncated: 'no', durationMs: 3 }).ok, false);
});

test('parseConsoleEntries bounds entries and redacts text', () => {
  const good = parseConsoleEntries([{ level: 'error', text: 'boom', atMs: 5 }], 100);
  assert.equal(good.ok, true);
  assert.equal(parseConsoleEntries([{ level: 'verbose', text: 'x', atMs: 0 }], 100).ok, false);
  assert.equal(parseConsoleEntries(Array.from({ length: 101 }, () => ({ level: 'log', text: 'x', atMs: 0 })), 100).ok, false);
  const redacted = parseConsoleEntries([{ level: 'log', text: 'a\nb', atMs: -1 }], 100);
  assert.equal(redacted.ok, false);
});

// ---- handshake URL + untrusted-origin rejection --------------------------------

test('buildEmbedUrl points at /embed/ with the handshake nonce', () => {
  assert.equal(buildEmbedUrl('https://vivari.example', NONCE), `https://vivari.example/embed/?handshake=${NONCE}`);
  assert.equal(buildEmbedUrl('http://127.0.0.1:8920/', NONCE), `http://127.0.0.1:8920/embed/?handshake=${NONCE}`);
});

test('verifyEmbedHandshake fails closed on untrusted origins before parsing payloads', () => {
  const hello = { type: 'hello', protocol: VIVARI_EMBED_PROTOCOL_VERSION, nonce: NONCE };
  assert.equal(verifyEmbedHandshake({ origin: 'https://evil.example', data: hello }, ORIGIN, NONCE).ok, false);
  const rejected = verifyEmbedHandshake({ origin: 'https://evil.example', data: 'garbage' }, ORIGIN, NONCE);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.ok ? '' : rejected.reason, 'untrusted_origin');
  assert.equal(verifyEmbedHandshake({ origin: ORIGIN, data: hello }, ORIGIN, 'b'.repeat(32)).ok, false);
  const nonceMismatch = verifyEmbedHandshake({ origin: ORIGIN, data: hello }, ORIGIN, 'b'.repeat(32));
  assert.equal(nonceMismatch.ok ? '' : nonceMismatch.reason, 'nonce_mismatch');
  assert.equal(verifyEmbedHandshake({ origin: ORIGIN, data: { type: 'hello', protocol: 'vivari-embed/9', nonce: NONCE } }, ORIGIN, NONCE).ok, false);
  assert.equal(verifyEmbedHandshake({ origin: ORIGIN, data: 'garbage' }, ORIGIN, NONCE).ok, false);
  const accepted = verifyEmbedHandshake({ origin: ORIGIN, data: hello }, ORIGIN, NONCE);
  assert.equal(accepted.ok, true);
});

test('createHandshakeNonce returns distinct 128-bit hex nonces', () => {
  const a = createHandshakeNonce();
  const b = createHandshakeNonce();
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.match(b, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
});

// ---- MessageChannel round trips ------------------------------------------------

test('bridge completes the nonce handshake and sends ready over the port', async () => {
  const [host, embed] = createLinkedPorts();
  const stub = createEmbedStub(embed);
  const bridge = createEmbedRuntimeBridge(host, NONCE);
  await bridge.whenReady();
  const ready = host.sent.find((message) => (message as Record<string, unknown>)['type'] === 'ready') as Record<string, unknown>;
  assert.equal(ready['protocol'], VIVARI_EMBED_PROTOCOL_VERSION);
  assert.equal(ready['nonce'], NONCE);
  bridge.dispose();
  stub.stop();
});

test('bridge fails closed on a nonce mismatch by closing the port', async () => {
  const [host, embed] = createLinkedPorts();
  const stub = createEmbedStub(embed, { nonce: 'b'.repeat(32) });
  const bridge = createEmbedRuntimeBridge(host, NONCE, { handshakeTimeoutMs: 500 });
  await assert.rejects(() => bridge.whenReady(), /runtime_not_connected/);
  await sleep(5);
  assert.equal(host.closed, true);
  await assert.rejects(() => bridge.previewStatus(), /runtime_not_connected/);
  bridge.dispose();
  stub.stop();
});

test('bridge fails closed when the embed never says hello', async () => {
  const [host, embed] = createLinkedPorts();
  const stub = createEmbedStub(embed, { handshake: false });
  const bridge = createEmbedRuntimeBridge(host, NONCE, { handshakeTimeoutMs: 30 });
  await assert.rejects(() => bridge.whenReady(), /runtime_not_connected/);
  assert.equal(host.closed, true);
  bridge.dispose();
  stub.stop();
});

test('sync-files round trip writes and deletes in the embed workspace', async () => {
  const [host, embed] = createLinkedPorts();
  const stub = createEmbedStub(embed);
  const bridge = createEmbedRuntimeBridge(host, NONCE);
  await bridge.whenReady();
  const applied = await bridge.syncFiles(
    [
      { path: 'src/main.ts', content: 'export {};' },
      { path: 'README.md', content: '# demo' },
    ],
    ['old.ts'],
  );
  assert.deepEqual([...applied], ['src/main.ts', 'README.md', 'old.ts']);
  assert.equal(stub.files.get('src/main.ts'), 'export {};');
  assert.equal(stub.files.has('old.ts'), false);
  bridge.dispose();
  stub.stop();
});

test('run-command round trip returns the capped result payload', async () => {
  const [host, embed] = createLinkedPorts();
  const stub = createEmbedStub(embed, { stdoutLength: RUN_COMMAND_MAX_OUTPUT_BYTES + 50 });
  const bridge = createEmbedRuntimeBridge(host, NONCE);
  await bridge.whenReady();
  const result = await bridge.runCommand('node', ['--version'], 5000);
  assert.equal(result.truncated, true);
  assert.equal(result.stdout.length, RUN_COMMAND_MAX_OUTPUT_BYTES);
  assert.equal(result.exitCode, 0);
  const runMessage = host.sent.find((message) => (message as Record<string, unknown>)['type'] === 'run-command') as Record<string, unknown>;
  assert.deepEqual(runMessage['args'], ['--version']);
  bridge.dispose();
  stub.stop();
});

test('aborting a run sends cancel-command and rejects as cancelled', async () => {
  const [host, embed] = createLinkedPorts();
  const stub = createEmbedStub(embed, { hangRun: true });
  const bridge = createEmbedRuntimeBridge(host, NONCE);
  await bridge.whenReady();
  const controller = new AbortController();
  const pending = bridge.runCommand('sleep', [], 120_000, controller.signal);
  await sleep(5);
  controller.abort();
  await assert.rejects(() => pending, /cancelled/);
  await sleep(5);
  assert.deepEqual(stub.cancelled.map((id) => Boolean(id)), [true]);
  const cancelMessage = host.sent.find((message) => (message as Record<string, unknown>)['type'] === 'cancel-command') as Record<string, unknown>;
  assert.equal(typeof cancelMessage['requestId'], 'string');
  bridge.dispose();
  stub.stop();
});

test('the embed-side timeout result surfaces as a rejected run', async () => {
  const [host, embed] = createLinkedPorts();
  const stub = createEmbedStub(embed);
  const bridge = createEmbedRuntimeBridge(host, NONCE);
  await bridge.whenReady();
  stub.stop();
  embed.addEventListener('message', (event) => {
    const message = event.data as Record<string, unknown>;
    if (message['type'] === 'run-command') {
      embed.postMessage({ type: 'result', requestId: message['requestId'], ok: false, error: 'timed_out' });
    }
  });
  await assert.rejects(() => bridge.runCommand('node', [], 5000), /timed_out/);
  bridge.dispose();
});

test('a bridge-level request timeout posts cancel-command and rejects as timed out', async () => {
  const [host, embed] = createLinkedPorts();
  const stub = createEmbedStub(embed, { hangSync: true });
  const bridge = createEmbedRuntimeBridge(host, NONCE, { requestTimeoutMs: 40 });
  await bridge.whenReady();
  await assert.rejects(() => bridge.syncFiles([{ path: 'a.ts', content: 'x' }], []), /timed_out/);
  await sleep(5);
  assert.equal(stub.received.some((entry) => entry.type === 'cancel-command'), true);
  bridge.dispose();
  stub.stop();
});

test('preview-status and read-console round trips parse embed payloads', async () => {
  const [host, embed] = createLinkedPorts();
  const stub = createEmbedStub(embed);
  const bridge = createEmbedRuntimeBridge(host, NONCE);
  await bridge.whenReady();
  const status = await bridge.previewStatus();
  assert.equal(status.state, 'ready');
  assert.equal(status.url, '/?__vv_port=4173');
  const entries = await bridge.readConsole(5);
  assert.deepEqual([...entries], [
    { level: 'error', text: 'boom 0', atMs: 5 },
    { level: 'error', text: 'boom 1', atMs: 6 },
  ]);
  const consoleMessage = host.sent.find((message) => (message as Record<string, unknown>)['type'] === 'read-console') as Record<string, unknown>;
  assert.equal(consoleMessage['limit'], 5);
  bridge.dispose();
  stub.stop();
});

test('dispose closes the port, rejects pending work, and blocks new calls', async () => {
  const [host, embed] = createLinkedPorts();
  const stub = createEmbedStub(embed, { hangRun: true });
  const bridge = createEmbedRuntimeBridge(host, NONCE);
  await bridge.whenReady();
  const pending = bridge.runCommand('sleep', [], 120_000);
  bridge.dispose();
  await assert.rejects(() => pending, /runtime_not_connected/);
  assert.equal(host.closed, true);
  await assert.rejects(() => bridge.previewStatus(), /runtime_not_connected/);
  stub.stop();
});

// ---- tools ----------------------------------------------------------------------

interface RecordingRegistry {
  readonly registered: Array<{ name: string; tool: { execute: (input: unknown) => Promise<unknown> } }>;
  readonly disposed: boolean[];
}

function makeRegistry(): RecordingRegistry & { readonly tools: VivariDshToolRegistry } {
  const registered: RecordingRegistry['registered'] = [];
  const disposed: boolean[] = [];
  return {
    registered,
    disposed,
    tools: {
      register(tool: VivariDshToolDefinition): () => void {
        const index = registered.length;
        registered.push({ name: tool.name, tool: tool as { execute: (input: unknown) => Promise<unknown> } });
        disposed.push(false);
        return () => {
          disposed[index] = true;
        };
      },
    },
  };
}

function makeStubBridge(failures: Partial<Record<string, Error>> = {}): VivariRuntimeBridge {
  return {
    async syncFiles(files) {
      if (failures['sync'] !== undefined) throw failures['sync'];
      return files.map((entry) => entry.path);
    },
    async runCommand(command, args, timeoutMs) {
      if (failures['run'] !== undefined) throw failures['run'];
      return { stdout: `${command} ${args.join(' ')}`.trim(), stderr: '', exitCode: 0, truncated: false, durationMs: 1 };
    },
    async previewStatus() {
      if (failures['status'] !== undefined) throw failures['status'];
      return { state: 'idle', url: null, message: null };
    },
    async readConsole(limit) {
      if (failures['console'] !== undefined) throw failures['console'];
      return Array.from({ length: limit ?? 0 }, (_, i) => ({ level: 'log', text: String(i), atMs: i }));
    },
  };
}

const TOOL_NAMES = [
  VIVARI_SYNC_WORKSPACE_TOOL_NAME,
  VIVARI_RUN_COMMAND_TOOL_NAME,
  VIVARI_PREVIEW_STATUS_TOOL_NAME,
  VIVARI_READ_CONSOLE_TOOL_NAME,
];

test('registerVivariTools registers the four standard tools and full disposal detaches them', () => {
  const ctx = makeRegistry();
  const dispose = registerVivariTools(ctx, makeStubBridge());
  assert.deepEqual(ctx.registered.map((entry) => entry.name), TOOL_NAMES);
  dispose();
  assert.deepEqual(ctx.disposed, [true, true, true, true]);
});

test('vivari_sync_workspace forwards parsed files and delete lists, redacting bridge failures', async () => {
  const ctx = makeRegistry();
  registerVivariTools(ctx, makeStubBridge());
  const tool = ctx.registered[0]?.tool;
  if (tool === undefined) throw new Error('sync tool missing');
  const good = await tool.execute({ files: [{ path: 'src/app.ts', content: 'x' }], deletePaths: ['old'] });
  assert.deepEqual(good, { ok: true, appliedPaths: ['src/app.ts'] });
  const failingCtx = makeRegistry();
  registerVivariTools(failingCtx, makeStubBridge({ sync: new Error('EACCES: /root/.ssh') }));
  const failingTool = failingCtx.registered[0]?.tool;
  if (failingTool === undefined) throw new Error('failing sync tool missing');
  const failed = (await failingTool.execute({})) as { ok: boolean; error: string };
  assert.deepEqual(failed, { ok: false, error: `${VIVARI_SYNC_WORKSPACE_TOOL_NAME}: operation_failed` });
  await assert.rejects(() => tool.execute({ files: [{ path: '../x', content: 'y' }] }), /unsafe_path/);
  await assert.rejects(() => tool.execute('nope'), /plain object/);
  const poisoned = JSON.parse('{"files":[],"deletePaths":[],"__proto__":{"a":1}}') as object;
  await assert.rejects(() => tool.execute(poisoned), /prototype keys/);
});

test('vivari_run_command validates the command and applies the default timeout', async () => {
  const ctx = makeRegistry();
  let seenTimeout = 0;
  let seenCommand = '';
  const bridge: Parameters<typeof registerVivariTools>[1] = {
    ...makeStubBridge(),
    async runCommand(command, args, timeoutMs) {
      seenCommand = command;
      seenTimeout = timeoutMs;
      return { stdout: `${command} ${args.join(' ')}`.trim(), stderr: '', exitCode: 0, truncated: false, durationMs: 1 };
    },
  };
  registerVivariTools(ctx, bridge);
  const runTool = ctx.registered[1]?.tool;
  if (runTool === undefined) throw new Error('run tool missing');
  const good = (await runTool.execute({ command: 'node', args: ['--version'] })) as { ok: boolean; result: { stdout: string } };
  assert.equal(good.ok, true);
  assert.equal(good.result.stdout, 'node --version');
  assert.equal(seenCommand, 'node');
  assert.equal(seenTimeout, 30_000);
  await assert.rejects(() => runTool.execute({ command: 'rm -rf /' }), /unsafe_command/);
  await assert.rejects(() => runTool.execute({ command: 'node', timeoutMs: 10 }), /invalid_timeout/);
  const failed = (await runTool.execute({ command: 'node' })) as { ok: boolean; error: string };
  assert.equal(failed.ok, true);
  const failBridge = makeRegistry();
  registerVivariTools(failBridge, makeStubBridge({ run: new Error('vivari_run_command: cancelled') }));
  const cancelTool = failBridge.registered[1]?.tool;
  if (cancelTool === undefined) throw new Error('cancel tool missing');
  const cancelled = (await cancelTool.execute({ command: 'node' })) as { ok: boolean; error: string };
  assert.deepEqual(cancelled, { ok: false, error: 'vivari_run_command: cancelled' });
});

test('vivari_preview_status and vivari_read_console validate limits and redact failures', async () => {
  const ctx = makeRegistry();
  registerVivariTools(ctx, makeStubBridge());
  const statusTool = ctx.registered[2]?.tool;
  if (statusTool === undefined) throw new Error('status tool missing');
  const status = (await statusTool.execute({})) as { ok: boolean; preview: { state: string } };
  assert.equal(status.ok, true);
  assert.equal(status.preview.state, 'idle');
  const consoleTool = ctx.registered[3]?.tool;
  if (consoleTool === undefined) throw new Error('console tool missing');
  const good = (await consoleTool.execute({ limit: 3 })) as { ok: boolean; entries: unknown[] };
  assert.equal(good.ok, true);
  assert.equal(good.entries.length, 3);
  await assert.rejects(() => consoleTool.execute({ limit: 501 }), /invalid_limit/);
  const failingCtx = makeRegistry();
  registerVivariTools(failingCtx, makeStubBridge({ status: new Error('internal detail'), console: new Error('internal detail') }));
  const failingStatus = failingCtx.registered[2]?.tool;
  if (failingStatus === undefined) throw new Error('failing status tool missing');
  const failedStatus = (await failingStatus.execute({})) as { ok: boolean; error: string };
  assert.deepEqual(failedStatus, { ok: false, error: `${VIVARI_PREVIEW_STATUS_TOOL_NAME}: operation_failed` });
  const failingConsole = failingCtx.registered[3]?.tool;
  if (failingConsole === undefined) throw new Error('failing console tool missing');
  const failedConsole = (await failingConsole.execute({})) as { ok: boolean; error: string };
  assert.deepEqual(failedConsole, { ok: false, error: `${VIVARI_READ_CONSOLE_TOOL_NAME}: operation_failed` });
});

test('redactVivariToolError keeps only self-authored messages', () => {
  assert.equal(redactVivariToolError(VIVARI_RUN_COMMAND_TOOL_NAME, new Error('vivari_run_command: cancelled')), 'vivari_run_command: cancelled');
  assert.equal(redactVivariToolError(VIVARI_RUN_COMMAND_TOOL_NAME, new Error('EACCES: /root/.ssh/id_ed25519')), 'vivari_run_command: operation_failed');
  assert.equal(redactVivariToolError(VIVARI_RUN_COMMAND_TOOL_NAME, 'string error'), 'vivari_run_command: operation_failed');
});

// ---- host wiring -----------------------------------------------------------------

test('resolveVivariOrigin fails closed on missing and invalid origins', () => {
  assert.deepEqual(resolveVivariOrigin({}), { configured: false, reason: 'missing' });
  assert.deepEqual(resolveVivariOrigin({ vivariOrigin: '' }), { configured: false, reason: 'missing' });
  assert.deepEqual(resolveVivariOrigin({ vivariOrigin: 'ftp://x' }), { configured: false, reason: 'invalid' });
  const resolved = resolveVivariOrigin({ vivariOrigin: 'https://vivari.example' });
  assert.equal(resolved.configured, true);
  assert.equal(resolved.configured ? resolved.origin : '', 'https://vivari.example');
});

test('host apply registers nothing until an origin and a bridge both exist', () => {
  const empty = makeRegistry();
  applyHost(empty, {});
  assert.equal(empty.registered.length, 0);
  const invalid = makeRegistry();
  applyHost(invalid, { vivariOrigin: 'http://vivari.example' });
  assert.equal(invalid.registered.length, 0);
  const broadcastBridge = makeRegistry();
  const disposeBroadcast = applyHost(broadcastBridge, { vivariOrigin: ORIGIN });
  assert.deepEqual(
    broadcastBridge.registered.map((entry) => entry.name),
    TOOL_NAMES.filter((name) => name !== VIVARI_RUN_COMMAND_TOOL_NAME),
  );
  disposeBroadcast();
  assert.deepEqual(broadcastBridge.disposed, [true, true, true]);
  const wired = makeRegistry();
  const dispose = applyHost(wired, { vivariOrigin: ORIGIN, bridge: makeStubBridge() });
  assert.deepEqual(wired.registered.map((entry) => entry.name), TOOL_NAMES);
  dispose();
  assert.deepEqual(wired.disposed, [true, true, true, true]);
});

const CONNECTOR_PARENT_ORIGIN = 'https://host.example';

class ConnectorEmbedWindow implements VivariEmbedWindowLike {
  private readonly listeners = new Set<(event: VivariEmbedParentMessageEvent) => void>();

  addEventListener(_type: 'message', listener: (event: VivariEmbedParentMessageEvent) => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: 'message', listener: (event: VivariEmbedParentMessageEvent) => void): void {
    this.listeners.delete(listener);
  }

  dispatch(event: VivariEmbedParentMessageEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

interface ConnectorPostRecord {
  readonly targetOrigin: string;
  readonly ports: readonly MessagePort[];
}

class ConnectorContentWindow {
  readonly posts: ConnectorPostRecord[] = [];
  private readonly embedWindow: ConnectorEmbedWindow;
  private readonly currentOrigin: string;

  constructor(
    embedWindow: ConnectorEmbedWindow,
    currentOrigin: string,
  ) {
    this.embedWindow = embedWindow;
    this.currentOrigin = currentOrigin;
  }

  postMessage(data: unknown, targetOrigin: string, transfer: Transferable[]): void {
    const ports = transfer.filter((port): port is MessagePort => port instanceof MessagePort);
    this.posts.push({ targetOrigin, ports });
    if (targetOrigin !== '*' && targetOrigin !== this.currentOrigin) return;
    this.embedWindow.dispatch({ origin: CONNECTOR_PARENT_ORIGIN, data, ports });
  }
}

class ConnectorIframe {
  src = '';
  readonly contentWindow: ConnectorContentWindow;
  readonly loadListeners = new Set<() => void>();

  constructor(embedWindow: ConnectorEmbedWindow, currentOrigin: string) {
    this.contentWindow = new ConnectorContentWindow(embedWindow, currentOrigin);
  }

  addEventListener(_type: 'load', listener: () => void): void {
    this.loadListeners.add(listener);
  }

  removeEventListener(_type: 'load', listener: () => void): void {
    this.loadListeners.delete(listener);
  }

  dispatchLoad(): void {
    for (const listener of [...this.loadListeners]) listener();
  }
}

class ConnectorContainer {
  readonly events: string[] = [];
  iframe: ConnectorIframe | null = null;
  private readonly embedWindow: ConnectorEmbedWindow;
  private readonly currentOrigin: string;

  constructor(
    embedWindow: ConnectorEmbedWindow,
    currentOrigin: string,
  ) {
    this.embedWindow = embedWindow;
    this.currentOrigin = currentOrigin;
  }

  createIframe(): ConnectorIframe {
    this.events.push('create');
    this.iframe = new ConnectorIframe(this.embedWindow, this.currentOrigin);
    return this.iframe;
  }

  appendIframe(iframe: ConnectorIframe): void {
    this.events.push('append');
    this.iframe = iframe;
  }

  removeIframe(iframe: ConnectorIframe): void {
    this.events.push('remove');
    if (this.iframe === iframe) this.iframe = null;
  }
}

function createConnectorAdapter(options: { readonly hangCommand?: boolean } = {}): VivariEmbedRuntimeAdapter & { readonly files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    async syncFiles(entries, deletePaths) {
      const changed: string[] = [];
      for (const entry of entries) {
        files.set(entry.path, entry.content);
        changed.push(entry.path);
      }
      for (const path of deletePaths) {
        files.delete(path);
        changed.push(path);
      }
      return changed;
    },
    async runCommand(command, args) {
      if (options.hangCommand === true) return new Promise(() => {});
      return { stdout: [command, ...args].join(' '), stderr: '', exitCode: 0, truncated: false, durationMs: 1 };
    },
    async cancelCommand() {},
    async previewStatus() {
      return { state: 'ready', url: null, message: null };
    },
    async readConsole() {
      return [];
    },
  };
}

test('native iframe connector authenticates origin, transfers exactly, and completes request/result traffic', async () => {
  const embedWindow = new ConnectorEmbedWindow();
  const iframe = new ConnectorIframe(embedWindow, 'https://vivari.example');
  const result = createVivariIframeConnection({
    vivariOrigin: ORIGIN,
    allowedParentOrigin: 'https://host.example',
    parentWindow: { location: { origin: 'https://host.example' } },
    target: { kind: 'iframe', iframe },
    handshakeTimeoutMs: 500,
  });
  if (!result.ok) throw new Error(result.reason);
  const connection = result.connection;
  let embedded: ReturnType<typeof startVivariEmbedBridge> | null = null;
  let untrusted: MessageChannel | null = null;
  try {
    const handshake = new URL(connection.handshakeUrl);
    assert.equal(handshake.origin, ORIGIN);
    assert.equal(handshake.pathname, '/embed/');
    assert.match(connection.nonce, /^[0-9a-f]{32}$/);
    assert.equal(handshake.searchParams.get('handshake'), connection.nonce);

    const adapter = createConnectorAdapter();
    embedded = startVivariEmbedBridge({
      window: embedWindow,
      adapter,
      allowedParentOrigins: ['https://host.example'],
      expectedNonce: connection.nonce,
      handshakeTimeoutMs: 500,
    });
    iframe.dispatchLoad();
    await connection.ready;
    assert.equal(iframe.contentWindow.posts.length, 1);
    assert.equal(iframe.contentWindow.posts[0]?.targetOrigin, ORIGIN);
    assert.equal(iframe.contentWindow.posts[0]?.ports.length, 1);

    const applied = await connection.bridge.syncFiles(
      [{ path: 'src/main.ts', content: 'export {};' }],
      ['old.ts'],
    );
    assert.deepEqual(applied, ['src/main.ts', 'old.ts']);
    assert.equal(adapter.files.get('src/main.ts'), 'export {};');
    assert.equal(adapter.files.has('old.ts'), false);
    const command = await connection.bridge.runCommand('echo', ['hello'], 1000);
    assert.equal(command.stdout, 'echo hello');
    assert.equal(command.stderr, '');
    assert.equal(command.exitCode, 0);
    assert.equal(command.truncated, false);
    assert.equal(command.durationMs >= 0, true);

    const transferredPort = iframe.contentWindow.posts[0]?.ports[0];
    if (transferredPort === undefined) throw new Error('transferred port missing');
    let untrustedHello: unknown;
    transferredPort.addEventListener('message', (event) => {
      untrustedHello = event.data;
    });
    transferredPort.start();
    untrusted = new MessageChannel();
    let untrustedPayload: unknown;
    untrusted.port1.addEventListener('message', (event) => {
      untrustedPayload = event.data;
    });
    untrusted.port1.start();
    embedWindow.dispatch({ origin: 'https://attacker.example', data: { nonce: connection.nonce }, ports: [untrusted.port2] });
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    assert.equal(untrustedPayload, undefined);
    assert.equal(untrustedHello, undefined);
  } finally {
    untrusted?.port1.close();
    untrusted?.port2.close();
    embedded?.dispose();
    connection.dispose();
  }
});

test('native iframe connector fails closed for missing, invalid, and mismatched origins', () => {
  const invalidContainer = new ConnectorContainer(new ConnectorEmbedWindow(), ORIGIN);
  const missing = createVivariIframeConnection({
    vivariOrigin: undefined,
    allowedParentOrigin: 'https://host.example',
    parentWindow: { location: { origin: 'https://host.example' } },
    target: { kind: 'container', container: invalidContainer },
  });
  assert.deepEqual(missing, { ok: false, reason: 'origin_missing' });
  assert.deepEqual(invalidContainer.events, []);

  const invalidTarget = new ConnectorIframe(new ConnectorEmbedWindow(), 'https://vivari.example');
  const invalid = createVivariIframeConnection({
    vivariOrigin: 'ftp://vivari.example',
    allowedParentOrigin: 'https://host.example',
    parentWindow: { location: { origin: 'https://host.example' } },
    target: { kind: 'iframe', iframe: invalidTarget },
  });
  assert.deepEqual(invalid, { ok: false, reason: 'origin_invalid' });
  assert.equal(invalidTarget.src, '');
  assert.equal(invalidTarget.loadListeners.size, 0);

  const mismatchedTarget = new ConnectorIframe(new ConnectorEmbedWindow(), 'https://vivari.example');
  mismatchedTarget.src = 'https://elsewhere.example/current';
  const mismatch = createVivariIframeConnection({
    vivariOrigin: ORIGIN,
    allowedParentOrigin: 'https://host.example',
    parentWindow: { location: { origin: 'https://host.example' } },
    target: { kind: 'iframe', iframe: mismatchedTarget },
  });
  assert.deepEqual(mismatch, { ok: false, reason: 'target_origin_mismatch' });
  assert.equal(mismatchedTarget.src, 'https://elsewhere.example/current');
  assert.equal(mismatchedTarget.loadListeners.size, 0);

  const wrongParent = createVivariIframeConnection({
    vivariOrigin: ORIGIN,
    allowedParentOrigin: 'https://host.example',
    parentWindow: { location: { origin: 'https://attacker.example' } },
    target: { kind: 'iframe', iframe: new ConnectorIframe(new ConnectorEmbedWindow(), ORIGIN) },
  });
  assert.deepEqual(wrongParent, { ok: false, reason: 'parent_origin_mismatch' });

  const invalidParent = createVivariIframeConnection({
    vivariOrigin: ORIGIN,
    allowedParentOrigin: 'http://not-loopback.example',
    parentWindow: { location: { origin: 'https://host.example' } },
    target: { kind: 'iframe', iframe: new ConnectorIframe(new ConnectorEmbedWindow(), ORIGIN) },
  });
  assert.deepEqual(invalidParent, { ok: false, reason: 'parent_origin_invalid' });
});

test('native iframe connector creates and releases an iframe through its container adapter', () => {
  const container = new ConnectorContainer(new ConnectorEmbedWindow(), ORIGIN);
  const result = createVivariIframeConnection({
    vivariOrigin: ORIGIN,
    allowedParentOrigin: 'https://host.example',
    parentWindow: { location: { origin: 'https://host.example' } },
    target: { kind: 'container', container },
    handshakeTimeoutMs: 500,
  });
  if (!result.ok) throw new Error(result.reason);
  assert.deepEqual(container.events, ['create', 'append']);
  assert.equal(container.iframe?.src, result.connection.handshakeUrl);
  result.connection.dispose();
  assert.deepEqual(container.events, ['create', 'append', 'remove']);
  assert.equal(container.iframe, null);
});

test('native iframe connector reports nonce mismatch and handshake timeout distinctly', async () => {
  const nonceWindow = new ConnectorEmbedWindow();
  const nonceIframe = new ConnectorIframe(nonceWindow, ORIGIN);
  const nonceResult = createVivariIframeConnection({
    vivariOrigin: ORIGIN,
    allowedParentOrigin: 'https://host.example',
    parentWindow: { location: { origin: 'https://host.example' } },
    target: { kind: 'iframe', iframe: nonceIframe },
    handshakeTimeoutMs: 100,
  });
  if (!nonceResult.ok) throw new Error(nonceResult.reason);
  const wrongNonce = 'b'.repeat(32);
  const nonceBridge = startVivariEmbedBridge({
    window: nonceWindow,
    adapter: createConnectorAdapter(),
    allowedParentOrigins: ['https://host.example'],
    expectedNonce: wrongNonce,
    handshakeTimeoutMs: 100,
  });
  nonceIframe.dispatchLoad();
  await assert.rejects(
    nonceResult.connection.ready,
    (error: unknown) => error instanceof VivariEmbedConnectionError && error.code === 'nonce_mismatch',
  );
  nonceBridge.dispose();
  nonceResult.connection.dispose();

  const timeoutWindow = new ConnectorEmbedWindow();
  const timeoutIframe = new ConnectorIframe(timeoutWindow, 'https://elsewhere.example');
  const timeoutResult = createVivariIframeConnection({
    vivariOrigin: ORIGIN,
    allowedParentOrigin: 'https://host.example',
    parentWindow: { location: { origin: 'https://host.example' } },
    target: { kind: 'iframe', iframe: timeoutIframe },
    handshakeTimeoutMs: 20,
  });
  if (!timeoutResult.ok) throw new Error(timeoutResult.reason);
  timeoutIframe.dispatchLoad();
  await assert.rejects(
    timeoutResult.connection.ready,
    (error: unknown) => error instanceof VivariEmbedConnectionError && error.code === 'handshake_timeout',
  );
  timeoutResult.connection.dispose();
});

test('disposing a native iframe connection closes its port and settles pending requests', async () => {
  const embedWindow = new ConnectorEmbedWindow();
  const iframe = new ConnectorIframe(embedWindow, ORIGIN);
  const result = createVivariIframeConnection({
    vivariOrigin: ORIGIN,
    allowedParentOrigin: 'https://host.example',
    parentWindow: { location: { origin: 'https://host.example' } },
    target: { kind: 'iframe', iframe },
    handshakeTimeoutMs: 500,
  });
  if (!result.ok) throw new Error(result.reason);
  const adapter = createConnectorAdapter({ hangCommand: true });
  const embedded = startVivariEmbedBridge({
    window: embedWindow,
    adapter,
    allowedParentOrigins: ['https://host.example'],
    expectedNonce: result.connection.nonce,
    handshakeTimeoutMs: 500,
  });
  try {
    iframe.dispatchLoad();
    await result.connection.ready;
    const transferredPort = iframe.contentWindow.posts[0]?.ports[0];
    if (transferredPort === undefined) throw new Error('transferred port missing');
    let peerClosed = false;
    transferredPort.addEventListener('close', () => {
      peerClosed = true;
    });
    const pending = result.connection.bridge.runCommand('hang', [], 10_000);
    const pendingResult = pending.then(
      () => 'resolved',
      (error: unknown) => (error instanceof VivariEmbedConnectionError && error.code === 'disposed' ? 'disposed' : 'rejected'),
    );
    result.connection.dispose();
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    assert.equal(peerClosed, true);
    const settled = await Promise.race([
      pendingResult,
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 50)),
    ]);
    assert.equal(settled, 'disposed');
    assert.equal(iframe.loadListeners.size, 0);
  } finally {
    result.connection.bridge.dispose();
    embedded.dispose();
    result.connection.dispose();
  }
});

// ---- panel slots ------------------------------------------------------------------

interface RecordingPanelContext {
  readonly injected: string[];
  effects: Array<() => void>;
}

function makePanelContext(components: { readonly SidebarCell: unknown; readonly MainPanel: unknown }): RecordingPanelContext & Parameters<typeof registerVivariPanelSlots>[0] {
  const injected: string[] = [];
  const effects: Array<() => void> = [];
  return {
    injected,
    effects,
    effect(fn: () => () => void) {
      effects.push(fn);
      fn();
    },
    slots: {
      inject(slotName, factory) {
        injected.push(slotName);
        factory();
        return () => {};
      },
      register() {
        return () => {};
      },
    },
    ...components,
  };
}

test('panel registers only the official sidebar.panellist and main slots', () => {
  const components = { SidebarCell: 'cell', MainPanel: 'panel' };
  const ctx = makePanelContext(components);
  registerVivariPanelSlots(ctx, components);
  assert.deepEqual(ctx.effects.length, 2);
  assert.deepEqual([...ctx.injected].sort(), ['main', 'sidebar.panellist']);
  assert.equal(ctx.injected.some((slot) => slot.startsWith('domon.')), false);
});

test('panel view model degrades to unconfigured and only builds embed URLs when configured', () => {
  assert.deepEqual(buildVivariPanelViewModel(''), { status: 'unconfigured' });
  assert.deepEqual(buildVivariPanelViewModel(undefined), { status: 'unconfigured' });
  assert.deepEqual(buildVivariPanelViewModel('http://10.0.0.5'), { status: 'unconfigured' });
  const configured = buildVivariPanelViewModel('https://vivari.example');
  assert.deepEqual(configured, { status: 'configured', embedOrigin: 'https://vivari.example' });
  assert.equal(buildVivariPanelEmbedUrl('https://vivari.example', NONCE), `https://vivari.example/embed/?handshake=${NONCE}`);
  assert.equal(buildVivariPanelEmbedUrl('', NONCE), null);
});

test('P0-05 & P1-11: BroadcastChannel bridge isolates instances by bridgeInstanceId and omits vivari_run_command by default', async () => {
  const { apply: applyClient } = await import('../src/client.ts');

  const channels = new Map<
    string,
    Set<{
      onmessage: ((ev: unknown) => void) | null;
      listeners: Set<(ev: unknown) => void>;
      addEventListener(type: string, cb: (ev: unknown) => void): void;
    }>
  >();
  class FakeBroadcastChannel {
    readonly name: string;
    onmessage: ((ev: unknown) => void) | null = null;
    readonly listeners = new Set<(ev: unknown) => void>();
    constructor(name: string) {
      this.name = name;
      if (!channels.has(name)) channels.set(name, new Set());
      channels.get(name)!.add(this);
    }
    postMessage(data: unknown): void {
      for (const peer of channels.get(this.name) ?? []) {
        if (peer === this) continue;
        queueMicrotask(() => {
          peer.onmessage?.({ data });
          for (const cb of peer.listeners) cb({ data });
        });
      }
    }
    addEventListener(_type: string, cb: (ev: unknown) => void): void {
      this.listeners.add(cb);
    }
    removeEventListener(_type: string, cb: (ev: unknown) => void): void {
      this.listeners.delete(cb);
    }
    close(): void {
      channels.get(this.name)?.delete(this);
    }
  }

  const prevBc = Reflect.get(globalThis, 'BroadcastChannel');
  const prevDoc = Reflect.get(globalThis, 'document');
  Reflect.set(globalThis, 'BroadcastChannel', FakeBroadcastChannel);
  Reflect.set(globalThis, 'document', undefined);

  const clientCalls: string[] = [];
  const hostToolsA: VivariDshToolDefinition[] = [];
  const hostToolsB: VivariDshToolDefinition[] = [];

  try {
    const disposeHostA = applyHost(
      { tools: { register: (t) => { hostToolsA.push(t); return () => {}; } } },
      { vivariOrigin: ORIGIN, bridgeInstanceId: 'tab-A' },
    );
    const disposeHostB = applyHost(
      { tools: { register: (t) => { hostToolsB.push(t); return () => {}; } } },
      { vivariOrigin: ORIGIN, bridgeInstanceId: 'tab-B' },
    );

    assert.equal(hostToolsA.some((t) => t.name === VIVARI_RUN_COMMAND_TOOL_NAME), false);
    assert.equal(hostToolsA.some((t) => t.name === VIVARI_SYNC_WORKSPACE_TOOL_NAME), true);

    const makeClientCtx = () => ({
      slots: {
        inject: (_s: string, factory: () => () => void) => factory(),
        register: () => () => {},
      },
    });
    const disposeClientA = applyClient(makeClientCtx(), { vivariOrigin: ORIGIN, bridgeInstanceId: 'tab-A' });
    const disposeClientB = applyClient(makeClientCtx(), { vivariOrigin: ORIGIN, bridgeInstanceId: 'tab-B' });

    // Intercept channel for tab-A and tab-B to verify only tab-A receives tab-A's request
    for (const peer of channels.get('aiapp-vivari-bridge-v1:tab-A') ?? []) {
      peer.addEventListener('message', (ev: unknown) => {
        const d = (ev as { data?: { kind?: string; instanceId?: string } }).data;
        if (d?.kind === 'vivari-rpc-req') clientCalls.push(`A:${d.instanceId ?? ''}`);
      });
    }
    for (const peer of channels.get('aiapp-vivari-bridge-v1:tab-B') ?? []) {
      peer.addEventListener('message', (ev: unknown) => {
        const d = (ev as { data?: { kind?: string; instanceId?: string } }).data;
        if (d?.kind === 'vivari-rpc-req') clientCalls.push(`B:${d.instanceId ?? ''}`);
      });
    }

    const [p1, p2] = createLinkedPorts();
    p2.addEventListener('message', (ev) => {
      const msg = ev.data as { kind?: string; id?: string; instanceId?: string };
      if (msg.kind === 'vivari-rpc-req') {
        p2.postMessage({ kind: 'vivari-rpc-res', instanceId: msg.instanceId, id: msg.id, ok: true, result: ['only-port.ts'] });
      }
    });
    const portTools: VivariDshToolDefinition[] = [];
    const disposePortHost = applyHost(
      { tools: { register: (t) => { portTools.push(t); return () => {}; } } },
      { vivariOrigin: ORIGIN, bridgeInstanceId: 'port-1', bridgePort: p1 },
    );
    const syncTool = portTools.find((t) => t.name === VIVARI_SYNC_WORKSPACE_TOOL_NAME)!;
    const syncRes = await syncTool.execute({ files: [{ path: 'only-port.ts', content: 'ok' }], deletePaths: [] });
    assert.deepEqual(syncRes, { ok: true, appliedPaths: ['only-port.ts'] });

    // Trigger hostA syncFiles briefly to confirm channel isolation (no cross-delivery to tab-B)
    const syncA = hostToolsA.find((t) => t.name === VIVARI_SYNC_WORKSPACE_TOOL_NAME)!;
    void syncA.execute({ files: [{ path: 'a.ts', content: '1' }], deletePaths: [] });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(clientCalls.some((c) => c.startsWith('B:')), false);
    assert.equal(clientCalls.includes('A:tab-A'), true);

    disposePortHost();
    disposeClientA();
    disposeClientB();
    disposeHostA();
    disposeHostB();
  } finally {
    Reflect.set(globalThis, 'BroadcastChannel', prevBc);
    Reflect.set(globalThis, 'document', prevDoc);
  }
});

test('host and client pair automatically via dsh-host:<tabId> worker name and __AIAPP_DSH_TAB_INSTANCE_ID__', async () => {
  const channels = new Map<string, Set<FakeBc>>();
  class FakeBc {
    readonly name: string;
    readonly listeners = new Set<(ev: unknown) => void>();
    constructor(name: string) {
      this.name = name;
      let set = channels.get(name);
      if (!set) {
        set = new Set();
        channels.set(name, set);
      }
      set.add(this);
    }
    postMessage(data: unknown): void {
      for (const peer of channels.get(this.name) ?? []) {
        if (peer === this) continue;
        for (const cb of peer.listeners) cb({ data });
      }
    }
    addEventListener(_type: string, cb: (ev: unknown) => void): void {
      this.listeners.add(cb);
    }
    removeEventListener(_type: string, cb: (ev: unknown) => void): void {
      this.listeners.delete(cb);
    }
    close(): void {
      channels.get(this.name)?.delete(this);
    }
  }

  const prevBc = Reflect.get(globalThis, 'BroadcastChannel');
  const prevDoc = Reflect.get(globalThis, 'document');
  const prevName = Object.getOwnPropertyDescriptor(globalThis, 'name');
  const prevTabId = Object.getOwnPropertyDescriptor(globalThis, '__AIAPP_DSH_TAB_INSTANCE_ID__');

  Reflect.set(globalThis, 'BroadcastChannel', FakeBc);
  Reflect.set(globalThis, 'document', undefined);

  const tab1Requests: string[] = [];
  const tab2Requests: string[] = [];

  try {
    Reflect.set(globalThis, 'name', 'dsh-host:tab-1');
    const hostTools1: VivariDshToolDefinition[] = [];
    const disposeHost1 = applyHost(
      { tools: { register: (t) => { hostTools1.push(t); return () => {}; } } },
      { vivariOrigin: ORIGIN },
    );

    Reflect.set(globalThis, 'name', 'dsh-host:tab-2');
    const hostTools2: VivariDshToolDefinition[] = [];
    const disposeHost2 = applyHost(
      { tools: { register: (t) => { hostTools2.push(t); return () => {}; } } },
      { vivariOrigin: ORIGIN },
    );

    const makeClientCtx = () => ({
      slots: {
        inject: (_s: string, factory: () => () => void) => factory(),
        register: () => () => {},
      },
    });

    Reflect.set(globalThis, '__AIAPP_DSH_TAB_INSTANCE_ID__', 'tab-1');
    const disposeClient1 = applyClient(makeClientCtx(), { vivariOrigin: ORIGIN });

    Reflect.set(globalThis, '__AIAPP_DSH_TAB_INSTANCE_ID__', 'tab-2');
    const disposeClient2 = applyClient(makeClientCtx(), { vivariOrigin: ORIGIN });

    for (const peer of channels.get('aiapp-vivari-bridge-v1:tab-1') ?? []) {
      peer.addEventListener('message', (ev: unknown) => {
        const d = (ev as { data?: { kind?: string; instanceId?: string } }).data;
        if (d?.kind === 'vivari-rpc-req') tab1Requests.push(d.instanceId ?? '');
      });
    }
    for (const peer of channels.get('aiapp-vivari-bridge-v1:tab-2') ?? []) {
      peer.addEventListener('message', (ev: unknown) => {
        const d = (ev as { data?: { kind?: string; instanceId?: string } }).data;
        if (d?.kind === 'vivari-rpc-req') tab2Requests.push(d.instanceId ?? '');
      });
    }

    const sync1 = hostTools1.find((t) => t.name === VIVARI_SYNC_WORKSPACE_TOOL_NAME)!;
    void sync1.execute({ files: [{ path: 'hello.html', content: 'hi' }], deletePaths: [] });
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(tab1Requests, ['tab-1']);
    assert.deepEqual(tab2Requests, []);

    disposeClient1();
    disposeClient2();
    disposeHost1();
    disposeHost2();
  } finally {
    Reflect.set(globalThis, 'BroadcastChannel', prevBc);
    Reflect.set(globalThis, 'document', prevDoc);
    if (prevName) {
      Object.defineProperty(globalThis, 'name', prevName);
    } else {
      Reflect.deleteProperty(globalThis, 'name');
    }
    if (prevTabId) {
      Object.defineProperty(globalThis, '__AIAPP_DSH_TAB_INSTANCE_ID__', prevTabId);
    } else {
      Reflect.deleteProperty(globalThis, '__AIAPP_DSH_TAB_INSTANCE_ID__');
    }
  }
});

test('createRemoteVivariBridge enforces redirect:manual, timeout signal, body cancel, and bounded JSON', async () => {
  const seenInits: Array<RequestInit | undefined> = [];
  let cancelledCount = 0;

  const makeStreamResponse = (status: number, bodyText: string, extraHeaders?: Record<string, string>, typeOverride?: string): Response => {
    const encoded = new TextEncoder().encode(bodyText);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded);
        controller.close();
      },
      cancel() {
        cancelledCount += 1;
      },
    });
    const res = new Response(stream, {
      status,
      ...(extraHeaders !== undefined ? { headers: extraHeaders } : {}),
    });
    if (typeOverride !== undefined) {
      Object.defineProperties(res, {
        type: { value: typeOverride, configurable: true },
        status: { value: 0, configurable: true },
      });
    }
    return res;
  };

  const redirectBridge = createRemoteVivariBridge({
    serviceOrigin: ORIGIN,
    bearerToken: 'tok_vivari',
    fetchImpl: async (_input, init) => {
      seenInits.push(init);
      return makeStreamResponse(302, 'redirect', { location: 'https://evil.example/' });
    },
  });
  await assert.rejects(() => redirectBridge.previewStatus(), /redirect blocked/);
  assert.equal(seenInits[0]?.redirect, 'manual');
  assert.equal(seenInits[0]?.signal instanceof AbortSignal, true);
  assert.equal(cancelledCount, 1);

  const opaqueBridge = createRemoteVivariBridge({
    serviceOrigin: ORIGIN,
    bearerToken: 'tok_vivari',
    fetchImpl: async () => makeStreamResponse(200, 'opaque', undefined, 'opaqueredirect'),
  });
  await assert.rejects(() => opaqueBridge.previewStatus(), /redirect blocked/);
  assert.equal(cancelledCount, 2);

  const errorBridge = createRemoteVivariBridge({
    serviceOrigin: ORIGIN,
    bearerToken: 'tok_vivari',
    fetchImpl: async () => makeStreamResponse(502, 'bad gateway'),
  });
  await assert.rejects(() => errorBridge.previewStatus(), /remote service failed \(502\)/);
  assert.equal(cancelledCount, 3);

  const oversizedBridge = createRemoteVivariBridge({
    serviceOrigin: ORIGIN,
    bearerToken: 'tok_vivari',
    fetchImpl: async () => makeStreamResponse(200, '{}', { 'content-length': String(2 * 1024 * 1024) }),
  });
  await assert.rejects(() => oversizedBridge.previewStatus(), /remote service failed \(200\)/);
  assert.equal(cancelledCount, 4);

  const okBridge = createRemoteVivariBridge({
    serviceOrigin: ORIGIN,
    bearerToken: 'tok_vivari',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ ok: true, preview: { state: 'ready', url: `${ORIGIN}/p/1`, message: null } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  const status = await okBridge.previewStatus();
  assert.equal(status.state, 'ready');
  assert.equal(status.url, `${ORIGIN}/p/1`);

  const pollutedBridge = createRemoteVivariBridge({
    serviceOrigin: ORIGIN,
    bearerToken: 'tok_vivari',
    fetchImpl: async () =>
      new Response(
        '{"ok":true,"preview":{"state":"ready","__proto__":{"polluted":true}}}',
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });
  await assert.rejects(() => pollutedBridge.previewStatus(), /remote service failed \(200\)/);
});

// ---- package-level hygiene scans ---------------------------------------------------

function listSourceFiles(): string[] {
  return readdirSync(SRC_DIR).filter((name) => name.endsWith('.ts')).map((name) => join(SRC_DIR, name));
}

test('bundle src carries zero node:* imports and zero hardcoded production origins', () => {
  for (const file of listSourceFiles()) {
    const source = readFileSync(file, 'utf8');
    assert.equal(/from\s+['"]node:/.test(source), false, `${file} imports node:*`);
    assert.equal(/import\(\s*['"]node:/.test(source), false, `${file} dynamic-imports node:*`);
    assert.equal(source.includes('vivari.aiapp'), false, `${file} hardcodes the production origin`);
    assert.equal(source.includes('domon.'), false, `${file} references a private domon slot`);
  }
  assert.equal(listSourceFiles().length >= 6, true, 'expected the six bundle source files');
});

test('bundle sources and tests carry zero forbidden strings', () => {
  const files = [...listSourceFiles(), join(HERE, 'vivari-dsh-bundle.test.ts')];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const forbidden of [['laimon', 'comfy'].join('-'), ['cf', 'gitea'].join('-'), ['ComfyUI', 'frontend'].join('_'), ['', 'home', ''].join('/')]) {
      assert.equal(source.includes(forbidden), false, `${file} contains a forbidden string`);
    }
    for (const banned of [['as', 'any'].join(' '), ['as', 'unknown', 'as'].join(' '), '@ts-' + 'ignore', '@ts-' + 'expect-error']) {
      assert.equal(source.includes(banned), false, `${file} contains ${banned}`);
    }
  }
});

test('bundle locales keep 1:1 en/zh key parity with non-empty values', () => {
  const en = JSON.parse(readFileSync(join(PKG_DIR, 'locale', 'en.json'), 'utf8')) as Record<string, string>;
  const zh = JSON.parse(readFileSync(join(PKG_DIR, 'locale', 'zh.json'), 'utf8')) as Record<string, string>;
  const enKeys = Object.keys(en).sort();
  const zhKeys = Object.keys(zh).sort();
  assert.deepEqual(enKeys, zhKeys);
  assert.ok(enKeys.length > 0);
  for (const key of enKeys) {
    assert.equal(typeof en[key], 'string');
    assert.equal((en[key] ?? '').length > 0, true, `en locale ${key} is empty`);
    assert.equal((zh[key] ?? '').length > 0, true, `zh locale ${key} is empty`);
  }
});

test('all registered vivari tools declare DSH 0.3.0-rc.2 output { schema, render }', () => {
  const registered: VivariDshToolDefinition[] = [];
  registerVivariTools(
    {
      tools: {
        register(tool: VivariDshToolDefinition) {
          registered.push(tool);
          return () => {};
        },
      },
    },
    makeStubBridge(),
  );
  assert.equal(registered.length, 4);
  for (const tool of registered) {
    assert.deepEqual(tool.output.schema, { type: 'object' });
    const rendered = tool.output.render({}, { ok: true, tool: tool.name });
    assert.deepEqual(rendered, [{ type: 'text', text: JSON.stringify({ ok: true, tool: tool.name }) }]);
  }
});

test('registerVivariPanelSlots and applyClient skip sidebar.panellist when showInSidebar is false', () => {
  const registered: Array<{ readonly name: string; readonly key?: string; readonly id?: string }> = [];
  const ctx = {
    effect(fn: () => () => void) {
      fn();
    },
    slots: {
      inject(_slot: 'main' | 'sidebar.panellist', factory: () => () => void) {
        return factory();
      },
      register(descriptor: { readonly name: 'main' | 'sidebar.panellist'; readonly key?: string; readonly id?: string }) {
        registered.push(descriptor);
        return () => {};
      },
    },
  };
  registerVivariPanelSlots(ctx, { SidebarCell: () => null, MainPanel: () => null }, { showInSidebar: false });
  assert.deepEqual(
    registered.map((d) => d.name),
    ['main'],
  );

  const clientRegistered: Array<string> = [];
  const dispose = applyClient(
    {
      slots: {
        inject(_slot: string, factory: () => () => void) {
          return factory();
        },
        register(descriptor: { readonly name: string }) {
          clientRegistered.push(descriptor.name);
          return () => {};
        },
      },
    },
    { vivariOrigin: ORIGIN, showInSidebar: false },
  );
  assert.deepEqual(clientRegistered, ['main']);
  dispose();
});

test('parseVivariOrigin accepts http://*.localhost zone origins and rejects non-loopback http', () => {
  assert.deepEqual(parseVivariOrigin('http://vivari.aiapp.localhost:19809'), {
    ok: true,
    value: 'http://vivari.aiapp.localhost:19809',
  });
  assert.deepEqual(parseVivariOrigin('http://evil.example:19809'), {
    ok: false,
    reason: 'untrusted_origin',
  });
});

test('applyClient registers a main slot MainPanel with accessible section[aria-label] and iframe[title]', () => {
  let mainComponent: (() => { type: string; props: Record<string, unknown> }) | null = null;
  const dispose = applyClient(
    {
      slots: {
        inject(_slot: string, factory: () => () => void) {
          return factory();
        },
        register(descriptor: { readonly name: string }, component: unknown) {
          if (descriptor.name === 'main') {
            mainComponent = component as () => { type: string; props: Record<string, unknown> };
          }
          return () => {};
        },
      },
    },
    { vivariOrigin: ORIGIN, showInSidebar: false },
  );
  try {
    if (mainComponent === null) {
      assert.fail('expected main slot component to register');
    }
    const renderMain: () => { type: string; props: Record<string, unknown> } = mainComponent;
    const mainEl = renderMain();
    assert.equal(mainEl.type, 'section');
    assert.equal(mainEl.props['data-testid'], 'vivari-main-panel');
    assert.equal(mainEl.props['aria-label'], 'Vivari Preview');
    const iframeEl = mainEl.props['children'] as { type: string; props: Record<string, unknown> };
    assert.equal(iframeEl.type, 'iframe');
    assert.equal(iframeEl.props['title'], 'Vivari Sandbox Preview');
  } finally {
    dispose();
  }
});

test('createEmbedRuntimeBridge detaches AbortSignal listeners on completion and bounds invalid runCommand timeoutMs', async () => {
  const [portA, portB] = createLinkedPorts();
  const peer = createEmbedStub(portB, { nonce: NONCE, runDelayMs: 1 });
  const bridge = createEmbedRuntimeBridge(portA, NONCE, { requestTimeoutMs: 2_000 });

  let removedCount = 0;
  const controller = new AbortController();
  const originalRemove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.removeEventListener = ((
    type: 'abort',
    listener: (this: AbortSignal, ev: Event) => unknown,
    options?: boolean | EventListenerOptions,
  ) => {
    if (type === 'abort') removedCount += 1;
    return originalRemove(type, listener, options);
  }) as typeof controller.signal.removeEventListener;

  try {
    await bridge.whenReady();
    const res = await bridge.runCommand('echo', ['ok'], Number.NaN, controller.signal);
    assert.equal(res.exitCode, 0);
    assert.equal(removedCount, 1);
  } finally {
    bridge.dispose();
    peer.stop();
  }
});
