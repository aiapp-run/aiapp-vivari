import { parseVivariOrigin } from './boundary.ts';
import { buildEmbedUrl } from './embed-bridge.ts';
import type { VivariOfficialSlot } from './protocol.ts';

export const VIVARI_PANEL_ID = 'vivari-preview';
export const VIVARI_NAV_ORDER = 5;

export interface VivariPanelSlotContext {
  effect(fn: () => () => void): void;
  slots: {
    inject(slotName: VivariOfficialSlot, factory: () => () => void): () => void;
    register(descriptor: {
      readonly name: VivariOfficialSlot;
      readonly id?: string;
      readonly key?: string;
      readonly order?: number;
      readonly inject?: () => Readonly<Record<string, unknown>>;
    }, component: unknown): () => void;
  };
}

export interface VivariPanelComponents {
  readonly SidebarCell: unknown;
  readonly MainPanel: unknown;
}

export type VivariPanelViewModel =
  | { readonly status: 'unconfigured' }
  | { readonly status: 'configured'; readonly embedOrigin: string };

// Unconfigured or invalid origins degrade to the unconfigured view model
// instead of a broken panel; only official DSH slots are ever registered.
export function buildVivariPanelViewModel(vivariOrigin: unknown): VivariPanelViewModel {
  const parsed = parseVivariOrigin(vivariOrigin);
  if (!parsed.ok) return { status: 'unconfigured' };
  return { status: 'configured', embedOrigin: parsed.value };
}

export function buildVivariPanelEmbedUrl(vivariOrigin: unknown, nonce: string): string | null {
  const model = buildVivariPanelViewModel(vivariOrigin);
  if (model.status !== 'configured') return null;
  return buildEmbedUrl(model.embedOrigin, nonce);
}

export interface RegisterVivariPanelSlotsOptions {
  readonly showInSidebar?: boolean;
}

export function registerVivariPanelSlots(
  ctx: VivariPanelSlotContext,
  components: VivariPanelComponents,
  options: RegisterVivariPanelSlotsOptions = {},
): void {
  ctx.effect(() =>
    ctx.slots.inject('main', () =>
      ctx.slots.register(
        {
          name: 'main',
          key: VIVARI_PANEL_ID,
        },
        components.MainPanel,
      ),
    ),
  );
  if (options.showInSidebar !== false) {
    ctx.effect(() =>
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: VIVARI_PANEL_ID,
            order: VIVARI_NAV_ORDER,
          },
          components.SidebarCell,
        ),
      ),
    );
  }
}
