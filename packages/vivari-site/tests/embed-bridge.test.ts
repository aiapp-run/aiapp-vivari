import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  MAX_SYNC_FILE_BYTES,
  RUN_COMMAND_MAX_OUTPUT_BYTES,
  VIVARI_EMBED_PROTOCOL_VERSION,
  type VivariConsoleEntry,
  type VivariMessagePortLike,
  type VivariPreviewStatus,
  type VivariRunCommandResult,
  type VivariSyncFileEntry,
} from '../../vivari-dsh-bundle/src/protocol.ts';
import { createEmbedRuntimeBridge, type VivariEmbedRuntimeBridge } from '../../vivari-dsh-bundle/src/client.ts';
import {
  RUN_COMMAND_MAX_OUTPUT_BYTES as EMBED_RUN_COMMAND_MAX_OUTPUT_BYTES,
  VIVARI_EMBED_PROTOCOL_VERSION as EMBED_VIVARI_EMBED_PROTOCOL_VERSION,
  isSafeRelativePath,
  parseEmbedReadConsole,
  parseEmbedRunCommand,
  parseEmbedSyncFiles,
  startVivariEmbedBridge,
  type VivariEmbedMessagePortLike,
  type VivariEmbedParentMessageEvent,
  type VivariEmbedRuntimeAdapter,
} from '../src/embed-bridge.ts';

const NONCE = 'ab12cd34'.repeat(4);
const PARENT_ORIGIN = 'https://domon.ai';

interface FakeEmbedWindow {
  dispatch(event: VivariEmbedParentMessageEvent): void;
  listenerCount(): number;
}

function createFakeWindow(): FakeEmbedWindow & VivariEmbedWindowLikeOf {
  const listeners = new Set<(event: VivariEmbedParentMessageEvent) => void>();
  return {
    dispatch(event: VivariEmbedParentMessageEvent): void {
      for (const listener of [...listeners]) listener(event);
    },
    listenerCount(): number {
      return listeners.size;
    },
    addEventListener(type: 'message', listener: (event: VivariEmbedParentMessageEvent) => void): void {
      if (type === 'message') listeners.add(listener);
    },
    removeEventListener(type: 'message', listener: (event: VivariEmbedParentMessageEvent) => void): void {
      if (type === 'message') listeners.delete(listener);
    },
  };
}

type VivariEmbedWindowLikeOf = {
  addEventListener(type: 'message', listener: (event: VivariEmbedParentMessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: VivariEmbedParentMessageEvent) => void): void;
};

interface RunCommandInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly signal: AbortSignal | undefined;
}

interface TestAdapter extends VivariEmbedRuntimeAdapter {
  readonly files: Map<string, string>;
  readonly deletions: string[];
  readonly cancelled: string[];
  readonly commands: readonly RunCommandInvocation[];
  readonly consoleEntries: VivariConsoleEntry[];
  preview: VivariPreviewStatus;
  nextRunBehavior: () => Promise<VivariRunCommandResult>;
  lastSignal(): AbortSignal | undefined;
}

