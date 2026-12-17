import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { buildEmbedBridgeScript } from '../src/embed-bridge-script.ts';
import { createEmbedRuntimeBridge } from '../../vivari-dsh-bundle/src/embed-bridge.ts';

test('P0-05: /embed/bridge.js buffers early port transfer, completes handshake, and dispatches requests on MessagePort (ignoring window)', async () => {
  const nonce = '0123456789abcdef0123456789abcdef';
  const parentOrigin = 'https://domon.example.invalid';
  const listeners = new Map<string, Set<(event: unknown) => void>>();

  let resolveConfigFetch!: (value: unknown) => void;
  const configFetchPromise = new Promise((resolve) => {
    resolveConfigFetch = resolve;
  });

  const sandbox: Record<string, unknown> = {
    URL,
    Promise,
    Map,
    Set,
    Error,
    Date,
    Math,
    Object,
    Array,
    String,
    Number,
    location: { href: `https://vivari.example.invalid/embed/?handshake=${nonce}`, origin: 'https://vivari.example.invalid' },
    fetch: async () => ({
      json: () => configFetchPromise,
    }),
    addEventListener(type: string, fn: (event: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
  };
  sandbox['self'] = sandbox;

  runInNewContext(buildEmbedBridgeScript(), sandbox);

  const channel = new MessageChannel();
  const parentBridge = createEmbedRuntimeBridge(channel.port1, nonce, {
    requestTimeoutMs: 2000,
    handshakeTimeoutMs: 2000,
  });

  try {
    // Transfer port2 BEFORE /embed/runtime-config.json resolves
    for (const fn of listeners.get('message') ?? []) {
      fn({ origin: parentOrigin, ports: [channel.port2] });
    }
    const readyPromise = parentBridge.whenReady();

    // Now resolve runtime-config.json
    resolveConfigFetch({ protocol: 'vivari-embed/1', allowedParentOrigins: [parentOrigin] });
    await readyPromise;

    // Direct window.postMessage business request must be ignored (no port message emitted)
    for (const fn of listeners.get('message') ?? []) {
      fn({ origin: parentOrigin, data: { type: 'preview-status', requestId: 'win-1' } });
    }

    // Real MessagePort business operations must succeed end-to-end
    const idleStatus = await parentBridge.previewStatus();
    assert.equal(idleStatus.state, 'idle');

    const synced = await parentBridge.syncFiles([{ path: 'src/app.ts', content: 'export const x = 1;\n' }], []);
    assert.deepEqual(synced, ['src/app.ts']);
    assert.equal((await parentBridge.previewStatus()).state, 'idle');

    const syncedEntry = await parentBridge.syncFiles([{ path: 'index.html', content: '<h1>hi</h1>' }], []);
    assert.deepEqual(syncedEntry, ['index.html']);

    const readyStatus = await parentBridge.previewStatus();
    assert.equal(readyStatus.state, 'ready');

    await assert.rejects(() => parentBridge.runCommand('echo', ['hello'], 1000));

    const logs = await parentBridge.readConsole(10);
    assert.ok(logs.length >= 2);
  } finally {
    parentBridge.dispose();
  }
});
