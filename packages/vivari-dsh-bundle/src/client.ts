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

  registerVivariPanelSlots(
    {
      effect: effectFn,
      slots,
    },
    { SidebarCell, MainPanel },
  );

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (let i = localDisposers.length - 1; i >= 0; i -= 1) {
      localDisposers[i]?.();
    }
  };
}