function createTestAdapter(): TestAdapter {
  const files = new Map<string, string>();
  const deletions: string[] = [];
  const cancelled: string[] = [];
  const commands: RunCommandInvocation[] = [];
  const consoleEntries: VivariConsoleEntry[] = [{ level: 'log', text: 'vite ready', atMs: 1 }];
  let lastSignal: AbortSignal | undefined;
  let preview: VivariPreviewStatus = { state: 'idle', url: null, message: null };
  let nextRunBehavior: () => Promise<VivariRunCommandResult> = () =>
    Promise.resolve({ stdout: 'ok', stderr: '', exitCode: 0, truncated: false, durationMs: 1 });
  return {
    files,
    deletions,
    cancelled,
    commands,
    consoleEntries,
    get preview() {
      return preview;
    },
    set preview(value: VivariPreviewStatus) {
      preview = value;
    },
    get nextRunBehavior() {
      return nextRunBehavior;
    },
    set nextRunBehavior(value: () => Promise<VivariRunCommandResult>) {
      nextRunBehavior = value;
    },
    lastSignal(): AbortSignal | undefined {
      return lastSignal;
    },
    async syncFiles(synced: readonly VivariSyncFileEntry[], deletePaths: readonly string[]): Promise<readonly string[]> {
      for (const entry of synced) files.set(entry.path, entry.content);
      for (const path of deletePaths) {
        files.delete(path);
        deletions.push(path);
      }
      return [...synced.map((entry) => entry.path), ...deletePaths];
    },
    async runCommand(command: string, args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<VivariRunCommandResult> {
      lastSignal = signal;
      commands.push({ command, args, timeoutMs, signal });
      return nextRunBehavior();
    },
    async cancelCommand(requestId: string): Promise<void> {
      cancelled.push(requestId);
    },
    async previewStatus(): Promise<VivariPreviewStatus> {
      return preview;
    },
    async readConsole(limit: number): Promise<readonly VivariConsoleEntry[]> {
      return consoleEntries.slice(0, limit);
    },
  };
}

function asClientPort(port: MessagePort): VivariMessagePortLike {
  return port;
}

interface ParentPeer {
  readonly client: VivariEmbedRuntimeBridge;
  readonly messages: unknown[];
  readonly port: MessagePort;
  readonly clientPort: MessagePort;
  close(): void;
}

/** Wires the real DSH bundle client to the given embed window through a
 * native MessageChannel, exactly like a DSH host page would. */
function attachParentPeer(window: VivariEmbedWindowLikeOf, nonce: string, options: { requestTimeoutMs?: number; handshakeTimeoutMs?: number } = {}): { channel: MessageChannel; peer: ParentPeer } {
  const channel = new MessageChannel();
  channel.port1.unref();
  channel.port2.unref();
  const messages: unknown[] = [];
  channel.port1.addEventListener('message', (event: { readonly data: unknown }) => {
    messages.push(event.data);
  });
  channel.port1.start();
  const client = createEmbedRuntimeBridge(asClientPort(channel.port2), nonce, options);
  channel.port2.start();
  void client.whenReady().catch(() => undefined);
  return {
    channel,
    peer: {
      client,
      messages,
      port: channel.port1,
      clientPort: channel.port2,
      close(): void {
        client.dispose();
        channel.port1.close();
        channel.port2.close();
      },
    },
  };
}

function isHelloLike(entry: unknown): boolean {
  return typeof entry === 'object' && entry !== null && !Array.isArray(entry) && Reflect.get(entry, 'type') === 'hello';
}

async function until(condition: () => boolean, message = 'condition not met in time'): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolveTick) => setTimeout(resolveTick, 5));
  }
}

describe('embed-bridge wire parity with the DSH bundle', () => {
  it('declares the identical protocol version and command output bound', () => {
    assert.equal(EMBED_VIVARI_EMBED_PROTOCOL_VERSION, VIVARI_EMBED_PROTOCOL_VERSION);
    assert.equal(EMBED_RUN_COMMAND_MAX_OUTPUT_BYTES, RUN_COMMAND_MAX_OUTPUT_BYTES);
    assert.equal(EMBED_RUN_COMMAND_MAX_OUTPUT_BYTES, 64 * 1024);
  });

  it('parses host requests with the same accept/reject table as the bundle boundary', () => {
    assert.deepEqual(
      parseEmbedSyncFiles({ type: 'sync-files', requestId: 'sync-0', files: [{ path: 'a.txt', content: 'hi' }], deletePaths: [] }).ok,
      true,
    );
    assert.equal(parseEmbedSyncFiles({ type: 'sync-files', requestId: 'sync-0', files: [{ path: '../evil', content: 'hi' }], deletePaths: [] }).ok, false);
    assert.equal(
      parseEmbedSyncFiles({ type: 'sync-files', requestId: 'sync-0', files: [{ path: 'a.txt', content: 'x'.repeat(MAX_SYNC_FILE_BYTES + 1) }], deletePaths: [] }).ok,
      false,
    );
    assert.equal(
      parseEmbedSyncFiles({ type: 'sync-files', requestId: 'sync-0', files: [], deletePaths: [], extra: 1 }).ok,
      false,
    );
    assert.equal(
      parseEmbedSyncFiles({ type: 'sync-files', requestId: 'sync-0', files: [], deletePaths: ['a.txt', 'a.txt'] }).ok,
      false,
    );
    assert.equal(parseEmbedRunCommand({ type: 'run-command', requestId: 'run-0', command: 'npm', args: ['run', 'build'], timeoutMs: 1000 }).ok, true);
    assert.equal(parseEmbedRunCommand({ type: 'run-command', requestId: 'run-0', command: 'npm', args: ['run', 'build'], timeoutMs: 999 }).ok, false);
    assert.equal(parseEmbedRunCommand({ type: 'run-command', requestId: 'run-0', command: 'npm', args: ['run', 'build'], timeoutMs: 1000, extra: 1 }).ok, false);
    assert.equal(isSafeRelativePath('src/main.ts'), true);
    assert.equal(isSafeRelativePath('.env'), false);
  });
});

