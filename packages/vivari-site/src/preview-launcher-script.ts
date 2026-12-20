import { previewLauncherLibraryScript } from './preview-launcher.ts';

export const PREVIEW_LAUNCHER_SCRIPT_PATH = '/preview-launcher.js';

const ZH_UNAVAILABLE_REASONS = Object.freeze({
  'Preview is not ready because a runtime binding is unavailable.': '预览尚未就绪：运行时绑定不可用。',
  'Preview is unavailable outside a secure browser context.': '当前非安全浏览器上下文，无法启用预览。',
  'Preview is unavailable because Service Workers are unsupported.': '当前浏览器不支持 Service Worker，无法启用预览。',
  'Preview is unavailable because the current origin is invalid.': '当前源无效，无法启用预览。',
  'Preview is unavailable because the runtime binding is invalid.': '运行时绑定无效，无法启用预览。',
  'Preview is unavailable because its activation timeout is invalid.': '预览激活超时配置无效，无法启用预览。',
  'Preview launcher has been disposed.': '预览启动器已释放。',
});

const PREVIEW_LAUNCHER_PAGE_GLUE = `
(() => {
  const ZH_UNAVAILABLE_REASONS = ${JSON.stringify(ZH_UNAVAILABLE_REASONS)};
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
      const isZh = String(document.documentElement?.lang || '').toLowerCase().startsWith('zh');
      if (state.kind === 'registering') {
        status.textContent = isZh ? '正在注册根预览 Service Worker…' : 'Registering the root preview service worker…';
      } else if (state.kind === 'ready') {
        status.textContent = isZh ? '预览已就绪。' : 'Preview is ready.';
      } else {
        status.textContent = isZh ? (ZH_UNAVAILABLE_REASONS[state.reason] ?? state.reason) : state.reason;
      }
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
