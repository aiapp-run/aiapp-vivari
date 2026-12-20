import {
  createVivariIframeConnection,
  type VivariIframeConnection,
  type VivariIframeLike,
} from './connector.ts';
import {
  isPlainRecord,
  type VivariSyncFileEntry,
} from './protocol.ts';
import {
  buildVivariPanelEmbedUrl,
  buildVivariPanelViewModel,
  registerVivariPanelSlots,
  VIVARI_PANEL_ID,
  type VivariPanelSlotContext,
} from './panel.ts';

export * from './embed-bridge.ts';

export const name = VIVARI_PANEL_ID;
export const inject = {
  slots: { required: false },
  layout: { required: false },
} as const;

const REACT_ELEMENT_TYPE = Symbol.for('react.transitional.element');

function createReactElement(
  type: string,
  props: Readonly<Record<string, unknown>> | null,
  ...children: unknown[]
): Readonly<Record<string, unknown>> {
  const mergedProps: Record<string, unknown> = props ? { ...props } : {};
  if (children.length === 1) mergedProps['children'] = children[0];
  else if (children.length > 1) mergedProps['children'] = children;
  return {
    $$typeof: REACT_ELEMENT_TYPE,
    type,
    key: null,
    props: mergedProps,
  };
}

function isSlotRegistrar(value: unknown): value is VivariPanelSlotContext['slots'] {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'inject') === 'function' &&
    typeof Reflect.get(value, 'register') === 'function'
  );
}

function readMetaFromDocument(doc: unknown, metaName: string): string | undefined {
  if (typeof doc !== 'object' || doc === null) return undefined;
  const querySelector: unknown = Reflect.get(doc, 'querySelector');
  if (typeof querySelector !== 'function') return undefined;
  const meta: unknown = Reflect.apply(querySelector, doc, [`meta[name="${metaName}"]`]);
  if (typeof meta !== 'object' || meta === null) return undefined;
  const getAttr: unknown = Reflect.get(meta, 'getAttribute');
  if (typeof getAttr !== 'function') return undefined;
  const content: unknown = Reflect.apply(getAttr, meta, ['content']);
  return typeof content === 'string' && content.trim().length > 0 ? content.trim() : undefined;
}

function readDomonVivariOriginMeta(): unknown {
  const candidates: unknown[] = [Reflect.get(globalThis, 'document')];
  try {
    const parentWin: unknown = Reflect.get(globalThis, 'parent');
    if (typeof parentWin === 'object' && parentWin !== null) {
      candidates.push(Reflect.get(parentWin, 'document'));
    }
  } catch {
    // Cross-origin parent access is not readable.
  }
  try {
    const topWin: unknown = Reflect.get(globalThis, 'top');
    if (typeof topWin === 'object' && topWin !== null) {
      candidates.push(Reflect.get(topWin, 'document'));
    }
  } catch {
    // Cross-origin top access is not readable.
  }
  for (const doc of candidates) {
    const found = readMetaFromDocument(doc, 'domon-vivari-origin');
    if (found !== undefined) return found;
  }
  return undefined;
}

function readDshTabInstanceId(): string | undefined {
  const windows: unknown[] = [globalThis];
  try {
    const parentWin: unknown = Reflect.get(globalThis, 'parent');
    if (typeof parentWin === 'object' && parentWin !== null) {
      windows.push(parentWin);
    }
  } catch {
    // Cross-origin parent access is not readable.
  }
  try {
    const topWin: unknown = Reflect.get(globalThis, 'top');
    if (typeof topWin === 'object' && topWin !== null) {
      windows.push(topWin);
    }
  } catch {
    // Cross-origin top access is not readable.
  }
  for (const win of windows) {
    try {
      const candidate: unknown = Reflect.get(win as object, '__AIAPP_DSH_TAB_INSTANCE_ID__');
      if (typeof candidate === 'string') {
        const trimmed = candidate.trim();
        if (/^[A-Za-z0-9._-]{1,64}$/.test(trimmed)) {
          return trimmed;
        }
      }
    } catch {
      // Cross-origin property access is not readable.
    }
  }
  return undefined;
}

