import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { describe, it } from 'node:test';
import { handleVivariSiteRequest } from '../src/worker.ts';
import { launchPreview } from '../src/preview-launcher.ts';

const ORIGIN = 'https://vivari.aiapp.run';

interface FakeFrame {
  src: string;
  title: string;
  loading: 'eager' | 'lazy';
  removed: boolean;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolveValue: (value: T) => void = () => undefined;
  let rejectValue: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveValue = resolve;
    rejectValue = reject;
  });
  return {
    promise,
    resolve(value) {
      resolveValue(value);
    },
    reject(reason) {
      rejectValue(reason);
    },
  };
}

function fakeLauncherEnvironment() {
  const stateListeners = new Set<() => void>();
  const worker = {
    state: 'installing',
    addEventListener(_type: 'statechange', listener: () => void) {
      stateListeners.add(listener);
    },
    removeEventListener(_type: 'statechange', listener: () => void) {
      stateListeners.delete(listener);
    },
  };
  const registration = { active: worker };
  const ready = deferred<typeof registration>();
  const registrations: Array<{ script: string; options: { scope: string } }> = [];
  const serviceWorker = {
    ready: ready.promise,
    register(script: string, options: { scope: string }) {
      registrations.push({ script, options });
      return Promise.resolve(registration);
    },
  };
  const frame: FakeFrame = { src: '', title: '', loading: 'eager', removed: false };
  const mounted: FakeFrame[] = [];
  let created = 0;
  function changeWorkerState(state: string) {
    worker.state = state;
    for (const listener of stateListeners) listener();
  }
  return {
    options: {
      binding: { port: 5173, kernelToken: 'kernel-token-a' },
      origin: ORIGIN,
      secureContext: true,
      serviceWorker,
      createIframe() {
        created += 1;
        return frame;
      },
      mountIframe(value: FakeFrame) {
        mounted.push(value);
      },
      removeIframe(value: FakeFrame) {
        value.removed = true;
      },
    },
    ready,
    registrations,
    frame,
    mounted,
    stateListeners,
    activate() {
      changeWorkerState('activated');
      ready.resolve(registration);
    },
    failActivation() {
      changeWorkerState('redundant');
      ready.resolve(registration);
    },
    get created() {
      return created;
    },
  };
}

