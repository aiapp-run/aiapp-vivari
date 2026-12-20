import { buildPreviewBootstrapUrl, isValidKernelToken, isValidPort } from './preview-sw-router.ts';

export interface PreviewRuntimeBinding {
  readonly port: number;
  readonly kernelToken: string;
}

export interface PreviewIframe {
  src: string;
  title: string;
  loading: 'eager' | 'lazy';
}

export interface PreviewServiceWorker {
  readonly state: string;
}

export interface PreviewServiceWorkerRegistration {
  readonly active: PreviewServiceWorker | null;
}

export interface PreviewServiceWorkerContainer {
  register(scriptURL: string, options: { readonly scope: string }): Promise<PreviewServiceWorkerRegistration>;
  readonly ready: Promise<PreviewServiceWorkerRegistration>;
}

export type PreviewLauncherStatus<TFrame extends PreviewIframe> =
  | { readonly kind: 'unavailable'; readonly reason: string }
  | { readonly kind: 'registering' }
  | { readonly kind: 'ready'; readonly iframe: TFrame }
  | { readonly kind: 'failed'; readonly reason: string };

export interface PreviewLaunchHandle<TFrame extends PreviewIframe> {
  readonly status: PreviewLauncherStatus<TFrame>;
  readonly settled: Promise<PreviewLauncherStatus<TFrame>>;
  dispose(): void;
}

export interface PreviewLauncherOptions<TFrame extends PreviewIframe> {
  readonly binding: PreviewRuntimeBinding | null;
  readonly origin: string;
  readonly secureContext: boolean;
  readonly serviceWorker: PreviewServiceWorkerContainer | null;
  readonly createIframe: () => TFrame;
  readonly mountIframe: (iframe: TFrame) => void;
  readonly removeIframe: (iframe: TFrame) => void;
  readonly onStatusChange?: (status: PreviewLauncherStatus<TFrame>) => void;
  readonly timeoutMs?: number;
}

function isValidPreviewOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    const localHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' ||
        parsed.hostname === 'localhost' ||
        (parsed.hostname.endsWith('.localhost') && !parsed.hostname.startsWith('.') && !parsed.hostname.includes('..')));
    return parsed.origin === origin && (parsed.protocol === 'https:' || localHttp);
  } catch {
    return false;
  }
}

function readPreviewRuntimeBinding(value: unknown): PreviewRuntimeBinding | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  try {
    const port = Reflect.get(value, 'port');
    const kernelToken = Reflect.get(value, 'kernelToken');
    if (!isValidPort(port) || !isValidKernelToken(kernelToken)) return null;
    return { port, kernelToken };
  } catch {
    return null;
  }
}

export function launchPreview<TFrame extends PreviewIframe>(
  options: PreviewLauncherOptions<TFrame>,
): PreviewLaunchHandle<TFrame> {
  let currentStatus: PreviewLauncherStatus<TFrame> = { kind: 'registering' };
  let currentIframe: TFrame | null = null;
  let disposed = false;
  let didSettle = false;
  let cancelCurrentWait: (() => void) | null = null;
  let resolveSettled: (status: PreviewLauncherStatus<TFrame>) => void = () => undefined;
  const settled = new Promise<PreviewLauncherStatus<TFrame>>((resolve) => {
    resolveSettled = resolve;
  });

  const updateStatus = (status: PreviewLauncherStatus<TFrame>): void => {
    currentStatus = status;
    try {
      options.onStatusChange?.(status);
    } catch {
      return;
    }
  };

  const complete = (status: PreviewLauncherStatus<TFrame>): void => {
    if (didSettle) return;
    didSettle = true;
    updateStatus(status);
    resolveSettled(status);
  };

  const handle: PreviewLaunchHandle<TFrame> = {
    get status() {
      return currentStatus;
    },
    settled,
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelCurrentWait?.();
      cancelCurrentWait = null;
      if (currentIframe !== null) {
        try {
          options.removeIframe(currentIframe);
        } catch {
          currentIframe = null;
        }
        currentIframe = null;
      }
      const disposedStatus: PreviewLauncherStatus<TFrame> = {
        kind: 'unavailable',
        reason: 'Preview launcher has been disposed.',
      };
      if (didSettle) updateStatus(disposedStatus);
      else complete(disposedStatus);
    },
  };

  const unavailable = (reason: string): PreviewLaunchHandle<TFrame> => {
    complete({ kind: 'unavailable', reason });
    return handle;
  };

  const binding = options.binding === null ? null : readPreviewRuntimeBinding(options.binding);
  if (binding === null) return unavailable('Preview is not ready because a runtime binding is unavailable.');
  if (!options.secureContext) return unavailable('Preview is unavailable outside a secure browser context.');
  const serviceWorker = options.serviceWorker;
  if (serviceWorker === null) return unavailable('Preview is unavailable because Service Workers are unsupported.');
  if (!isValidPreviewOrigin(options.origin)) return unavailable('Preview is unavailable because the current origin is invalid.');
  const bootstrapUrl = buildPreviewBootstrapUrl(options.origin, binding);
  if (bootstrapUrl === null) return unavailable('Preview is unavailable because the runtime binding is invalid.');
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) return unavailable('Preview is unavailable because its activation timeout is invalid.');

  updateStatus({ kind: 'registering' });

  const waitForServiceWorker = <T>(promise: Promise<T>, phase: string): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let finished = false;
      const finish = (callback: () => void): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        cancelCurrentWait = null;
        callback();
      };
      const timer = setTimeout(() => {
        finish(() => reject(new Error(`Service Worker ${phase} timed out.`)));
      }, timeoutMs);
      cancelCurrentWait = () => finish(() => reject(new Error('Preview launcher has been disposed.')));
      promise.then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
    });

  const activate = async (): Promise<void> => {
    try {
      await waitForServiceWorker(serviceWorker.register('/sw.js', { scope: '/' }), 'registration');
      if (disposed) return;
      const registration = await waitForServiceWorker(serviceWorker.ready, 'activation');
      if (disposed) return;
      if (registration.active?.state !== 'activated') {
        throw new Error('The root Service Worker is not active.');
      }
      const iframe = options.createIframe();
      iframe.title = 'Vivari project preview';
      iframe.loading = 'eager';
      iframe.src = bootstrapUrl;
      currentIframe = iframe;
      options.mountIframe(iframe);
      complete({ kind: 'ready', iframe });
    } catch (error) {
      if (disposed) return;
      if (currentIframe !== null) {
        try {
          options.removeIframe(currentIframe);
        } catch {
          currentIframe = null;
        }
        currentIframe = null;
      }
      const message = error instanceof Error ? error.message : String(error);
      complete({ kind: 'failed', reason: `Preview Service Worker startup failed: ${message}` });
    }
  };

  void activate().catch((error: unknown) => {
    if (disposed) return;
    const message = error instanceof Error ? error.message : String(error);
    complete({ kind: 'failed', reason: `Preview startup failed: ${message}` });
  });
  return handle;
}

type PreviewRuntimeFunction = (...args: never[]) => unknown;

const PREVIEW_LAUNCHER_FUNCTIONS: readonly PreviewRuntimeFunction[] = [
  isValidPort,
  isValidKernelToken,
  buildPreviewBootstrapUrl,
  isValidPreviewOrigin,
  readPreviewRuntimeBinding,
  launchPreview,
];

export function previewLauncherLibraryScript(): string {
  return PREVIEW_LAUNCHER_FUNCTIONS.map((fn) => fn.toString()).join('\n');
}
