export type VivariShellLocale = 'en' | 'zh';

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/** Strict HTML text/attribute escaping: every shell string passes through
 * this before interpolation, so document content can never break out of a
 * text node or an attribute value regardless of copy provenance. */
export function escapeHtml(value: unknown): string {
  if (typeof value !== 'string') return '';
  if (CONTROL_CHARS_RE.test(value)) return '';
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function normalizeShellLocaleTag(raw: unknown): VivariShellLocale | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64 || CONTROL_CHARS_RE.test(trimmed)) return null;
  const primary = trimmed.toLowerCase().split(/[-_]/)[0];
  if (primary === 'zh') return 'zh';
  if (primary === 'en') return 'en';
  return null;
}

function readCookieShellLocale(rawCookie: unknown): VivariShellLocale | null {
  if (typeof rawCookie !== 'string' || rawCookie.length === 0 || CONTROL_CHARS_RE.test(rawCookie)) return null;
  for (const part of rawCookie.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    if (part.slice(0, eqIdx).trim() === 'aiapp_locale') {
      const val = part.slice(eqIdx + 1).trim();
      let parsed: VivariShellLocale | null;
      try {
        parsed = normalizeShellLocaleTag(decodeURIComponent(val));
      } catch {
        parsed = normalizeShellLocaleTag(val);
      }
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

/** The locale is taken from an explicit `?lang=` override (normalized BCP-47
 * `zh*` / `en*`), otherwise from `aiapp_locale` cookie, otherwise from the
 * Accept-Language header's zh/en entries, otherwise English. */
export function resolveShellLocale(
  rawOverride: unknown,
  rawAcceptLanguage: unknown,
  rawCookie?: unknown,
): VivariShellLocale {
  if (rawOverride === 'zh' || rawOverride === 'en') return rawOverride;
  const fromCookie = readCookieShellLocale(rawCookie);
  if (fromCookie !== null) return fromCookie;
  if (typeof rawAcceptLanguage !== 'string' || rawAcceptLanguage.length === 0 || rawAcceptLanguage.length > 512 || CONTROL_CHARS_RE.test(rawAcceptLanguage)) {
    return 'en';
  }
  let best: VivariShellLocale | null = null;
  let bestWeight = -1;
  for (const entry of rawAcceptLanguage.split(',')) {
    const parts = entry.trim().toLowerCase().split(';');
    const tag = (parts[0] ?? '').trim();
    let weight = 1;
    for (const param of parts.slice(1)) {
      const match = /^q=([0-9.]+)$/.exec(param.trim());
      if (match !== null) {
        const parsed = Number(match[1]);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) weight = parsed;
      }
    }
    if (weight <= bestWeight) continue;
    if (tag === 'zh' || tag.startsWith('zh-')) {
      best = 'zh';
      bestWeight = weight;
    } else if (tag === 'en' || tag.startsWith('en-')) {
      best = 'en';
      bestWeight = weight;
    }
  }
  return best ?? 'en';
}

interface ShellCopy {
  readonly studioTagline: string;
  readonly studioIdentityTitle: string;
  readonly studioIdentityBody: string;
  readonly studioTerminalTitle: string;
  readonly studioTerminalBody: string;
  readonly studioPreviewTitle: string;
  readonly studioPreviewBody: string;
  readonly studioPreviewNotReady: string;
  readonly studioWorkerNote: string;
  readonly studioEmbedLink: string;
  readonly studioNoScript: string;
  readonly embedIntro: string;
  readonly embedStatus: string;
  readonly embedConsole: string;
  readonly embedIsolationFallback: string;
  readonly embedOpenStudio: string;
  readonly studioTitle: string;
  readonly embedTitle: string;
  readonly langToggleLabel: string;
  readonly langToggleQuery: string;
}

const SHELL_COPY: Readonly<Record<VivariShellLocale, Readonly<ShellCopy>>> = Object.freeze({
  en: Object.freeze({
    studioTagline: 'The standalone Vivari workspace: a full IDE, a terminal, and a live preview in one origin.',
    studioIdentityTitle: 'Integrated IDE',
    studioIdentityBody: 'Edit workspace files with the workspace watcher and the dev panel behind you.',
    studioTerminalTitle: 'Terminal',
    studioTerminalBody: 'Bounded commands run inside the browser-local Vivari kernel.',
    studioPreviewTitle: 'Live Preview',
    studioPreviewBody: 'Your project serves at the root of this origin through the clientId-routed preview worker.',
    studioPreviewNotReady: 'Preview is not ready because a runtime binding is unavailable.',
    studioWorkerNote: 'Preview runtime service worker metadata:',
    studioEmbedLink: 'Embedded agent surface: /embed/',
    studioNoScript: 'Vivari Studio needs JavaScript once the application mounts; this shell stays readable without it.',
    embedIntro: 'The simplified agent-controllable Vivari surface: live preview, runtime status, and console.',
    embedStatus: 'Runtime status: waiting for the Vivari kernel.',
    embedConsole: 'Console output from the running project appears here.',
    embedIsolationFallback:
      'This surface requires a cross-origin-isolated browser. If the runtime does not activate, open the standalone studio instead.',
    embedOpenStudio: 'Open standalone Vivari Studio',
    studioTitle: 'Vivari Studio',
    embedTitle: 'Vivari Embedded Runtime',
    langToggleLabel: '中文',
    langToggleQuery: '?lang=zh-CN',
  }),
  zh: Object.freeze({
    studioTagline: 'Vivari 独立工作台：同一源内的完整 IDE、终端与实时预览。',
    studioIdentityTitle: '集成 IDE',
    studioIdentityBody: '配合工作区监视器与开发面板编辑工作区文件。',
    studioTerminalTitle: '终端',
    studioTerminalBody: '有界命令在浏览器本地的 Vivari 内核中执行。',
    studioPreviewTitle: '实时预览',
    studioPreviewBody: '你的项目通过按 clientId 路由的预览 Worker 在本源根路径上服务。',
    studioPreviewNotReady: '预览尚未就绪：运行时绑定不可用。',
    studioWorkerNote: '预览运行时 Service Worker 元数据：',
    studioEmbedLink: '嵌入代理界面：/embed/',
    studioNoScript: '应用挂载后 Vivari Studio 需要启用 JavaScript；本外壳在无 JS 时仍可阅读。',
    embedIntro: '可受代理控制的 Vivari 精简界面：实时预览、运行时状态与控制台。',
    embedStatus: '运行时状态：等待 Vivari 内核。',
    embedConsole: '运行中项目的控制台输出将显示在这里。',
    embedIsolationFallback:
      '本界面需要支持跨源隔离的浏览器。如果运行时未能激活，请改用独立 Studio。',
    embedOpenStudio: '打开独立 Vivari Studio',
    studioTitle: 'Vivari 工作台',
    embedTitle: 'Vivari 嵌入式运行时',
    langToggleLabel: 'EN',
    langToggleQuery: '?lang=en',
  }),
});

export function vivariShellCopy(locale: VivariShellLocale): Readonly<ShellCopy> {
  return SHELL_COPY[locale];
}

/** The standalone Studio face at `/` and `/studio/*`: static bilingual HTML,
 * readable without JavaScript, carrying zero private data and zero inline
 * handlers, with a plain metadata link to the root preview worker. */
export function buildStudioShell(locale: VivariShellLocale): string {
  const copy = vivariShellCopy(locale);
  const lang = escapeHtml(locale);
  const text = (value: string): string => escapeHtml(value);
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${text(copy.studioTitle)}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;background:#101418;color:#e8eef4}main{max-width:46rem;margin:0 auto;padding:3rem 1.5rem}.vivari-head{display:flex;align-items:center;justify-content:space-between;gap:12px}h1{font-size:1.6rem;margin:0 0 0.4rem}p.lead{color:#9fb2c5;margin-top:0}section{border:1px solid #232c36;border-radius:12px;padding:1rem 1.25rem;margin:1rem 0}h2{font-size:1.05rem;margin:0 0 0.4rem}code{background:#1d242c;padding:0.1em 0.4em;border-radius:4px}a{color:#7fb2ff}.lang-pill{font-size:0.82rem;border:1px solid #2b3846;border-radius:999px;padding:3px 10px;text-decoration:none}noscript p{color:#d6a24a}[data-vivari-preview-frame] iframe{display:block;width:100%;min-height:36rem;border:0;background:#fff}</style>
</head>
<body>
<main>
<div class="vivari-head"><h1>${text(copy.studioTitle)}</h1><a class="lang-pill" href="${text(copy.langToggleQuery)}" data-testid="vivari-lang-toggle">${text(copy.langToggleLabel)}</a></div>
<p class="lead">${text(copy.studioTagline)}</p>
<section>
<h2>${text(copy.studioIdentityTitle)}</h2>
<p>${text(copy.studioIdentityBody)}</p>
</section>
<section>
<h2>${text(copy.studioTerminalTitle)}</h2>
<p>${text(copy.studioTerminalBody)}</p>
</section>
<section>
<h2>${text(copy.studioPreviewTitle)}</h2>
<p>${text(copy.studioPreviewBody)}</p>
<p data-vivari-preview-status role="status">${text(copy.studioPreviewNotReady)}</p>
<div data-vivari-preview-frame></div>
</section>
<p>${text(copy.studioWorkerNote)} <a href="/sw.js" rel="noopener">/sw.js</a></p>
<p><a href="/embed/" rel="noopener">${text(copy.studioEmbedLink)}</a></p>
<noscript><p>${text(copy.studioNoScript)}</p></noscript>
</main>
<script type="module" src="/preview-launcher.js"></script>
</body>
</html>
`;
}

/** The embedded agent face at `/embed` and `/embed/*`: a minimal preview +
 * runtime status + console surface driven by the external module script
 * `/embed/bridge.js` (no inline scripts, no on* handlers). The isolation
 * fallback line stays readable without JavaScript and offers a clean link
 * to the standalone studio for browsers without cross-origin isolation. */
export function buildEmbedShell(locale: VivariShellLocale): string {
  const copy = vivariShellCopy(locale);
  const lang = escapeHtml(locale);
  const text = (value: string): string => escapeHtml(value);
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${text(copy.embedTitle)}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;background:#101418;color:#e8eef4}main{max-width:36rem;margin:0 auto;padding:2rem 1.25rem}.vivari-head{display:flex;align-items:center;justify-content:space-between;gap:12px}h1{font-size:1.35rem;margin:0 0 0.4rem}p{color:#9fb2c5}[data-vivari-runtime-status]{font-size:0.9rem;color:#c9d6e2;border:1px solid #232c36;border-radius:8px;padding:0.6rem 0.8rem}[data-vivari-console]{font-family:ui-monospace,monospace;font-size:0.8rem;background:#0b0f13;border:1px solid #232c36;border-radius:8px;padding:0.6rem 0.8rem;min-height:4rem;white-space:pre-wrap}[data-vivari-isolation-fallback]{font-size:0.85rem;color:#d6a24a}code{background:#1d242c;padding:0.1em 0.4em;border-radius:4px}a{color:#7fb2ff}.lang-pill{font-size:0.82rem;border:1px solid #2b3846;border-radius:999px;padding:3px 10px;text-decoration:none}</style>
<script type="module" src="/embed/bridge.js"></script>
</head>
<body>
<main>
<div class="vivari-head"><h1>${text(copy.embedTitle)}</h1><a class="lang-pill" href="${text(copy.langToggleQuery)}" data-testid="vivari-lang-toggle">${text(copy.langToggleLabel)}</a></div>
<p>${text(copy.embedIntro)}</p>
<div data-vivari-runtime-status>${text(copy.embedStatus)}</div>
<div data-vivari-console>${text(copy.embedConsole)}</div>
<p data-vivari-isolation-fallback>${text(copy.embedIsolationFallback)} <a href="/studio/" rel="noopener">${text(copy.embedOpenStudio)}</a></p>
<noscript><p>${text(copy.embedConsole)}</p></noscript>
</main>
</body>
</html>
`;
}
