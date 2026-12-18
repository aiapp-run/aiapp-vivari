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

test('embed-bridge-script memoizes diamond ES modules, diagnoses cycles, and rewrites static dynamic import()', async () => {
  const nonce = '0123456789abcdef0123456789abcdef';
  const parentOrigin = 'https://parent.example';
  const mockIframe: { srcdoc: string; style: Record<string, string>; remove: () => void; setAttribute: () => void } = {
    srcdoc: '',
    style: {},
    remove() {},
    setAttribute() {},
  };
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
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
    RegExp,
    encodeURIComponent,
    location: { href: `https://vivari.example/embed/?handshake=${nonce}`, origin: 'https://vivari.example' },
    document: {
      body: { appendChild() {}, innerHTML: '' },
      documentElement: { style: {} },
      createElement(tag: string) {
        if (tag === 'iframe') return mockIframe;
        return { style: {}, setAttribute() {}, appendChild() {}, remove() {} };
      },
      querySelector() {
        return null;
      },
    },
    fetch: async () => ({
      json: async () => ({ protocol: 'vivari-embed/1', allowedParentOrigins: [parentOrigin] }),
    }),
    addEventListener(type: string, fn: (ev: unknown) => void) {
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
    const readyPromise = parentBridge.whenReady();
    for (const fn of listeners.get('message') ?? []) {
      fn({
        origin: parentOrigin,
        ports: [channel.port2],
      });
    }
    await readyPromise;

    // 1. Diamond + dynamic import()
    await parentBridge.syncFiles(
      [
        { path: 'index.html', content: '<script type="module" src="./main.js"></script>' },
        { path: 'main.js', content: "import './a.js';\nimport './b.js';\nconst lazy = import('./lazy.js');\n" },
        { path: 'a.js', content: "import './shared.js';\nexport const a = 1;" },
        { path: 'b.js', content: "import './shared.js';\nexport const b = 2;" },
        { path: 'shared.js', content: 'export const shared = 42;' },
        { path: 'lazy.js', content: 'export const lazy = 99;' },
      ],
      [],
    );
    const sharedUrl = 'data:text/javascript;charset=utf-8,' + encodeURIComponent('export const shared = 42;').replace(/'/g, '%27');
    const lazyUrl = 'data:text/javascript;charset=utf-8,' + encodeURIComponent('export const lazy = 99;').replace(/'/g, '%27');
    assert.ok(mockIframe.srcdoc.includes(encodeURIComponent(sharedUrl)));
    assert.ok(mockIframe.srcdoc.includes(`import('${lazyUrl}')`));

    // 2. Circular ES module import produces explicit diagnostic
    await parentBridge.syncFiles(
      [
        { path: 'index.html', content: '<script type="module" src="./cycA.js"></script>' },
        { path: 'cycA.js', content: "import './cycB.js';" },
        { path: 'cycB.js', content: "import './cycA.js';" },
      ],
      [],
    );
    assert.ok(mockIframe.srcdoc.includes(encodeURIComponent(encodeURIComponent('Circular ES module import in Vivari preview'))));
  } finally {
    parentBridge.dispose();
  }
});