describe('end-to-end vivari-embed/1 round trip (real bundle client over native MessageChannel)', () => {
  it('completes the handshake and syncs files plus deletes end to end', async () => {
    const adapter = createTestAdapter();
    const window = createFakeWindow();
    const bridge = startVivariEmbedBridge({
      window,
      adapter,
      allowedParentOrigins: [PARENT_ORIGIN],
      expectedNonce: NONCE,
      handshakeTimeoutMs: 2000,
    });
    const { peer } = attachParentPeer(window, NONCE, { handshakeTimeoutMs: 2000 });
    window.dispatch({ origin: PARENT_ORIGIN, data: { type: 'vivari-connect', nonce: NONCE }, ports: [peer.port] });
    await peer.client.whenReady();
    const applied = await peer.client.syncFiles(
      [
        { path: 'src/main.ts', content: 'console.log(1)' },
        { path: 'index.html', content: '<p>hi</p>' },
      ],
      ['stale.js'],
    );
    assert.deepEqual(applied, ['src/main.ts', 'index.html', 'stale.js']);
    assert.equal(adapter.files.get('src/main.ts'), 'console.log(1)');
    assert.equal(adapter.files.has('stale.js'), false);
    assert.deepEqual(adapter.deletions, ['stale.js']);
    await bridge.whenReady();
    peer.close();
    bridge.dispose();
  });

  it('runs commands and enforces the 64 KiB output cap with the truncated marker', async () => {
    const adapter = createTestAdapter();
    const window = createFakeWindow();
    const bridge = startVivariEmbedBridge({
      window,
      adapter,
      allowedParentOrigins: [PARENT_ORIGIN],
      expectedNonce: NONCE,
      handshakeTimeoutMs: 2000,
    });
    const { peer } = attachParentPeer(window, NONCE, { handshakeTimeoutMs: 2000 });
    window.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [peer.port] });
    await peer.client.whenReady();
    adapter.nextRunBehavior = () =>
      Promise.resolve({
        stdout: 'o'.repeat(RUN_COMMAND_MAX_OUTPUT_BYTES + 500),
        stderr: 'e'.repeat(RUN_COMMAND_MAX_OUTPUT_BYTES + 1),
        exitCode: 0,
        truncated: false,
        durationMs: 5,
      });
    const result = await peer.client.runCommand('npm', ['run', 'build'], 5000);
    assert.equal(result.stdout.length, RUN_COMMAND_MAX_OUTPUT_BYTES);
    assert.equal(result.stderr.length, RUN_COMMAND_MAX_OUTPUT_BYTES);
    assert.equal(result.truncated, true);
    assert.equal(result.exitCode, 0);
    adapter.nextRunBehavior = () => Promise.resolve({ stdout: 'done', stderr: '', exitCode: 0, truncated: false, durationMs: 1 });
    const clean = await peer.client.runCommand('echo', ['done'], 5000);
    assert.equal(clean.truncated, false);
    assert.equal(clean.stdout, 'done');
    assert.equal(adapter.commands.length, 2);
    peer.close();
    bridge.dispose();
  });

  it('returns the synthesized timeout result and cancels the adapter at the command timeout', async () => {
    const adapter = createTestAdapter();
    const window = createFakeWindow();
    const bridge = startVivariEmbedBridge({
      window,
      adapter,
      allowedParentOrigins: [PARENT_ORIGIN],
      expectedNonce: NONCE,
      handshakeTimeoutMs: 2000,
    });
    const { peer } = attachParentPeer(window, NONCE, { handshakeTimeoutMs: 2000 });
    window.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [peer.port] });
    await peer.client.whenReady();
    const late: { release?: (result: VivariRunCommandResult) => void } = {};
    adapter.nextRunBehavior = () =>
      new Promise<VivariRunCommandResult>((resolve) => {
        late.release = resolve;
      });
    const result = await peer.client.runCommand('sleep', ['forever'], 1000);
    assert.equal(result.exitCode, null);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'vivari_runtime: command timed out');
    assert.equal(result.truncated, false);
    assert.ok(result.durationMs >= 990);
    assert.equal(adapter.lastSignal()?.aborted, true);
    await until(() => adapter.cancelled.length === 1, 'adapter cancelCommand was not invoked');
    assert.match(adapter.cancelled[0] ?? '', /^run-/);
    late.release?.({ stdout: 'late', stderr: '', exitCode: 0, truncated: false, durationMs: 5_000 });
    peer.close();
    bridge.dispose();
  });

  it('redacts adapter failures to the generic marker and passes vivari_runtime errors through', async () => {
    const adapter = createTestAdapter();
    const window = createFakeWindow();
    const bridge = startVivariEmbedBridge({
      window,
      adapter,
      allowedParentOrigins: [PARENT_ORIGIN],
      expectedNonce: NONCE,
      handshakeTimeoutMs: 2000,
    });
    const { peer } = attachParentPeer(window, NONCE, { handshakeTimeoutMs: 2000 });
    window.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [peer.port] });
    await peer.client.whenReady();
    adapter.nextRunBehavior = () => Promise.reject(new Error('secret ENOENT /tmp/workspace/dir file'));
    await assert.rejects(peer.client.runCommand('npm', ['x'], 5000), /vivari_embed: operation_failed/);
    adapter.nextRunBehavior = () => Promise.reject(new Error('vivari_runtime: workspace_locked'));
    await assert.rejects(peer.client.runCommand('npm', ['x'], 5000), /vivari_embed: vivari_runtime: workspace_locked/);
    peer.close();
    bridge.dispose();
  });

  it('cancels in-flight commands when the parent aborts', async () => {
    const adapter = createTestAdapter();
    const window = createFakeWindow();
    const bridge = startVivariEmbedBridge({
      window,
      adapter,
      allowedParentOrigins: [PARENT_ORIGIN],
      expectedNonce: NONCE,
      handshakeTimeoutMs: 2000,
    });
    const { peer } = attachParentPeer(window, NONCE, { handshakeTimeoutMs: 2000 });
    window.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [peer.port] });
    await peer.client.whenReady();
    const late: { release?: (result: VivariRunCommandResult) => void } = {};
    adapter.nextRunBehavior = () =>
      new Promise<VivariRunCommandResult>((resolve) => {
        late.release = resolve;
      });
    const controller = new AbortController();
    const pending = peer.client.runCommand('sleep', ['x'], 30_000, controller.signal);
    await until(() => adapter.commands.length === 1, 'command did not reach the adapter');
    controller.abort();
    await assert.rejects(pending, /vivari_embed: cancelled/);
    await until(() => adapter.cancelled.length === 1, 'adapter cancelCommand was not invoked');
    assert.equal(adapter.lastSignal()?.aborted, true);
    late.release?.({ stdout: 'late', stderr: '', exitCode: 0, truncated: false, durationMs: 5_000 });
    peer.close();
    bridge.dispose();
  });

  it('reads console entries and preview status end to end', async () => {
    const adapter = createTestAdapter();
    const window = createFakeWindow();
    const bridge = startVivariEmbedBridge({
      window,
      adapter,
      allowedParentOrigins: [PARENT_ORIGIN],
      expectedNonce: NONCE,
      handshakeTimeoutMs: 2000,
    });
    const { peer } = attachParentPeer(window, NONCE, { handshakeTimeoutMs: 2000 });
    window.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [peer.port] });
    await peer.client.whenReady();
    adapter.preview = { state: 'ready', url: 'http://127.0.0.1:5173/', message: null };
    const status = await peer.client.previewStatus();
    assert.deepEqual(status, { state: 'ready', url: 'http://127.0.0.1:5173/', message: null });
    const entries = await peer.client.readConsole(1);
    assert.deepEqual(entries, [{ level: 'log', text: 'vite ready', atMs: 1 }]);
    peer.close();
    bridge.dispose();
  });

  it('refuses untrusted parent origins fail-closed without any nonce feedback', async () => {
    const adapter = createTestAdapter();
    const window = createFakeWindow();
    const bridge = startVivariEmbedBridge({
      window,
      adapter,
      allowedParentOrigins: [PARENT_ORIGIN],
      expectedNonce: NONCE,
      handshakeTimeoutMs: 2000,
    });
    const { channel, peer } = attachParentPeer(window, NONCE, { handshakeTimeoutMs: 500 });
    const helloSeen: unknown[] = [];
    peer.clientPort.addEventListener('message', (event: { readonly data: unknown }) => {
      helloSeen.push(event.data);
    });
    channel.port1.start();
    peer.clientPort.start();
    window.dispatch({ origin: 'https://evil.example', data: { type: 'vivari-connect', nonce: NONCE }, ports: [channel.port1] });
    await new Promise((resolveTick) => setTimeout(resolveTick, 150));
    assert.deepEqual(helloSeen, []);
    await assert.rejects(peer.client.whenReady());
    const retry = new MessageChannel();
    retry.port1.unref();
    retry.port2.unref();
    const retrySeen: unknown[] = [];
    retry.port2.addEventListener('message', (event: { readonly data: unknown }) => {
      retrySeen.push(event.data);
    });
    retry.port2.start();
    const retryClient = createEmbedRuntimeBridge(retry.port2, NONCE, { handshakeTimeoutMs: 2000 });
    retry.port2.start();
    window.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [retry.port1] });
    await until(() => retrySeen.some((entry) => isHelloLike(entry)), 'trusted parent never received the hello');
    assert.deepEqual(helloSeen, [], 'the untrusted attempt must stay nonce-silent');
    const retryBridge = peer;
    const applied = await retryClient.syncFiles([{ path: 'a.txt', content: 'a' }], []);
    assert.deepEqual(applied, ['a.txt']);
    peer.close();
    retryClient.dispose();
    retry.port1.close();
    retry.port2.close();
    bridge.dispose();
    void retryBridge;
  });

  it('refuses every parent when the allowlist is empty', async () => {
    const adapter = createTestAdapter();
    const window = createFakeWindow();
    const bridge = startVivariEmbedBridge({
      window,
      adapter,
      allowedParentOrigins: [],
      expectedNonce: NONCE,
      handshakeTimeoutMs: 300,
    });
    const { channel, peer } = attachParentPeer(window, NONCE, { handshakeTimeoutMs: 5000 });
    const helloSeen: unknown[] = [];
    channel.port1.addEventListener('message', (event: { readonly data: unknown }) => {
      helloSeen.push(event.data);
    });
    channel.port1.start();
    window.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [channel.port1] });
    await new Promise((resolveTick) => setTimeout(resolveTick, 150));
    assert.deepEqual(helloSeen, []);
    await assert.rejects(peer.client.whenReady());
    await assert.rejects(bridge.whenReady());
    peer.close();
    bridge.dispose();
  });

  it('fails closed on a nonce mismatch with the real client and times the bridge out', async () => {
    const adapter = createTestAdapter();
    const window = createFakeWindow();
    const bridge = startVivariEmbedBridge({
      window,
      adapter,
      allowedParentOrigins: [PARENT_ORIGIN],
      expectedNonce: NONCE,
      handshakeTimeoutMs: 500,
    });
    const otherNonce = 'ff'.repeat(16);
    const { peer } = attachParentPeer(window, otherNonce, { handshakeTimeoutMs: 5000 });
    window.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [peer.port] });
    await assert.rejects(peer.client.whenReady(), /runtime_not_connected/);
    await new Promise((resolveTick) => setTimeout(resolveTick, 150));
    peer.close();
    await assert.rejects(bridge.whenReady(), /handshake timed out/);
    bridge.dispose();
  });

  it('answers malformed host requests with redacted protocol error envelopes', async () => {
    const adapter = createTestAdapter();
    const window = createFakeWindow();
    const bridge = startVivariEmbedBridge({
      window,
      adapter,
      allowedParentOrigins: [PARENT_ORIGIN],
      expectedNonce: NONCE,
      handshakeTimeoutMs: 2000,
    });
    const { peer } = attachParentPeer(window, NONCE, { handshakeTimeoutMs: 2000 });
    window.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [peer.port] });
    await peer.client.whenReady();
    await assert.rejects(
      peer.client.syncFiles([{ path: '../escape.txt', content: 'x' }], []),
      /vivari_embed: unsafe_path/,
    );
    await assert.rejects(
      peer.client.syncFiles([{ path: 'big.txt', content: 'x'.repeat(MAX_SYNC_FILE_BYTES + 1) }], []),
      /vivari_embed: oversized_content/,
    );
    await assert.rejects(
      peer.client.runCommand('./invisible', [], 5000),
      /vivari_embed: unsafe_command/,
    );
    await assert.rejects(
      peer.client.readConsole(501),
      /vivari_embed: invalid_limit/,
    );
    assert.equal(adapter.commands.length, 0);
    assert.equal(adapter.files.size, 0);
    peer.close();
    bridge.dispose();
  });

  it('dispose closes the port, aborts in-flight commands, and settles every pending side', async () => {
    const adapter = createTestAdapter();
    const window = createFakeWindow();
    const bridge = startVivariEmbedBridge({
      window,
      adapter,
      allowedParentOrigins: [PARENT_ORIGIN],
      expectedNonce: NONCE,
      handshakeTimeoutMs: 2000,
    });
    const { peer } = attachParentPeer(window, NONCE, { handshakeTimeoutMs: 2000 });
    window.dispatch({ origin: PARENT_ORIGIN, data: {}, ports: [peer.port] });
    await peer.client.whenReady();
    const late: { release?: (result: VivariRunCommandResult) => void } = {};
    adapter.nextRunBehavior = () =>
      new Promise<VivariRunCommandResult>((resolve) => {
        late.release = resolve;
      });
    const pending = peer.client.runCommand('sleep', ['x'], 30_000);
    await until(() => adapter.commands.length === 1, 'command did not reach the adapter');
    bridge.dispose();
    bridge.dispose();
    await until(() => adapter.cancelled.length === 1, 'dispose did not cancel the in-flight command');
    assert.equal(adapter.lastSignal()?.aborted, true);
    peer.close();
    await assert.rejects(pending, /runtime_not_connected/);
    await assert.rejects(peer.client.syncFiles([{ path: 'a.txt', content: 'a' }], []), /runtime_not_connected/);
    await bridge.whenReady();
    late.release?.({ stdout: 'late', stderr: '', exitCode: 0, truncated: false, durationMs: 5_000 });
  });
});