function unwrapSyncedConfigValue(value: unknown): unknown {
  if (typeof value === 'object' && value !== null) {
    const getFn: unknown = Reflect.get(value, 'get');
    const subFn: unknown = Reflect.get(value, 'subscribe');
    if (typeof getFn === 'function' && typeof subFn === 'function') {
      return Reflect.apply(getFn, value, []);
    }
  }
  return value;
}

export function apply(ctx: unknown, config?: unknown): () => void {
  const cfg = typeof config === 'object' && config !== null ? config : {};
  const rawOrigin = unwrapSyncedConfigValue(Reflect.get(cfg, 'vivariOrigin')) ?? readDomonVivariOriginMeta();
  const model = buildVivariPanelViewModel(rawOrigin);
  if (model.status !== 'configured') return () => {};
  if (typeof ctx !== 'object' || ctx === null) return () => {};
  const slots = Reflect.get(ctx, 'slots');
  if (!isSlotRegistrar(slots)) return () => {};

  const localDisposers: Array<() => void> = [];
  const rawEffect: unknown = Reflect.get(ctx, 'effect');
  const effectFn: VivariPanelSlotContext['effect'] =
    typeof rawEffect === 'function'
      ? (fn: () => () => void) => Reflect.apply(rawEffect, ctx, [fn])
      : (fn: () => () => void) => {
          localDisposers.push(fn());
        };

  const embedUrl = buildVivariPanelEmbedUrl(model.embedOrigin, 'preview') ?? model.embedOrigin;
  const SidebarCell = (props?: { readonly openPanel?: () => void }) =>
    createReactElement(
      'button',
      {
        type: 'button',
        'data-testid': 'vivari-sidebar-cell',
        onClick: props?.openPanel,
        style: { width: '100%', textAlign: 'left', padding: '6px 10px', cursor: 'pointer' },
      },
      'Vivari Preview',
    );
  const MainPanel = () =>
    createReactElement(
      'section',
      {
        'data-testid': 'vivari-main-panel',
        'aria-label': 'Vivari Preview',
        style: { position: 'relative', width: '100%', height: '100%', minHeight: '480px', overflow: 'hidden' },
      },
      createReactElement('iframe', {
        'data-testid': 'vivari-embed-frame',
        src: embedUrl,
        title: 'Vivari Sandbox Preview',
        sandbox: 'allow-scripts allow-same-origin allow-forms',
        style: { width: '100%', height: '100%', border: 0, display: 'block' },
      }),
    );

  const unwrappedShowInSidebar = unwrapSyncedConfigValue(Reflect.get(cfg, 'showInSidebar'));
  const hasBrowserDom = typeof Reflect.get(globalThis, 'document') !== 'undefined';
  const showInSidebar = hasBrowserDom ? unwrappedShowInSidebar === true : unwrappedShowInSidebar !== false;

  registerVivariPanelSlots(
    {
      effect: effectFn,
      slots,
    },
    { SidebarCell, MainPanel },
    { showInSidebar },
  );

  let activeConnection: VivariIframeConnection | null = null;
  let pendingConnection: Promise<VivariIframeConnection> | null = null;
  let rpcDisposed = false;

  const ensureClientBridge = async (): Promise<VivariIframeConnection> => {
    if (rpcDisposed) {
      throw new Error('vivari-dsh-bundle: client disposed');
    }
    if (activeConnection !== null) {
      await activeConnection.ready;
      return activeConnection;
    }
    if (pendingConnection !== null) {
      return pendingConnection;
    }
    pendingConnection = (async () => {
      const rawDoc: unknown = Reflect.get(globalThis, 'document');
      const rawLoc: unknown = Reflect.get(globalThis, 'location');
      const parentOrigin =
        typeof rawLoc === 'object' && rawLoc !== null && typeof Reflect.get(rawLoc, 'origin') === 'string'
          ? String(Reflect.get(rawLoc, 'origin'))
          : '';
      if (typeof rawDoc !== 'object' || rawDoc === null || parentOrigin.length === 0) {
        throw new Error('vivari-dsh-bundle: browser document unavailable');
      }
      const createElement: unknown = Reflect.get(rawDoc, 'createElement');
      const body: unknown = Reflect.get(rawDoc, 'body');
      if (typeof createElement !== 'function') {
        throw new Error('vivari-dsh-bundle: document.createElement unavailable');
      }
      const container = {
        createIframe(): VivariIframeLike {
          const el: unknown = Reflect.apply(createElement, rawDoc, ['iframe']);
          if (typeof el !== 'object' || el === null) {
            throw new Error('vivari-dsh-bundle: failed to create iframe');
          }
          Reflect.set(el, 'hidden', true);
          const style: unknown = Reflect.get(el, 'style');
          if (typeof style === 'object' && style !== null) {
            Reflect.set(style, 'display', 'none');
            Reflect.set(style, 'width', '0px');
            Reflect.set(style, 'height', '0px');
            Reflect.set(style, 'border', '0');
          }
          return el as VivariIframeLike;
        },
        appendIframe(el: unknown) {
          const appendChild: unknown = typeof body === 'object' && body !== null ? Reflect.get(body, 'appendChild') : undefined;
          if (typeof appendChild === 'function') {
            Reflect.apply(appendChild, body, [el]);
          }
        },
        removeIframe(el: VivariIframeLike) {
          const remove: unknown = Reflect.get(el, 'remove');
          if (typeof remove === 'function') {
            Reflect.apply(remove, el, []);
          }
        },
      };
      const connRes = createVivariIframeConnection({
        vivariOrigin: model.embedOrigin,
        allowedParentOrigin: parentOrigin,
        parentWindow: { location: { origin: parentOrigin } },
        target: { kind: 'container', container },
      });
      if (!connRes.ok) {
        throw new Error(`vivari-dsh-bundle: iframe connection failed (${connRes.reason})`);
      }
      activeConnection = connRes.connection;
      await connRes.connection.ready;
      return connRes.connection;
    })();
    try {
      return await pendingConnection;
    } finally {
      pendingConnection = null;
    }
  };

  const rawInstanceId =
    unwrapSyncedConfigValue(Reflect.get(cfg, 'bridgeInstanceId')) ??
    readMetaFromDocument(Reflect.get(globalThis, 'document'), 'domon-vivari-bridge-instance') ??
    readDshTabInstanceId();
  const instanceId =
    typeof rawInstanceId === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(rawInstanceId.trim())
      ? rawInstanceId.trim()
      : null;

  const dispatchRpcRequest = (
    postReply: (msg: unknown) => void,
    data: unknown,
  ): void => {
    if (!isPlainRecord(data)) return;
    if (Reflect.get(data, 'kind') !== 'vivari-rpc-req') return;
    if (Reflect.get(data, 'vivariOrigin') !== model.embedOrigin) return;
    if (Reflect.get(data, 'instanceId') !== instanceId) return;
    const id: unknown = Reflect.get(data, 'id');
    const op: unknown = Reflect.get(data, 'op');
    const payload: unknown = Reflect.get(data, 'payload');
    if (typeof id !== 'string' || typeof op !== 'string') return;
    const reqPayload = isPlainRecord(payload) ? payload : {};
    void (async () => {
      try {
        const conn = await ensureClientBridge();
        let result: unknown;
        if (op === 'syncFiles') {
          const filesRaw: unknown = Reflect.get(reqPayload, 'files');
          const files: VivariSyncFileEntry[] = Array.isArray(filesRaw) ? (filesRaw as VivariSyncFileEntry[]) : [];
          const deleteRaw: unknown = Reflect.get(reqPayload, 'deletePaths');
          const deletePaths = Array.isArray(deleteRaw) ? deleteRaw.filter((v): v is string => typeof v === 'string') : [];
          result = await conn.bridge.syncFiles(files, deletePaths);
        } else if (op === 'runCommand') {
          const command: unknown = Reflect.get(reqPayload, 'command');
          const argsRaw: unknown = Reflect.get(reqPayload, 'args');
          const timeoutRaw: unknown = Reflect.get(reqPayload, 'timeoutMs');
          result = await conn.bridge.runCommand(
            typeof command === 'string' ? command : '',
            Array.isArray(argsRaw) ? argsRaw.filter((v): v is string => typeof v === 'string') : [],
            typeof timeoutRaw === 'number' ? timeoutRaw : 10_000,
          );
        } else if (op === 'previewStatus') {
          result = await conn.bridge.previewStatus();
        } else if (op === 'readConsole') {
          const limitRaw: unknown = Reflect.get(reqPayload, 'limit');
          result = await conn.bridge.readConsole(typeof limitRaw === 'number' ? limitRaw : undefined);
        } else {
          throw new Error('vivari-dsh-bundle: unsupported rpc op');
        }
        postReply({ kind: 'vivari-rpc-res', instanceId, id, ok: true, result });
      } catch (err) {
        postReply({
          kind: 'vivari-rpc-res',
          instanceId,
          id,
          ok: false,
          error: err instanceof Error ? err.message : 'vivari_client_bridge_error',
        });
      }
    })();
  };

  const rawPort: unknown = unwrapSyncedConfigValue(Reflect.get(cfg, 'bridgePort'));
  if (
    instanceId !== null &&
    typeof rawPort === 'object' &&
    rawPort !== null &&
    typeof Reflect.get(rawPort, 'postMessage') === 'function' &&
    typeof Reflect.get(rawPort, 'addEventListener') === 'function' &&
    typeof Reflect.get(rawPort, 'removeEventListener') === 'function'
  ) {
    const portPost = Reflect.get(rawPort, 'postMessage') as (msg: unknown) => void;
    const onPortMsg = (event: unknown) => {
      const data: unknown = typeof event === 'object' && event !== null ? Reflect.get(event, 'data') : undefined;
      dispatchRpcRequest((msg) => Reflect.apply(portPost, rawPort, [msg]), data);
    };
    Reflect.apply(Reflect.get(rawPort, 'addEventListener') as (...a: unknown[]) => void, rawPort, ['message', onPortMsg]);
    const portStart: unknown = Reflect.get(rawPort, 'start');
    if (typeof portStart === 'function') {
      Reflect.apply(portStart, rawPort, []);
    }
    localDisposers.push(() => {
      Reflect.apply(Reflect.get(rawPort, 'removeEventListener') as (...a: unknown[]) => void, rawPort, ['message', onPortMsg]);
      const portClose: unknown = Reflect.get(rawPort, 'close');
      if (typeof portClose === 'function') {
        Reflect.apply(portClose, rawPort, []);
      }
    });
  } else if (instanceId !== null) {
    const bcCtor: unknown = Reflect.get(globalThis, 'BroadcastChannel');
    if (typeof bcCtor === 'function') {
      try {
        const channel: unknown = Reflect.construct(bcCtor, [`aiapp-vivari-bridge-v1:${instanceId}`]);
        if (
          typeof channel === 'object' &&
          channel !== null &&
          typeof Reflect.get(channel, 'postMessage') === 'function' &&
          typeof Reflect.get(channel, 'close') === 'function'
        ) {
          const postMessage = Reflect.get(channel, 'postMessage') as (msg: unknown) => void;
          const closeChannel = Reflect.get(channel, 'close') as () => void;
          const unrefChannel: unknown = Reflect.get(channel, 'unref');
          if (typeof unrefChannel === 'function') {
            Reflect.apply(unrefChannel, channel, []);
          }
          const onMessage = (event: unknown) => {
            const data: unknown = typeof event === 'object' && event !== null ? Reflect.get(event, 'data') : undefined;
            dispatchRpcRequest((msg) => Reflect.apply(postMessage, channel, [msg]), data);
          };
          const addListener: unknown = Reflect.get(channel, 'addEventListener');
          if (typeof addListener === 'function') {
            Reflect.apply(addListener, channel, ['message', onMessage]);
          } else {
            Reflect.set(channel, 'onmessage', onMessage);
          }
          localDisposers.push(() => {
            const removeListener: unknown = Reflect.get(channel, 'removeEventListener');
            if (typeof removeListener === 'function') {
              Reflect.apply(removeListener, channel, ['message', onMessage]);
            } else {
              Reflect.set(channel, 'onmessage', null);
            }
            Reflect.apply(closeChannel, channel, []);
          });
        }
      } catch {
        // BroadcastChannel unavailable in restricted browser context.
      }
    }
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    rpcDisposed = true;
    activeConnection?.dispose();
    activeConnection = null;
    for (let i = localDisposers.length - 1; i >= 0; i -= 1) {
      localDisposers[i]?.();
    }
  };
}