describe('Vivari preview launcher', () => {
  it('registers only at root, then mounts the bootstrap iframe after an active worker is ready', async () => {
    const env = fakeLauncherEnvironment();
    const handle = launchPreview(env.options);

    assert.deepEqual(handle.status, { kind: 'registering' });
    assert.deepEqual(env.registrations, [{ script: '/sw.js', options: { scope: '/' } }]);
    assert.equal(env.created, 0);
    assert.deepEqual(env.mounted, []);

    env.activate();
    const finalState = await handle.settled;
    assert.equal(finalState.kind, 'ready');
    if (finalState.kind !== 'ready') return;
    assert.equal(env.created, 1);
    assert.deepEqual(env.mounted, [env.frame]);
    const iframeUrl = new URL(finalState.iframe.src);
    assert.equal(iframeUrl.origin, ORIGIN);
    assert.equal(iframeUrl.pathname, '/', 'the project is served at this origin root without a base prefix');
    assert.equal(iframeUrl.searchParams.get('__vv_port'), '5173');
    assert.equal(iframeUrl.searchParams.get('__vv_kernel'), 'kernel-token-a');
    assert.equal(finalState.iframe.title, 'Vivari project preview');
    handle.dispose();
    handle.dispose();
    assert.equal(env.frame.removed, true);
    assert.equal(handle.status.kind, 'unavailable');
  });

  it('returns readable unavailable states without registering when runtime binding or browser support is missing', async () => {
    const noBinding = fakeLauncherEnvironment();
    const bindingHandle = launchPreview({ ...noBinding.options, binding: null });
    const bindingState = await bindingHandle.settled;
    assert.equal(bindingState.kind, 'unavailable');
    if (bindingState.kind === 'unavailable') assert.match(bindingState.reason, /runtime binding/i);
    assert.deepEqual(noBinding.registrations, []);

    const insecure = fakeLauncherEnvironment();
    const insecureHandle = launchPreview({ ...insecure.options, secureContext: false });
    const insecureState = await insecureHandle.settled;
    assert.equal(insecureState.kind, 'unavailable');
    if (insecureState.kind === 'unavailable') assert.match(insecureState.reason, /secure/i);
    assert.deepEqual(insecure.registrations, []);

    const unsupported = fakeLauncherEnvironment();
    const unsupportedHandle = launchPreview({ ...unsupported.options, serviceWorker: null });
    const unsupportedState = await unsupportedHandle.settled;
    assert.equal(unsupportedState.kind, 'unavailable');
    if (unsupportedState.kind === 'unavailable') assert.match(unsupportedState.reason, /service worker/i);
    assert.deepEqual(unsupported.registrations, []);
  });

  it('converts registration and activation errors into settled failed states', async () => {
    const registrationFailure = fakeLauncherEnvironment();
    const failedRegistration = launchPreview({
      ...registrationFailure.options,
      serviceWorker: {
        ready: registrationFailure.ready.promise,
        register: async () => {
          throw new Error('registration denied');
        },
      },
    });
    const registrationState = await failedRegistration.settled;
    assert.equal(registrationState.kind, 'failed');
    assert.match(registrationState.reason, /registration/i);
    assert.deepEqual(registrationFailure.mounted, []);

    const activationFailure = fakeLauncherEnvironment();
    const failedActivation = launchPreview(activationFailure.options);
    activationFailure.failActivation();
    const activationState = await failedActivation.settled;
    assert.equal(activationState.kind, 'failed');
    if (activationState.kind === 'failed') assert.match(activationState.reason, /activation|active/i);
    assert.deepEqual(activationFailure.mounted, []);
  });

  it('serves the external launcher from the static-readable standalone shell', async () => {
    const shellResponse = handleVivariSiteRequest(new Request(`${ORIGIN}/`), {});
    const shell = await shellResponse.text();
    assert.match(shell, /<script type="module" src="\/preview-launcher\.js"><\/script>/);
    assert.match(shell, /data-vivari-preview-status/);
    assert.match(shell, /runtime binding/i);
    assert.equal(/<script(?![^>]*src=)/i.test(shell), false);
    assert.equal(/\son\w+\s*=/i.test(shell), false);

    const launcherResponse = handleVivariSiteRequest(new Request(`${ORIGIN}/preview-launcher.js`), {});
    assert.equal(launcherResponse.status, 200);
    assert.equal(launcherResponse.headers.get('content-type'), 'text/javascript; charset=utf-8');
    assert.equal(launcherResponse.headers.get('cache-control'), 'no-store');
    const launcherScript = await launcherResponse.text();
    assert.match(launcherScript, /vivariPreview/);
    const statusElement = { textContent: '' };
    const frameTarget = { replaceChildren() {} };
    const pageSandbox = {
      location: { origin: ORIGIN },
      navigator: { serviceWorker: null },
      document: {
        querySelector(selector: string) {
          if (selector === '[data-vivari-preview-status]') return statusElement;
          if (selector === '[data-vivari-preview-frame]') return frameTarget;
          return null;
        },
      },
    };
    runInNewContext(launcherScript, pageSandbox);
    assert.match(statusElement.textContent, /runtime binding/i);
    assert.equal(runInNewContext('typeof globalThis.vivariPreview.start', pageSandbox), 'function');

    const zhStatus = { textContent: '' };
    const zhSandbox = {
      location: { origin: ORIGIN },
      navigator: { serviceWorker: null },
      document: {
        documentElement: { lang: 'zh-CN' },
        querySelector(selector: string) {
          if (selector === '[data-vivari-preview-status]') return zhStatus;
          if (selector === '[data-vivari-preview-frame]') return frameTarget;
          return null;
        },
      },
    };
    runInNewContext(launcherScript, zhSandbox);
    assert.equal(zhStatus.textContent, '预览尚未就绪：运行时绑定不可用。');
  });

  it('drives the generated launcher script end to end through vivariPreview.start', async () => {
    const launcherResponse = handleVivariSiteRequest(new Request(`${ORIGIN}/preview-launcher.js`), {});
    const launcherScript = await launcherResponse.text();
    const statusElement = { textContent: '' };
    const mounted: Array<{ src: string; title: string; loading: string }> = [];
    const registrations: Array<{ url: string; options: { scope: string } }> = [];
    let resolveReady!: (registration: unknown) => void;
    const ready = new Promise<unknown>((resolve) => { resolveReady = resolve; });
    const registration = { active: { state: 'activated' } };
    const frameTarget = { replaceChildren(frame: { src: string; title: string; loading: string }) { mounted.push(frame); } };
    const pageSandbox: Record<string, unknown> = {
      location: { origin: ORIGIN },
      isSecureContext: true,
      navigator: {
        serviceWorker: {
          register(url: string, options: { scope: string }) { registrations.push({ url, options }); return Promise.resolve(registration); },
          ready,
        },
      },
      document: {
        querySelector(selector: string) {
          if (selector === '[data-vivari-preview-status]') return statusElement;
          if (selector === '[data-vivari-preview-frame]') return frameTarget;
          return null;
        },
        createElement() { return { src: '', title: '', loading: '' }; },
      },
      URL,
      Reflect,
      setTimeout,
      clearTimeout,
    };
    runInNewContext(launcherScript, pageSandbox);
    const api = pageSandbox.vivariPreview as { start(binding: { port: number; kernelToken: string }): { settled: Promise<{ readonly kind: string }> } };
    const handle = api.start({ port: 5173, kernelToken: 'token-a' });
    assert.equal(registrations.length, 1);
    assert.equal(registrations[0]?.url, '/sw.js');
    assert.equal(registrations[0]?.options.scope, '/');
    resolveReady(registration);
    const finalState = await handle.settled;
    assert.equal(finalState.kind, 'ready');
    assert.equal(mounted.length, 1);
    const iframeUrl = new URL(mounted[0]?.src ?? '');
    assert.equal(iframeUrl.origin, ORIGIN);
    assert.equal(iframeUrl.pathname, '/');
    assert.equal(iframeUrl.searchParams.get('__vv_port'), '5173');
    assert.equal(iframeUrl.searchParams.get('__vv_kernel'), 'token-a');
    assert.match(statusElement.textContent, /Preview is ready/i);

    const insecureStatus = { textContent: '' };
    const insecureSandbox: Record<string, unknown> = {
      ...pageSandbox,
      isSecureContext: false,
      navigator: { serviceWorker: { register() { throw new Error('must not register'); } } },
      document: {
        querySelector(selector: string) {
          if (selector === '[data-vivari-preview-status]') return insecureStatus;
          return { replaceChildren() { throw new Error('must not mount'); } };
        },
      },
    };
    runInNewContext(launcherScript, insecureSandbox);
    const insecureApi = insecureSandbox.vivariPreview as { start(binding: { port: number; kernelToken: string }): { settled: Promise<{ readonly kind: string }> } };
    const insecure = await insecureApi.start({ port: 5173, kernelToken: 'token-a' }).settled;
    assert.equal(insecure.kind, 'unavailable');
  });

  it('executes the generated service worker and isolates two resultingClientIds while stripping bootstrap query and bypassing reserved paths', async () => {
    interface SwEvent {
      readonly request?: { readonly url: string; readonly method: string; readonly mode: string; readonly destination: string };
      readonly clientId?: string;
      readonly resultingClientId?: string;
      readonly data?: unknown;
      respondWith?(response: unknown): void;
      waitUntil?(promise: unknown): void;
    }

    const listeners = new Map<string, (event: unknown) => void>();
    const cachedResponses = new Map<string, Response>();
    const kernelCalls: Array<{ port: string; path: string; token: string }> = [];
    const liveClients = [{ id: 'sw-client-a' }, { id: 'sw-client-b' }];
    const self = {
      location: { origin: ORIGIN },
      addEventListener(type: string, listener: (event: unknown) => void) {
        listeners.set(type, listener);
      },
      clients: {
        async matchAll() {
          return liveClients;
        },
      },
    };
    const caches = {
      async open(name: string) {
        return {
          async match(requestUrl: string) {
            return cachedResponses.get(`${name}:${String(requestUrl)}`)?.clone();
          },
          async put(requestUrl: string, response: Response) {
            cachedResponses.set(`${name}:${String(requestUrl)}`, response.clone());
          },
        };
      },
    };
    const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      kernelCalls.push({
        port: url.port,
        path: `${url.pathname}${url.search}`,
        token: request.headers.get('x-vivari-kernel-token') ?? '',
      });
      const body = url.pathname === '/' ? `<!doctype html><html><head></head><body>kernel-${url.port}</body></html>` : `kernel-${url.port}:${url.pathname}`;
      return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    };
    const swResponse = handleVivariSiteRequest(new Request(`${ORIGIN}/sw.js`), {});
    assert.equal(swResponse.status, 200);
    runInNewContext(await swResponse.text(), { self, caches, fetch: fakeFetch, Request, Response, Headers, URL });

    const waits: Promise<unknown>[] = [];
    const activate = listeners.get('activate');
    assert.ok(activate);
    activate({ waitUntil(promise: unknown) { waits.push(Promise.resolve(promise)); } });
    await Promise.all(waits);
    await new Promise((resolve) => setImmediate(resolve));

    async function dispatchFetch(input: {
      readonly url: string;
      readonly mode: string;
      readonly destination: string;
      readonly clientId?: string;
      readonly resultingClientId?: string;
    }): Promise<Response> {
      let response: unknown = null;
      const listener = listeners.get('fetch');
      assert.ok(listener);
      const event: SwEvent = {
        request: { ...input, method: 'GET' },
        clientId: input.clientId ?? '',
        resultingClientId: input.resultingClientId ?? '',
        respondWith(value) {
          response = value;
        },
        waitUntil(value) {
          waits.push(Promise.resolve(value));
        },
      };
      listener(event);
      if (response === null) return Promise.reject(new Error('fetch bypassed'));
      const resolved = await Promise.resolve(response);
      if (!(resolved instanceof Response)) throw new Error('service worker returned a non-response');
      return resolved;
    }

    let reservedResponse: unknown = null;
    const fetchListener = listeners.get('fetch');
    assert.ok(fetchListener);
    fetchListener({
      request: { url: `${ORIGIN}/studio/?__vv_port=5173&__vv_kernel=token-a`, method: 'GET', mode: 'navigate', destination: 'document' },
      clientId: '',
      resultingClientId: 'ignored-reserved',
      respondWith(value: unknown) { reservedResponse = value; },
    });
    assert.equal(reservedResponse, null, 'reserved Studio paths bypass without respondWith');

    const [bootstrapA, bootstrapB] = await Promise.all([
      dispatchFetch({ url: `${ORIGIN}/?__vv_port=5173&__vv_kernel=token-a&keep=1`, mode: 'navigate', destination: 'document', resultingClientId: 'sw-client-a' }),
      dispatchFetch({ url: `${ORIGIN}/?__vv_port=3000&__vv_kernel=token-b`, mode: 'navigate', destination: 'document', resultingClientId: 'sw-client-b' }),
    ]);
    for (const [response, port, preservedPath] of [[bootstrapA, '5173', '/?keep=1'], [bootstrapB, '3000', '/']] as const) {
      assert.equal(response.status, 200);
      const body = await response.text();
      assert.match(body, /history\.replaceState/);
      assert.equal(body.includes('__vv_port'), false);
      assert.equal(body.includes('__vv_kernel'), false);
      assert.ok(kernelCalls.some((call) => call.port === port && call.path === preservedPath));
    }

    await Promise.all([
      dispatchFetch({ url: `${ORIGIN}/src/main.js`, mode: 'same-origin', destination: 'script', clientId: 'sw-client-a' }),
      dispatchFetch({ url: `${ORIGIN}/src/main.js`, mode: 'same-origin', destination: 'script', clientId: 'sw-client-b' }),
    ]);
    assert.deepEqual(kernelCalls.slice(-2), [
      { port: '5173', path: '/src/main.js', token: 'token-a' },
      { port: '3000', path: '/src/main.js', token: 'token-b' },
    ]);
  });

  it('accepts http://*.localhost zone origins in launchPreview', () => {
    const handle = launchPreview({
      binding: { port: 5173, kernelToken: 'token-a' },
      origin: 'http://vivari.aiapp.localhost:19809',
      secureContext: true,
      serviceWorker: {
        register: () => new Promise(() => {}),
        ready: new Promise(() => {}),
      },
      createIframe: () => ({ src: '', title: '', loading: 'eager' }),
      mountIframe: () => {},
      removeIframe: () => {},
    });
    assert.equal(handle.status.kind, 'registering');
    handle.dispose();
  });
});