describe('embed-bridge static hygiene', () => {
  it('keeps the embed bridge free of node:* imports', () => {
    const source = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'embed-bridge.ts'),
      'utf8',
    );
    assert.equal(/from\s+['"]node:/i.test(source), false);
    assert.equal(/import\s*\(\s*['"]node:/i.test(source), false);
    assert.equal(/require\s*\(\s*['"]node:/i.test(source), false);
  });

  it('P2-07: lexical module rewriter resolves tight ESM syntax and preserves string/comment literals', async () => {
    const { buildEmbedBridgeScript } = await import('../src/embed-bridge-script.ts');
    const script = buildEmbedBridgeScript();
    const fnMatch = /function bundleModuleScript\([\s\S]*?\n    function readHtmlAttr/.exec(script);
    assert.ok(fnMatch !== null, 'bundleModuleScript should exist in embed-bridge-script');
    const body = fnMatch[0].replace(/\n    function readHtmlAttr$/, '');
    const resolveFn = `
      function resolveRelativeAsset(basePath, ref, fileMap) {
        if (ref === './x.js' && fileMap.has('x.js')) return 'x.js';
        return null;
      }
    `;
    const runBundler = new Function('jsText', 'fileMap', `${resolveFn}\n${body}\nreturn bundleModuleScript(jsText, 'main.js', fileMap, new Set(['main.js']), new Map());`);
    const fileMap = new Map<string, string>([
      ['main.js', [
        "import{ x }from'./x.js'",
        'const help = "import(\'./x.js\')";',
        "// import './x.js'",
        "const dyn = () => import('./x.js');",
        "const dynOpts = () => import('./x.js', { with: { type: 'javascript' } });",
      ].join('\n')],
      ['x.js', 'export const x = 42;'],
    ]);
    const bundled = runBundler(fileMap.get('main.js'), fileMap) as string;
    assert.equal(bundled.includes('import{ x }from\'data:text/javascript;charset=utf-8,'), true);
    assert.equal(bundled.includes('const help = "import(\'./x.js\')";'), true);
    assert.equal(bundled.includes("// import './x.js'"), true);
    assert.equal(bundled.includes('import(\'data:text/javascript;charset=utf-8,'), true);
    assert.equal(bundled.includes("{ with: { type: 'javascript' } }"), true);
    assert.equal(bundled.includes("import('./x.js',"), false);
  });
});
