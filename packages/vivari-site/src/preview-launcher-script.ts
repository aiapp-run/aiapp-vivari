import { previewLauncherLibraryScript } from './preview-launcher.ts';

export const PREVIEW_LAUNCHER_SCRIPT_PATH = '/preview-launcher.js';

const PREVIEW_LAUNCHER_PAGE_GLUE = `
(() => {
  const status = document.querySelector('[data-vivari-preview-status]');
  const target = document.querySelector('[data-vivari-preview-frame]');
  if (status === null || target === null) return;
  let serviceWorker = null;
  try {
    serviceWorker = navigator.serviceWorker ?? null;
  } catch {
    serviceWorker = null;
  }
  const optionsFor = (binding) => ({
    binding,
    origin: location.origin,
    secureContext: globalThis.isSecureContext === true,
    serviceWorker,
    createIframe: () => document.createElement('iframe'),
    mountIframe: (iframe) => target.replaceChildren(iframe),
    removeIframe: (iframe) => {
      if (iframe.parentNode === target) iframe.remove();
    },
    onStatusChange: (state) => {
      if (state.kind === 'registering') status.textContent = 'Registering the root preview service worker…';
      else if (state.kind === 'ready') status.textContent = 'Preview is ready.';
      else status.textContent = state.reason;
    },
  });
  let handle = launchPreview(optionsFor(null));
  globalThis.vivariPreview = Object.freeze({
    start(binding) {
      handle.dispose();
      handle = launchPreview(optionsFor(binding));
      return handle;
    },
    dispose() {
      handle.dispose();
    },
  });
})();
`;

export function buildPreviewLauncherScript(): string {
  return `${previewLauncherLibraryScript()}\n${PREVIEW_LAUNCHER_PAGE_GLUE}`;
}
