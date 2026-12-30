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

export function readCookieShellLocale(rawCookie: unknown): VivariShellLocale | null {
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
  readonly termsLink: string;
  readonly privacyLink: string;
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
    termsLink: 'Terms',
    privacyLink: 'Privacy',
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
    termsLink: '服务条款',
    privacyLink: '隐私政策',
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
export function buildStudioShell(locale: VivariShellLocale, canonicalUrl?: string): string {
  const copy = vivariShellCopy(locale);
  const lang = escapeHtml(locale);
  const text = (value: string): string => escapeHtml(value);
  const ogImageUrl =
    canonicalUrl && canonicalUrl.trim() !== ''
      ? (() => {
          try {
            return `${new URL(canonicalUrl).origin}/og-image.svg`;
          } catch {
            return '';
          }
        })()
      : '';
  const canonicalTags =
    canonicalUrl && canonicalUrl.trim() !== ''
      ? `\n<link rel="canonical" href="${text(canonicalUrl)}">\n<link rel="alternate" hreflang="en" href="${text(`${canonicalUrl}?lang=en`)}">\n<link rel="alternate" hreflang="zh-CN" href="${text(`${canonicalUrl}?lang=zh-CN`)}">\n<link rel="alternate" hreflang="x-default" href="${text(canonicalUrl)}">\n<meta property="og:url" content="${text(canonicalUrl)}">${ogImageUrl ? `\n<meta property="og:image" content="${text(ogImageUrl)}">\n<meta name="twitter:image" content="${text(ogImageUrl)}">` : ''}`
      : '';
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/favicon.ico">
<meta name="robots" content="index, follow">
<meta name="description" content="${text(copy.studioTagline)}">
<meta property="og:type" content="website">
<meta property="og:title" content="${text(copy.studioTitle)}">
<meta property="og:description" content="${text(copy.studioTagline)}">
<meta name="twitter:card" content="${ogImageUrl ? 'summary_large_image' : 'summary'}">
<meta name="twitter:title" content="${text(copy.studioTitle)}">
<meta name="twitter:description" content="${text(copy.studioTagline)}">${canonicalTags}
<title>${text(copy.studioTitle)}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;background:#101418;color:#e8eef4}main{max-width:46rem;margin:0 auto;padding:3rem 1.5rem}.vivari-head{display:flex;align-items:center;justify-content:space-between;gap:12px}h1{font-size:1.6rem;margin:0 0 0.4rem}p.lead{color:#9fb2c5;margin-top:0}section{border:1px solid #232c36;border-radius:12px;padding:1rem 1.25rem;margin:1rem 0}h2{font-size:1.05rem;margin:0 0 0.4rem}code{background:#1d242c;padding:0.1em 0.4em;border-radius:4px}a{color:#7fb2ff}.lang-pill{font-size:0.82rem;border:1px solid #2b3846;border-radius:999px;padding:3px 10px;text-decoration:none;white-space:nowrap;flex-shrink:0}.vivari-legal{display:flex;gap:14px;flex-wrap:wrap;margin-top:1.5rem;padding-top:1rem;border-top:1px solid #232c36;font-size:0.85rem}noscript p{color:#d6a24a}[data-vivari-preview-frame] iframe{display:block;width:100%;min-height:36rem;border:0;background:#fff}</style>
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
<section data-vivari-local-boundary="true">
<h2>${text(locale === 'zh' ? '新建项目：本地与远程边界' : 'New Project: Local vs. Remote Boundary')}</h2>
<p>${text(locale === 'zh' ? '使用内置模板新建项目、编辑文件、初始化浏览器本地 Git、运行本地终端命令与实时预览均仅在浏览器本地执行，不上传服务器；仅当您主动执行 npm 安装外部包或导入外部 Git 仓库时才需要联网。' : 'Creating a New Project from built-in templates, editing files, browser-local Git, terminal commands, and live preview all run strictly browser-local without server uploads. Network access is only used when you explicitly run npm install or import an external Git repository.')}</p>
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
<nav class="vivari-legal" aria-label="Legal">
  <a href="/terms?lang=${locale === 'zh' ? 'zh-CN' : 'en'}">${text(copy.termsLink)}</a>
  <a href="/privacy?lang=${locale === 'zh' ? 'zh-CN' : 'en'}">${text(copy.privacyLink)}</a>
</nav>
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
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${text(copy.embedTitle)}</title>
<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;background:#101418;color:#e8eef4}main{max-width:36rem;margin:0 auto;padding:2rem 1.25rem}.vivari-head{display:flex;align-items:center;justify-content:space-between;gap:12px}h1{font-size:1.35rem;margin:0 0 0.4rem}p{color:#9fb2c5}[data-vivari-runtime-status]{font-size:0.9rem;color:#c9d6e2;border:1px solid #232c36;border-radius:8px;padding:0.6rem 0.8rem}[data-vivari-console]{font-family:ui-monospace,monospace;font-size:0.8rem;background:#0b0f13;border:1px solid #232c36;border-radius:8px;padding:0.6rem 0.8rem;min-height:4rem;white-space:pre-wrap}[data-vivari-isolation-fallback]{font-size:0.85rem;color:#d6a24a}code{background:#1d242c;padding:0.1em 0.4em;border-radius:4px}a{color:#7fb2ff}.lang-pill{font-size:0.82rem;border:1px solid #2b3846;border-radius:999px;padding:3px 10px;text-decoration:none;white-space:nowrap;flex-shrink:0}</style>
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

export type VivariLegalDoc = 'terms' | 'privacy';

interface VivariLegalCopy {
  readonly title: string;
  readonly lead: string;
  readonly s1Title: string;
  readonly s1Body: string;
  readonly s2Title: string;
  readonly s2Body: string;
  readonly s3Title: string;
  readonly s3Body: string;
  readonly backToStudio: string;
  readonly siblingLabel: string;
  readonly siblingPath: string;
  readonly langToggleLabel: string;
  readonly langToggleQuery: string;
}

const VIVARI_LEGAL_COPY: Readonly<Record<VivariLegalDoc, Readonly<Record<VivariShellLocale, Readonly<VivariLegalCopy>>>>> = Object.freeze({
  terms: Object.freeze({
    en: Object.freeze({
      title: 'Vivari Terms of Service',
      lead: 'Brand-neutral terms for the standalone Vivari browser workspace and preview runtime.',
      s1Title: '1. Browser-Local Execution Sandbox',
      s1Body: 'Vivari executes workspace code and previews inside browser-local isolation and a clientId-routed preview Service Worker.',
      s2Title: '2. Acceptable Use',
      s2Body: 'Do not use Vivari to bypass origin isolation, probe unauthorized hosts, distribute malware, or conduct abusive automation.',
      s3Title: '3. Export & Responsibility',
      s3Body: 'You retain responsibility for the projects you author, run, and export from the Vivari Studio.',
      backToStudio: 'Return to Vivari Studio',
      siblingLabel: 'Privacy Policy',
      siblingPath: '/privacy?lang=en',
      langToggleLabel: '中文',
      langToggleQuery: '/terms?lang=zh-CN',
    }),
    zh: Object.freeze({
      title: 'Vivari 服务条款',
      lead: '面向独立 Vivari 浏览器工作台与预览运行时的中立服务条款。',
      s1Title: '1. 浏览器本地执行沙盒',
      s1Body: 'Vivari 在浏览器本地隔离环境与按 clientId 路由的预览 Service Worker 中运行工作区代码与实时预览。',
      s2Title: '2. 合理使用',
      s2Body: '禁止利用 Vivari 绕过同源隔离、探测未授权主机、分发恶意代码或实施滥用性自动化行为。',
      s3Title: '3. 导出与责任边界',
      s3Body: '您对其在 Vivari 工作台中编写、运行和导出的项目内容承担相应责任。',
      backToStudio: '返回 Vivari 工作台',
      siblingLabel: '隐私政策',
      siblingPath: '/privacy?lang=zh-CN',
      langToggleLabel: 'EN',
      langToggleQuery: '/terms?lang=en',
    }),
  }),
  privacy: Object.freeze({
    en: Object.freeze({
      title: 'Vivari Privacy Policy',
      lead: 'Local-first privacy disclosure for the Vivari Studio and isolated preview worker.',
      s1Title: '1. Local-First Workspace Storage',
      s1Body: 'Project files, terminal state, and preview bindings stay in your browser-local kernel unless you explicitly connect an external host.',
      s2Title: '2. Minimal Locale Preference',
      s2Body: 'When you switch languages via ?lang=, Vivari sets an optional aiapp_locale cookie solely to remember your preferred UI language.',
      s3Title: '3. Zero Third-Party Tracking',
      s3Body: 'Vivari legal and shell pages ship zero third-party analytics or advertising trackers.',
      backToStudio: 'Return to Vivari Studio',
      siblingLabel: 'Terms of Service',
      siblingPath: '/terms?lang=en',
      langToggleLabel: '中文',
      langToggleQuery: '/privacy?lang=zh-CN',
    }),
    zh: Object.freeze({
      title: 'Vivari 隐私政策',
      lead: '面向 Vivari 工作台与隔离预览 Worker 的本地优先隐私说明。',
      s1Title: '1. 本地优先的工作区存储',
      s1Body: '除非您主动连接外部宿主，否则项目文件、终端状态与预览绑定均保存在浏览器本地内核中。',
      s2Title: '2. 最小化语言偏好',
      s2Body: '当您通过 ?lang= 切换语言时，Vivari 仅写入用于记忆界面语言偏好的 aiapp_locale Cookie。',
      s3Title: '3. 零第三方追踪',
      s3Body: 'Vivari 静态外壳与法律文档页面不包含任何第三方统计或广告追踪脚本。',
      backToStudio: '返回 Vivari 工作台',
      siblingLabel: '服务条款',
      siblingPath: '/terms?lang=zh-CN',
      langToggleLabel: 'EN',
      langToggleQuery: '/privacy?lang=en',
    }),
  }),
});

export interface VivariLegalDisclosureEnv {
  readonly COMPLIANCE_HUB_ORIGIN?: string;
  readonly OPERATOR_LEGAL_NAME?: string;
  readonly OPERATOR_ADDRESS?: string;
  readonly OPERATOR_SUPPORT_EMAIL?: string;
}

function readSafeVivariField(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen || CONTROL_CHARS_RE.test(trimmed)) return undefined;
  return trimmed;
}

const SAFE_VIVARI_EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

function readSafeVivariSupportEmail(raw: unknown): string | undefined {
  const val = readSafeVivariField(raw, 254);
  if (!val || !SAFE_VIVARI_EMAIL_RE.test(val)) return undefined;
  return val;
}

function safeVivariHubOrigin(raw: unknown): string | undefined {
  const val = readSafeVivariField(raw, 256);
  if (!val) return undefined;
  try {
    const parsed = new URL(val);
    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host.endsWith('.localhost');
    if (
      (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function buildDocsPage(locale: VivariShellLocale, canonicalUrl?: string): string {
  const isZh = locale === 'zh';
  const lang = isZh ? 'zh-CN' : 'en';
  const text = (value: string): string => escapeHtml(value);
  const title = isZh ? 'Vivari 工作台 — 文档与运行时说明' : 'Vivari Studio — Documentation & Runtime';
  const lead = isZh
    ? '浏览器本地全栈 IDE、隔离预览 Service Worker 与免费本地执行说明。'
    : 'Browser-local full-stack IDE, clientId-routed preview Service Worker, and local runtime notes.';
  const ogImageUrl =
    canonicalUrl && canonicalUrl.trim() !== ''
      ? (() => {
          try {
            return `${new URL(canonicalUrl).origin}/og-image.svg`;
          } catch {
            return '';
          }
        })()
      : '';
  const canonicalTags =
    canonicalUrl && canonicalUrl.trim() !== ''
      ? `\n<link rel="canonical" href="${text(canonicalUrl)}">\n<link rel="alternate" hreflang="en" href="${text(`${canonicalUrl}?lang=en`)}">\n<link rel="alternate" hreflang="zh-CN" href="${text(`${canonicalUrl}?lang=zh-CN`)}">\n<link rel="alternate" hreflang="x-default" href="${text(canonicalUrl)}">\n<meta property="og:url" content="${text(canonicalUrl)}">${ogImageUrl ? `\n<meta property="og:image" content="${text(ogImageUrl)}">\n<meta name="twitter:image" content="${text(ogImageUrl)}">` : ''}`
      : '';
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/favicon.ico">
<meta name="description" content="${text(lead)}">
<meta name="robots" content="index, follow">
<meta property="og:type" content="website">
<meta property="og:title" content="${text(title)}">
<meta property="og:description" content="${text(lead)}">
<meta name="twitter:card" content="${ogImageUrl ? 'summary_large_image' : 'summary'}">
<meta name="twitter:title" content="${text(title)}">
<meta name="twitter:description" content="${text(lead)}">${canonicalTags}
<title>${text(title)}</title>
<style>*,*::before,*::after{box-sizing:border-box}body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;background:#101418;color:#e8eef4;line-height:1.65}main{max-width:min(48rem,100%);margin:0 auto;padding:2.5rem 1.25rem;overflow-wrap:anywhere;word-break:break-word}.vivari-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;max-width:100%}h1{font-size:1.5rem;margin:0 0 .4rem;max-width:100%;overflow-wrap:anywhere;word-break:break-word}p{max-width:100%;overflow-wrap:anywhere;word-break:break-word}p.lead{color:#9fb2c5;margin-top:0}section{border:1px solid #232c36;border-radius:12px;padding:1rem 1.25rem;margin:1rem 0;max-width:100%;overflow-wrap:anywhere;word-break:break-word}h2{font-size:1.05rem;margin:0 0 .4rem;max-width:100%;overflow-wrap:anywhere;word-break:break-word}code{background:#1d242c;padding:.1em .4em;border-radius:4px;max-width:100%;overflow-wrap:anywhere;word-break:break-word}a{color:#7fb2ff;max-width:100%;overflow-wrap:anywhere;word-break:break-word}.lang-pill{font-size:.82rem;border:1px solid #2b3846;border-radius:999px;padding:3px 10px;text-decoration:none;white-space:nowrap;flex-shrink:0}nav{display:flex;gap:14px;flex-wrap:wrap;margin-top:1.5rem;padding-top:1rem;border-top:1px solid #232c36;font-size:.88rem;max-width:100%}</style>
</head>
<body>
<main>
<div class="vivari-head"><h1>${text(title)}</h1><a class="lang-pill" href="/docs?lang=${isZh ? 'en' : 'zh-CN'}">${isZh ? 'EN' : '中文'}</a></div>
<p class="lead">${text(lead)}</p>
<section><h2>${text(isZh ? '1. 浏览器本地执行、新建项目边界与定价说明' : '1. Browser-Local Execution, New Project Boundary & Pricing')}</h2><p>${text(isZh ? 'Vivari 工作台的所有代码编辑、终端命令与实时预览均运行在您的浏览器本地沙盒中（Cross-Origin Isolated），独立本地使用免费，不消耗云端计费积分。' : 'All editing, terminal commands, and live previews in Vivari Studio execute locally inside your browser sandbox (cross-origin isolated). Standalone browser-local execution is free and consumes zero cloud billing credits.')}</p><p>${text(isZh ? '新建项目边界：从内置模板（如 Static、Vite 等）创建项目、文件搜索、浏览器内 Git 初始化与本地预览仅在本机浏览器运行；仅当您手动启用 npm 自动安装外部依赖或导入外部远程仓库时，才会发起外部网络请求。' : 'New Project boundary: creating projects from built-in templates (such as Static or Vite), file search, in-browser Git init, and local preview run strictly locally in the browser. Network requests are only used when you opt into npm package installation or external remote repository imports.')}</p></section>
<section><h2>${text(isZh ? '2. 预览路由、嵌入式 postMessage 桥接协议与视口建议' : '2. Preview Routing, Embed postMessage Protocol & Viewport')}</h2><p>${text(isZh ? '开发服务器通过同源 Service Worker（/sw.js）按 clientId 路由隔离预览；代理或第三方宿主可通过 ' : 'Dev servers route through the same-origin Service Worker (/sw.js) isolated by clientId. Agents and external hosts can integrate via ')}<code>/embed/</code>${text(isZh ? ' 与 ' : ' and ')}<code>/embed/bridge.js</code>${text(isZh ? '（默认 Fail-Closed：未配置 allowedParentOrigins 时拒绝嵌入）。桥接通道使用 ' : ' (fail-closed by default when allowedParentOrigins is empty). The bridge uses the ')}<code>vivari-embed/1</code>${text(isZh ? ' postMessage 协议，父页面须在 URL 携带 32 位十六进制 ' : ' postMessage protocol with a 32-hex ')}<code>?handshake=&lt;nonce&gt;</code>${text(isZh ? ' 参数完成双向握手，支持 ' : ' query nonce for mutual handshake, supporting ')}<code>sync-files</code>${text(isZh ? '、' : ', ')}<code>run-command</code>${text(isZh ? '、' : ', ')}<code>cancel-command</code>${text(isZh ? '、' : ', ')}<code>preview-status</code>${text(isZh ? ' 与 ' : ', and ')}<code>read-console</code>${text(isZh ? ' 消息。为获得最佳多窗格 IDE 与终端体验，建议在宽度 ≥ 1024px 的桌面浏览器中使用（IDE 内部菜单当前为英文）。' : ' messages. For the best multi-pane IDE and terminal experience, a desktop viewport (1024px+ width) is recommended.')}</p></section>
<section><h2>${text(isZh ? '3. 开源组件与许可归属' : '3. Open-Source Components & License Attributions')}</h2><p>${text(isZh ? 'Vivari 工作台集成了以下核心开源组件：' : 'Vivari Studio bundles the following core open-source components:')}</p><ul><li><a href="https://github.com/microsoft/monaco-editor/blob/main/LICENSE.txt" target="_blank" rel="noopener noreferrer">Monaco Editor</a> — MIT License</li><li><a href="https://github.com/xtermjs/xterm.js/blob/master/LICENSE" target="_blank" rel="noopener noreferrer">xterm.js</a> — MIT License</li><li><a href="https://github.com/vitejs/vite/blob/main/LICENSE" target="_blank" rel="noopener noreferrer">Vite</a> — MIT License</li><li>${text(isZh ? '浏览器本地 WASM / Node 兼容运行时垫片 — 详见服务条款' : 'Browser-local WASM / Node compatibility shims — see Terms of Service')}</li></ul></section>
<nav aria-label="Docs navigation">
  <a href="/studio/?lang=${lang}">${text(isZh ? '打开 Vivari 工作台' : 'Open Vivari Studio')}</a>
  <a href="/terms?lang=${lang}">${text(isZh ? '服务条款' : 'Terms of Service')}</a>
  <a href="/privacy?lang=${lang}">${text(isZh ? '隐私政策' : 'Privacy Policy')}</a>
</nav>
</main>
</body>
</html>
`;
}

export function buildLegalPage(
  doc: VivariLegalDoc,
  locale: VivariShellLocale,
  canonicalUrl?: string,
  env?: VivariLegalDisclosureEnv,
): string {
  const copy = VIVARI_LEGAL_COPY[doc][locale];
  const isZh = locale === 'zh';
  const lang = isZh ? 'zh-CN' : 'en';
  const text = (value: string): string => escapeHtml(value);
  const operatorName = readSafeVivariField(env?.OPERATOR_LEGAL_NAME, 160);
  const operatorAddress = readSafeVivariField(env?.OPERATOR_ADDRESS, 280);
  const supportEmail = readSafeVivariSupportEmail(env?.OPERATOR_SUPPORT_EMAIL);
  const hub = safeVivariHubOrigin(env?.COMPLIANCE_HUB_ORIGIN);
  const effectiveLine = isZh ? '生效日期：2026-01-01' : 'Effective Date: 2026-01-01';
  const emailLinkHtml = supportEmail
    ? `<a href="mailto:${text(supportEmail)}">${text(supportEmail)}</a>`
    : '';
  const hubSupportLinkHtml = hub
    ? `<a href="${text(`${hub}/support?lang=${isZh ? 'zh' : 'en'}`)}">${text(isZh ? '支持与合规中心' : 'Support & Compliance Center')}</a>`
    : '';
  const contactPartZh =
    emailLinkHtml && hubSupportLinkHtml
      ? `客服与隐私/DMCA 联系：${emailLinkHtml} · ${hubSupportLinkHtml}。`
      : emailLinkHtml
        ? `客服与隐私/DMCA 联系邮箱：${emailLinkHtml}。`
        : hubSupportLinkHtml
          ? `隐私导出/删除（GDPR/CCPA/PIPL）与合规支持入口：${hubSupportLinkHtml}。`
          : '当前自托管实例尚未配置对外支持邮箱或合规中心；部署运营方可通过环境变量 <code>OPERATOR_SUPPORT_EMAIL</code> 或 <code>COMPLIANCE_HUB_ORIGIN</code> 配置隐私与滥用举报渠道。';
  const contactPartEn =
    emailLinkHtml && hubSupportLinkHtml
      ? `Support, privacy (GDPR/CCPA/PIPL), &amp; DMCA contact: ${emailLinkHtml} · ${hubSupportLinkHtml}. `
      : emailLinkHtml
        ? `Support, privacy (GDPR/CCPA/PIPL), &amp; DMCA contact: ${emailLinkHtml}. `
        : hubSupportLinkHtml
          ? `Support, privacy (GDPR/CCPA/PIPL), &amp; compliance inquiries: ${hubSupportLinkHtml}. `
          : 'No support email or compliance hub is configured on this self-hosted deployment yet; the deployment operator configures privacy and abuse contacts via <code>OPERATOR_SUPPORT_EMAIL</code> and/or <code>COMPLIANCE_HUB_ORIGIN</code>. ';
  const operatorBodyHtml = isZh
    ? `${text(
        operatorName
          ? `运营主体：${operatorName}${operatorAddress ? `（注册地址：${operatorAddress}）` : ''}。`
          : '运营主体：独立部署的 Vivari 工作台实例（由部署方负责运营与合规）。',
      )}${contactPartZh}${text('本工作台包含 Monaco Editor (MIT)、xterm.js (MIT) 与 Vite (MIT) 等开源组件，完整许可与嵌入协议见 ')}<a href="/docs?lang=${lang}">/docs</a>。`
    : `${text(
        operatorName
          ? `Operating entity: ${operatorName}${operatorAddress ? ` (Address: ${operatorAddress})` : ''}. `
          : 'Operating entity: Independently operated Vivari Studio deployment. ',
      )}${contactPartEn}${text('Includes open-source components such as Monaco Editor (MIT), xterm.js (MIT), and Vite (MIT); full attributions and embed specs are published at ')}<a href="/docs?lang=${lang}">/docs</a>.`;
  const hubLinkLabel =
    doc === 'terms'
      ? isZh
        ? '查看平台服务条款'
        : 'View Platform Terms'
      : isZh
        ? '查看平台隐私政策'
        : 'View Platform Privacy Policy';
  const hubBanner = hub
    ? isZh
      ? `<p class="hub-banner">完整平台商户披露、计费退款与合规中心：<a href="${text(`${hub}/${doc}?lang=zh`)}">${text(hubLinkLabel)}</a></p>`
      : `<p class="hub-banner">Full platform merchant, billing, refund, and compliance hub: <a href="${text(`${hub}/${doc}?lang=en`)}">${text(hubLinkLabel)}</a></p>`
    : '';
  const ogImageUrl =
    canonicalUrl && canonicalUrl.trim() !== ''
      ? (() => {
          try {
            return `${new URL(canonicalUrl).origin}/og-image.svg`;
          } catch {
            return '';
          }
        })()
      : '';
  const canonicalTags =
    canonicalUrl && canonicalUrl.trim() !== ''
      ? `\n<link rel="canonical" href="${text(canonicalUrl)}">\n<link rel="alternate" hreflang="en" href="${text(`${canonicalUrl}?lang=en`)}">\n<link rel="alternate" hreflang="zh-CN" href="${text(`${canonicalUrl}?lang=zh-CN`)}">\n<link rel="alternate" hreflang="x-default" href="${text(canonicalUrl)}">\n<meta property="og:url" content="${text(canonicalUrl)}">${ogImageUrl ? `\n<meta property="og:image" content="${text(ogImageUrl)}">\n<meta name="twitter:image" content="${text(ogImageUrl)}">` : ''}`
      : '';
  return `<!doctype html>
<html lang="${locale}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="/favicon.ico">
<meta name="description" content="${text(copy.lead)}">
<meta name="robots" content="index, follow">
<meta property="og:type" content="website">
<meta property="og:title" content="${text(copy.title)}">
<meta property="og:description" content="${text(copy.lead)}">
<meta name="twitter:card" content="${ogImageUrl ? 'summary_large_image' : 'summary'}">
<meta name="twitter:title" content="${text(copy.title)}">
<meta name="twitter:description" content="${text(copy.lead)}">${canonicalTags}
<title>${text(copy.title)}</title>
<style>*,*::before,*::after{box-sizing:border-box}body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;background:#101418;color:#e8eef4;line-height:1.65}main{max-width:min(48rem,100%);margin:0 auto;padding:2.5rem 1.25rem;overflow-wrap:anywhere;word-break:break-word}.vivari-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;max-width:100%}h1{font-size:1.55rem;margin:0 0 0.4rem;max-width:100%;overflow-wrap:anywhere;word-break:break-word}p{max-width:100%;overflow-wrap:anywhere;word-break:break-word}p.lead{color:#9fb2c5;margin-top:0}.meta{color:#7c90a5;font-size:.85rem;margin:-.3rem 0 1rem}.hub-banner{border:1px solid rgba(127,178,255,.4);background:rgba(59,130,246,.12);border-radius:10px;padding:.75rem 1rem;margin-bottom:1rem;font-size:.9rem;max-width:100%;overflow-wrap:anywhere;word-break:break-word}section{border:1px solid #232c36;border-radius:12px;padding:1rem 1.25rem;margin:1rem 0;max-width:100%;overflow-wrap:anywhere;word-break:break-word}h2{font-size:1.05rem;margin:0 0 0.4rem;max-width:100%;overflow-wrap:anywhere;word-break:break-word}code{background:#1d242c;padding:.1em .4em;border-radius:4px;max-width:100%;overflow-wrap:anywhere;word-break:break-word}a{color:#7fb2ff;max-width:100%;overflow-wrap:anywhere;word-break:break-word}.lang-pill{font-size:0.82rem;border:1px solid #2b3846;border-radius:999px;padding:3px 10px;text-decoration:none;white-space:nowrap;flex-shrink:0}.vivari-legal{display:flex;gap:14px;flex-wrap:wrap;margin-top:1.5rem;padding-top:1rem;border-top:1px solid #232c36;font-size:0.88rem;max-width:100%}</style>
</head>
<body>
<main>
<div class="vivari-head"><h1>${text(copy.title)}</h1><a class="lang-pill" href="${text(copy.langToggleQuery)}" data-testid="vivari-lang-toggle">${text(copy.langToggleLabel)}</a></div>
<p class="lead">${text(copy.lead)}</p>
<p class="meta">${text(effectiveLine)}</p>
${hubBanner}
<section><h2>${text(copy.s1Title)}</h2><p>${text(copy.s1Body)}</p></section>
<section><h2>${text(copy.s2Title)}</h2><p>${text(copy.s2Body)}</p></section>
<section><h2>${text(copy.s3Title)}</h2><p>${text(copy.s3Body)}</p></section>
<section><h2>${text(isZh ? '4. 运营主体、数据权利（GDPR/PIPL）与开源归属' : '4. Operator, Data Rights (GDPR/PIPL) & Open-Source Notices')}</h2><p>${operatorBodyHtml}</p></section>
<nav class="vivari-legal" aria-label="Legal">
  <a href="/studio/?lang=${lang}">${text(copy.backToStudio)}</a>
  <a href="/docs?lang=${lang}">${text(isZh ? '文档与定价' : 'Docs & Pricing')}</a>
  <a href="${text(copy.siblingPath)}">${text(copy.siblingLabel)}</a>
</nav>
</main>
</body>
</html>
`;
}
