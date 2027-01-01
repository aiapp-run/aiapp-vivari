import { EMBED_ALLOWED_ORIGINS_VAR, VIVARI_HEADER_POLICY, methodNotAllowedHeaders, parseEmbedAllowedOrigins } from './headers.ts';
import { buildEmbedBridgeScript, EMBED_BRIDGE_SCRIPT_PATH, EMBED_RUNTIME_CONFIG_PATH } from './embed-bridge-script.ts';
import { VIVARI_EMBED_PROTOCOL_VERSION } from './embed-bridge.ts';
import { buildPreviewLauncherScript, PREVIEW_LAUNCHER_SCRIPT_PATH } from './preview-launcher-script.ts';
import { buildPreviewServiceWorkerScript } from './preview-sw-script.ts';
import { buildStudioMobileShellScript, STUDIO_MOBILE_SHELL_SCRIPT_PATH } from './studio-mobile-shell-script.ts';
import { buildDocsPage, buildEmbedShell, buildLegalPage, buildStudioShell, escapeHtml, normalizeShellLocaleTag, readCookieShellLocale, resolveShellLocale, type VivariLegalDisclosureEnv, type VivariShellLocale } from './shells.ts';

export interface StudioAssetsFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface VivariSiteEnv extends VivariLegalDisclosureEnv {
  readonly VIVARI_EMBED_ALLOWED_ORIGINS?: unknown;
  readonly ASSETS?: StudioAssetsFetcher;
}

function withHeaders(body: string, status: number, headers: Readonly<Record<string, string>>): Response {
  return new Response(body, { status, headers });
}

function buildLocaleResponseHeaders(
  request: Request,
  url: URL,
  base: Readonly<Record<string, string>>,
): Record<string, string> {
  const rawLangQuery = url.searchParams.get('lang') ?? url.searchParams.get('locale');
  const normalizedLangQuery = normalizeShellLocaleTag(rawLangQuery);
  const rawCookie = request.headers.get('cookie');
  const hasLocaleCookie = readCookieShellLocale(rawCookie) !== null;
  const out: Record<string, string> = { ...base, vary: 'Accept-Language, Cookie' };
  if (normalizedLangQuery !== null) {
    const canonical = normalizedLangQuery === 'zh' ? 'zh-CN' : 'en';
    const domainAttr = url.hostname.endsWith('.aiapp.run') && url.hostname !== 'aiapp.run' ? '; Domain=.aiapp.run' : '';
    const secureAttr = url.protocol === 'https:' ? '; Secure' : '';
    out['set-cookie'] = `aiapp_locale=${canonical}; Path=/; SameSite=Lax; Max-Age=31536000${domainAttr}${secureAttr}`;
    out['cache-control'] = 'private, no-store';
  } else if (hasLocaleCookie) {
    out['cache-control'] = 'private, no-store';
  }
  return out;
}

export function handleVivariSiteRequest(request: Request, env: VivariSiteEnv): Response {
  const url = new URL(request.url);
  const pathname = url.pathname;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return withHeaders('Method Not Allowed', 405, methodNotAllowedHeaders('GET, HEAD'));
  }
  const bodyFor = (body: string): string => (request.method === 'HEAD' ? '' : body);
  if (pathname === '/health') {
    return withHeaders(
      bodyFor(JSON.stringify({ ok: true, app: 'vivari' }) + '\n'),
      200,
      { ...VIVARI_HEADER_POLICY.baseline, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    );
  }
  if (pathname === '/sw.js') {
    return withHeaders(bodyFor(buildPreviewServiceWorkerScript()), 200, VIVARI_HEADER_POLICY.serviceWorker);
  }
  if (pathname === PREVIEW_LAUNCHER_SCRIPT_PATH) {
    return withHeaders(bodyFor(buildPreviewLauncherScript()), 200, {
      ...VIVARI_HEADER_POLICY.baseline,
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-store',
    });
  }
  if (pathname === STUDIO_MOBILE_SHELL_SCRIPT_PATH) {
    return withHeaders(bodyFor(buildStudioMobileShellScript()), 200, {
      ...VIVARI_HEADER_POLICY.baseline,
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-embedder-policy': 'require-corp',
      'cross-origin-resource-policy': 'same-origin',
      'content-type': 'text/javascript; charset=utf-8',
      'cache-control': 'no-store',
    });
  }
  const rawLangQuery = url.searchParams.get('lang') ?? url.searchParams.get('locale');
  const normalizedLangQuery = normalizeShellLocaleTag(rawLangQuery);
  const rawCookie = request.headers.get('cookie');
  const hasLocaleCookie = readCookieShellLocale(rawCookie) !== null;
  const locale = resolveShellLocale(
    normalizedLangQuery,
    request.headers.get('accept-language'),
    rawCookie,
  );
  const queryLocaleHeaders = (base: Readonly<Record<string, string>>): Record<string, string> => {
    const out: Record<string, string> = { ...base, vary: 'Accept-Language, Cookie' };
    if (normalizedLangQuery !== null) {
      const canonical = normalizedLangQuery === 'zh' ? 'zh-CN' : 'en';
      const domainAttr = url.hostname.endsWith('.aiapp.run') && url.hostname !== 'aiapp.run' ? '; Domain=.aiapp.run' : '';
      const secureAttr = url.protocol === 'https:' ? '; Secure' : '';
      out['set-cookie'] = `aiapp_locale=${canonical}; Path=/; SameSite=Lax; Max-Age=31536000${domainAttr}${secureAttr}`;
      out['cache-control'] = 'private, no-store';
    } else if (hasLocaleCookie) {
      out['cache-control'] = 'private, no-store';
    }
    return out;
  };
  if (pathname === '/' || pathname === '/studio' || pathname.startsWith('/studio/')) {
    const canonicalUrl = `${url.origin}/studio/`;
    return withHeaders(
      bodyFor(buildStudioShell(locale, canonicalUrl)),
      200,
      queryLocaleHeaders({ ...VIVARI_HEADER_POLICY.studio, link: `<${canonicalUrl}>; rel="canonical"`, 'content-type': 'text/html; charset=utf-8' }),
    );
  }
  if (pathname === '/favicon.ico' || pathname === '/og-image.svg') {
    const svg =
      pathname === '/favicon.ico'
        ? '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#101418"/><text x="16" y="22" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="700" font-size="18" fill="#7FB2FF">V</text></svg>'
        : '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="#101418"/><rect x="64" y="64" width="1072" height="502" rx="28" fill="#161C24" stroke="#2B3846" stroke-width="2"/><text x="120" y="275" font-family="system-ui,sans-serif" font-weight="700" font-size="68" fill="#E8EEF4">Vivari Studio</text><text x="120" y="350" font-family="system-ui,sans-serif" font-size="30" fill="#9FB2C5">Browser-Local Full-Stack IDE, Terminal &amp; Live Preview</text></svg>';
    return withHeaders(bodyFor(svg), 200, {
      ...VIVARI_HEADER_POLICY.baseline,
      'cross-origin-resource-policy': 'same-origin',
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'public, max-age=86400',
    });
  }
  if (pathname === '/robots.txt' || pathname === '/sitemap.xml') {
    const isRobots = pathname === '/robots.txt';
    const content = isRobots
      ? `User-agent: *\nAllow: /\nSitemap: ${url.origin}/sitemap.xml\n`
      : `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${url.origin}/studio/</loc></url>\n  <url><loc>${url.origin}/docs</loc></url>\n  <url><loc>${url.origin}/terms</loc></url>\n  <url><loc>${url.origin}/privacy</loc></url>\n</urlset>\n`;
    return withHeaders(bodyFor(content), 200, {
      ...VIVARI_HEADER_POLICY.baseline,
      'content-type': isRobots ? 'text/plain; charset=utf-8' : 'application/xml; charset=utf-8',
      'cache-control': 'public, max-age=300',
    });
  }
  if (pathname === '/docs' || pathname === '/pricing') {
    const baseUrl = `${url.origin}/docs`;
    const canonicalUrl = normalizedLangQuery === 'zh' ? `${baseUrl}?lang=zh-CN` : baseUrl;
    return withHeaders(
      bodyFor(buildDocsPage(locale, canonicalUrl)),
      200,
      queryLocaleHeaders({
        ...VIVARI_HEADER_POLICY.baseline,
        link: `<${canonicalUrl}>; rel="canonical"`,
        'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'x-frame-options': 'DENY',
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=300',
      }),
    );
  }
  if (pathname === '/terms' || pathname === '/privacy') {
    const doc = pathname === '/terms' ? 'terms' : 'privacy';
    const baseUrl = `${url.origin}/${doc}`;
    const canonicalUrl = normalizedLangQuery === 'zh' ? `${baseUrl}?lang=zh-CN` : baseUrl;
    return withHeaders(
      bodyFor(buildLegalPage(doc, locale, canonicalUrl, env)),
      200,
      queryLocaleHeaders({
        ...VIVARI_HEADER_POLICY.baseline,
        link: `<${canonicalUrl}>; rel="canonical"`,
        'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'x-frame-options': 'DENY',
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'public, max-age=300',
      }),
    );
  }
  if (pathname === '/embed' || pathname.startsWith('/embed/')) {
    const allowedOrigins = parseEmbedAllowedOrigins(env?.[EMBED_ALLOWED_ORIGINS_VAR]);
    const embedHeaders = { ...VIVARI_HEADER_POLICY.embed(allowedOrigins) };
    if (pathname === EMBED_BRIDGE_SCRIPT_PATH) {
      return withHeaders(bodyFor(buildEmbedBridgeScript()), 200, {
        ...embedHeaders,
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      });
    }
    if (pathname === EMBED_RUNTIME_CONFIG_PATH) {
      return withHeaders(
        bodyFor(JSON.stringify({ protocol: VIVARI_EMBED_PROTOCOL_VERSION, allowedParentOrigins: allowedOrigins }) + '\n'),
        200,
        { ...embedHeaders, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      );
    }
    return withHeaders(
      bodyFor(buildEmbedShell(locale)),
      200,
      queryLocaleHeaders({ ...embedHeaders, 'content-type': 'text/html; charset=utf-8' }),
    );
  }
  return withHeaders(bodyFor('Not Found\n'), 404, {
    ...VIVARI_HEADER_POLICY.baseline,
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
  });
}

const STATIC_PASSTHROUGH_PREFIXES = ['/embed'] as const;
const STATIC_PASSTHROUGH_PATHS = new Set([
  '/health',
  '/robots.txt',
  '/sitemap.xml',
  '/favicon.ico',
  '/og-image.svg',
  '/terms',
  '/privacy',
  '/docs',
  '/pricing',
  STUDIO_MOBILE_SHELL_SCRIPT_PATH,
]);

const MAX_STUDIO_HTML_BYTES = 512 * 1024;

async function readBoundedUtf8Text(response: Response, maxBytes: number): Promise<string | null> {
  const rawLength = response.headers.get('content-length');
  if (rawLength !== null) {
    const parsedLength = Number(rawLength.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
  }
  if (response.body === null) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(combined);
  } catch {
    return null;
  }
}

function enhanceStudioAssetHtml(html: string, locale: VivariShellLocale, origin: string, pathname = '/'): string {
  const isZh = locale === 'zh';
  const langTag = isZh ? 'zh-CN' : 'en';
  const canonicalUrl = `${origin}/studio/`;
  const toggleBase = pathname === '/studio' || pathname.startsWith('/studio/') ? '/studio/' : '/';
  const title = isZh ? 'Vivari 工作台 — 浏览器全栈 IDE' : 'Vivari Studio — Browser Full-Stack IDE';
  const desc = isZh
    ? 'Vivari 浏览器本地全栈工作台：同源 IDE、终端与实时预览。'
    : 'Browser-local full-stack workspace: integrated IDE, terminal, and live preview in one origin.';
  const ogImageUrl = `${origin}/og-image.svg`;
  const seoMetaHead =
    `\n  <meta name="description" content="${escapeHtml(desc)}" />` +
    `\n  <meta name="robots" content="index, follow" />` +
    `\n  <link rel="canonical" href="${escapeHtml(canonicalUrl)}" />` +
    `\n  <meta property="og:type" content="website" />` +
    `\n  <meta property="og:title" content="${escapeHtml(title)}" />` +
    `\n  <meta property="og:description" content="${escapeHtml(desc)}" />` +
    `\n  <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />` +
    `\n  <meta property="og:image" content="${escapeHtml(ogImageUrl)}" />` +
    `\n  <meta name="twitter:card" content="summary_large_image" />` +
    `\n  <meta name="twitter:title" content="${escapeHtml(title)}" />` +
    `\n  <meta name="twitter:description" content="${escapeHtml(desc)}" />` +
    `\n  <meta name="twitter:image" content="${escapeHtml(ogImageUrl)}" />\n`;
  const styleHead =
    `\n  <style id="vivari-site-shell-enhancements">` +
    `html,body{height:100%;height:100dvh;margin:0;max-width:100vw;overflow:hidden}` +
    `body{display:flex!important;flex-direction:column!important}` +
    `#root{position:relative;flex:1 1 0%!important;min-height:0!important;height:auto!important;width:100%!important;max-width:100vw;overflow:hidden}` +
    `.vivari-sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}` +
    `.vivari-mobile-panel-switcher{display:none;flex:0 0 auto;width:100%;max-width:100vw;box-sizing:border-box;background:#101418;border-top:1px solid rgba(148,163,184,.28);padding:4px 6px;gap:4px}` +
    `.vivari-mobile-panel-tab{flex:1 1 0%;min-width:0;appearance:none;border:1px solid rgba(148,163,184,.24);border-radius:6px;background:rgba(30,41,59,.55);color:#cbd5e1;font:600 12px/1.3 system-ui,-apple-system,sans-serif;padding:7px 4px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}` +
    `.vivari-mobile-panel-tab[aria-selected="true"]{background:#2563eb;border-color:#60a5fa;color:#ffffff}` +
    `.vivari-mobile-panel-tab:focus-visible{outline:2px solid #60a5fa;outline-offset:1px}` +
    `.vivari-site-footer-pill{position:relative;inset:auto;flex:0 0 auto;z-index:50;display:flex;align-items:center;justify-content:flex-end;gap:6px 10px;flex-wrap:wrap;width:100%;max-width:100vw;box-sizing:border-box;padding:5px 10px;border-top:1px solid rgba(148,163,184,.28);font:500 11px/1.35 system-ui,-apple-system,sans-serif;background:rgba(16,20,24,.96);color:#9fb2c5}` +
    `.vivari-site-footer-pill > span{min-width:0;overflow-wrap:anywhere}` +
    `.vivari-site-footer-links{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;white-space:nowrap}` +
    `.vivari-site-footer-sep{opacity:.45;user-select:none}` +
    `.vivari-site-compact-boundary{display:none;align-items:center;gap:3px;flex:0 0 auto;appearance:none;border:1px solid rgba(148,163,184,.3);border-radius:999px;background:rgba(30,41,59,.65);color:#cbd5e1;font:500 10px/1.2 system-ui,-apple-system,sans-serif;padding:2px 6px;cursor:pointer;white-space:nowrap}` +
    `.vivari-site-compact-boundary:focus-visible{outline:2px solid #60a5fa;outline-offset:1px}` +
    `.vivari-site-footer-pill a{color:#7fb2ff;text-decoration:none;white-space:nowrap}` +
    `.vivari-site-footer-pill a:hover{text-decoration:underline}` +
    `.vivari-site-footer-pill a:focus-visible{outline:2px solid #60a5fa;outline-offset:2px;border-radius:3px}` +
    `#root > div > div.h-10.border-b [data-vivari-project-title="true"]:focus-visible{outline:2px solid #60a5fa;outline-offset:1px;border-radius:4px}` +
    `[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap){display:flex!important;flex-direction:column!important;max-height:calc(100vh - 16px)!important;max-height:calc(100dvh - 16px)!important;overflow:hidden!important;gap:0!important;padding:16px 16px 0 16px!important}` +
    `[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) > *{min-width:0}` +
    `[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) > [data-slot="dialog-header"]{flex:0 0 auto!important;padding-right:2rem!important;padding-bottom:12px!important}` +
    `[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) > [data-vivari-template-dialog-body="true"]{display:flex!important;flex-direction:column!important;gap:12px!important;flex:1 1 auto!important;min-height:0!important;min-width:0!important;overflow-y:auto!important;overflow-x:hidden!important;overscroll-behavior:contain!important;padding-bottom:16px!important;margin-inline:-4px!important;padding-inline:4px!important}` +
    `[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) > [data-vivari-template-dialog-body="true"] > *{min-width:0;flex:0 0 auto}` +
    `[data-slot="tabs"][data-orientation="horizontal"]:has([data-slot="tabs-list"].flex-wrap){min-width:0;max-width:100%}` +
    `[data-slot="tabs"][data-orientation="horizontal"] [data-slot="tabs-list"].flex-wrap{width:100%!important;height:auto!important;min-height:2rem!important;max-width:100%!important;flex-wrap:wrap!important;justify-content:flex-start!important;align-items:center!important;align-content:flex-start!important;gap:6px 4px!important;overflow:visible!important}` +
    `[data-slot="tabs"][data-orientation="horizontal"] [data-slot="tabs-list"].flex-wrap [data-slot="tabs-trigger"]{height:auto!important;min-height:1.75rem!important;flex:0 0 auto!important;width:auto!important;max-width:100%!important;padding:4px 8px!important;white-space:nowrap!important;overflow:visible!important;text-overflow:clip!important;scroll-margin-block:12px}` +
    `[data-slot="tabs"][data-orientation="horizontal"] [data-slot="tabs-list"][data-variant="line"].flex-wrap [data-slot="tabs-trigger"]::after{bottom:-2px!important}` +
    `[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) div.grid.grid-cols-2 > button,[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) label,[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) .text-destructive{scroll-margin-block:12px}` +
    `[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) label,[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) .text-destructive{min-width:0;overflow-wrap:anywhere}` +
    `[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) [data-slot="dialog-footer"]{flex:0 0 auto!important;position:static!important;bottom:auto!important;margin:0 -16px!important;padding:10px 16px!important;display:flex!important;flex-direction:row!important;flex-wrap:wrap!important;align-items:center!important;justify-content:flex-end!important;gap:8px!important;background:var(--background,var(--popover,#09090b))!important;border-top:1px solid var(--border,rgba(148,163,184,0.2))!important}` +
    `[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) [data-slot="dialog-footer"] > button{min-height:40px!important;padding-inline:14px!important}` +
    `#root #preview,#root #preview-body{position:relative}` +
    `.vivari-empty-run-banner{display:flex;align-items:center;justify-content:space-between;gap:8px 10px;flex-wrap:wrap;box-sizing:border-box;padding:8px 10px;border-radius:8px;border:1px solid var(--border,rgba(148,163,184,.32));background:var(--card,var(--background,rgba(16,20,24,.94)));color:var(--foreground,#e2e8f0);font:500 12px/1.4 system-ui,-apple-system,sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.16)}` +
    `.vivari-empty-run-banner--preview{position:absolute;bottom:16px;left:12px;right:12px;z-index:20;max-width:calc(100% - 24px)}` +
    `.vivari-empty-run-banner--debug{flex:0 0 auto;order:99;margin:8px 10px 10px}` +
    `.vivari-empty-run-msg{flex:1 1 140px;min-width:0;overflow-wrap:anywhere;color:var(--muted-foreground,#9fb2c5)}` +
    `.vivari-empty-run-btn{flex:0 0 auto;appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:5px;border:1px solid #3b82f6;border-radius:6px;background:#2563eb;color:#ffffff;font:600 12px/1.25 system-ui,-apple-system,sans-serif;padding:6px 10px;min-height:30px;cursor:pointer;white-space:nowrap}` +
    `.vivari-empty-run-btn:hover{background:#1d4ed8}` +
    `.vivari-empty-run-btn:focus-visible{outline:2px solid #60a5fa;outline-offset:2px}` +
    `@media (max-width: 768px){` +
    `.vivari-mobile-panel-switcher{padding:3px 6px;gap:4px}` +
    `.vivari-mobile-panel-tab{font-size:11.5px;line-height:1.2;padding:5px 4px}` +
    `.vivari-empty-run-btn{min-height:34px;padding:6px 12px}` +
    `.vivari-site-footer-pill{justify-content:space-between;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;padding:2px 8px;gap:6px;min-height:24px;font-size:11px;line-height:1.25}` +
    `.vivari-site-compact-boundary{display:inline-flex}` +
    `.vivari-site-footer-links{gap:5px;margin-left:auto}` +
    `.vivari-site-mobile-hint,.vivari-site-en-ide-note,.vivari-site-footer-pill [data-testid="vivari-runtime-boundary"]{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}` +
    `html[data-vivari-boundary-expanded="true"] .vivari-site-footer-pill{flex-wrap:wrap}` +
    `html[data-vivari-boundary-expanded="true"] .vivari-site-footer-pill [data-testid="vivari-runtime-boundary"]{position:static;width:auto;height:auto;padding:2px 0;margin:0;overflow:visible;clip-path:none;white-space:normal;flex:1 1 100%;min-width:0;font-size:10px;line-height:1.3;overflow-wrap:anywhere}` +
    `html[data-vivari-workspace-open="true"] .vivari-mobile-panel-switcher{display:flex}` +
    `html[data-vivari-workspace-open="true"] #root > div > div.h-10.border-b button[aria-label="Toggle Sidebar"],html[data-vivari-workspace-open="true"] #root > div > div.h-10.border-b button[aria-label="Toggle Panel"],html[data-vivari-workspace-open="true"] #root > div > div.h-10.border-b button[aria-label="Toggle Preview"],html[data-vivari-workspace-open="true"] #root > div > div.h-10.border-b div[aria-hidden="true"].w-px{display:none!important}` +
    `#root > div > div.h-6{height:20px!important;font-size:10.5px!important;overflow-x:auto!important;scrollbar-width:none}` +
    `#root > div > div.h-6 > *{height:20px!important;padding-left:5px!important;padding-right:5px!important}` +
    `#root > div > div.h-10.border-b{gap:4px!important;padding-left:6px!important;padding-right:4px!important;max-width:100vw!important;overflow:hidden!important}` +
    `#root > div > div.h-10.border-b [data-vivari-project-title="true"]{min-width:0!important;cursor:pointer;border-radius:4px;padding:2px 4px;text-decoration:underline dotted rgba(148,163,184,.55);text-underline-offset:2px}` +
    `#root > div > div.h-10.border-b[data-vivari-title-expanded="true"]{height:auto!important;min-height:40px!important;flex-wrap:wrap!important;padding-top:4px!important;padding-bottom:4px!important;overflow:visible!important}` +
    `#root > div > div.h-10.border-b [data-vivari-project-title="true"][data-vivari-title-expanded="true"]{flex:1 1 100%!important;order:3!important;white-space:normal!important;overflow:visible!important;text-overflow:clip!important;overflow-wrap:anywhere!important;text-align:left!important;padding:3px 6px!important;color:#e2e8f0!important;background:rgba(30,41,59,.55);text-decoration:none}` +
    `#root [data-slot="resizable-panel-group"] > [role="separator"]{display:none!important}` +
    `html[data-vivari-mobile-panel="files"] #root div.w-12.border-r{width:36px!important;min-width:36px!important}` +
    `html:not([data-vivari-mobile-panel]) #root div.w-12.border-r,html[data-vivari-mobile-panel="editor"] #root div.w-12.border-r,html[data-vivari-mobile-panel="preview"] #root div.w-12.border-r,html[data-vivari-mobile-panel="console"] #root div.w-12.border-r{display:none!important}` +
    `#root #explorer > div,#root #center > div,#root #editor > div,#root #terminal > div,#root #preview > div{width:100%!important;max-width:100%!important;min-width:0!important}` +
    `html[data-vivari-mobile-panel="files"] #root #explorer{display:flex!important;flex:1 1 100%!important;width:100%!important;max-width:100%!important;min-width:0!important}` +
    `html[data-vivari-mobile-panel="files"] #root #center,html[data-vivari-mobile-panel="files"] #root #preview{display:none!important;flex:0 0 0%!important}` +
    `html:not([data-vivari-mobile-panel]) #root #center,html[data-vivari-mobile-panel="editor"] #root #center{display:flex!important;flex:1 1 100%!important;width:100%!important;max-width:100%!important;min-width:0!important}` +
    `html:not([data-vivari-mobile-panel]) #root #editor,html[data-vivari-mobile-panel="editor"] #root #editor{display:flex!important;flex:1 1 100%!important;height:100%!important;max-height:100%!important;min-height:0!important}` +
    `html:not([data-vivari-mobile-panel]) #root #explorer,html:not([data-vivari-mobile-panel]) #root #terminal,html:not([data-vivari-mobile-panel]) #root #preview,html[data-vivari-mobile-panel="editor"] #root #explorer,html[data-vivari-mobile-panel="editor"] #root #terminal,html[data-vivari-mobile-panel="editor"] #root #preview{display:none!important;flex:0 0 0%!important}` +
    `html[data-vivari-mobile-panel="preview"] #root #preview{display:flex!important;flex:1 1 100%!important;width:100%!important;max-width:100%!important;min-width:0!important}` +
    `html[data-vivari-mobile-panel="preview"] #root #explorer,html[data-vivari-mobile-panel="preview"] #root #center{display:none!important;flex:0 0 0%!important}` +
    `html[data-vivari-mobile-panel="console"] #root #center{display:flex!important;flex:1 1 100%!important;width:100%!important;max-width:100%!important;min-width:0!important}` +
    `html[data-vivari-mobile-panel="console"] #root #terminal{display:flex!important;flex:1 1 100%!important;height:100%!important;max-height:100%!important;min-height:0!important}` +
    `html[data-vivari-mobile-panel="console"] #root #explorer,html[data-vivari-mobile-panel="console"] #root #editor,html[data-vivari-mobile-panel="console"] #root #preview{display:none!important;flex:0 0 0%!important}` +
    `}` +
    `@media (max-width: 380px){.vivari-mobile-panel-switcher{padding:2px 4px;gap:3px}.vivari-mobile-panel-tab{font-size:11px;padding:4px 2px}.vivari-empty-run-banner{padding:6px 8px;gap:6px 8px;font-size:11.5px}.vivari-empty-run-banner--preview{bottom:10px;left:8px;right:8px;max-width:calc(100% - 16px)}.vivari-site-footer-pill{padding:2px 6px;gap:4px;font-size:10.5px}.vivari-site-footer-links{gap:4px}[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap){max-width:calc(100vw - 16px)!important;padding:12px 12px 0 12px!important}[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) div.grid.grid-cols-2{grid-template-columns:minmax(0,1fr)!important;max-height:11.5rem!important}[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) div.grid.grid-cols-2 > button .truncate{overflow:visible!important;text-overflow:clip!important;white-space:normal!important;overflow-wrap:anywhere!important}[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) [data-slot="dialog-footer"]{margin:0 -12px!important;padding:8px 12px!important;flex-direction:row!important;flex-wrap:wrap!important;justify-content:flex-end!important}[data-slot="dialog-content"]:has([data-slot="tabs-list"].flex-wrap) [data-slot="dialog-footer"] > button{min-height:40px!important}}` +
    `@media (min-width: 769px){.vivari-site-mobile-hint,.vivari-site-compact-boundary{display:none}}` +
    `</style>\n`;
  const boundarySummary = isZh
    ? '本地边界：新建项目模板/编辑/终端与预览均在浏览器本地运行；外部 npm/Git 仓库导入需联网'
    : 'Browser-local: New Project templates, editor, terminal & preview run locally; external npm/Git imports require network';
  const compactBoundaryTooltip = isZh
    ? `IDE 界面为英文 · ${boundarySummary}`
    : boundarySummary;
  const auxNewTabHint = isZh
    ? '在新标签页打开，不中断当前工作区'
    : 'Opens in a new tab without interrupting the active workspace';
  const semanticHeading = `<h1 class="vivari-sr-only">${escapeHtml(title)}</h1>`;
  const mobileSwitcherNav =
    `\n<nav id="vivari-mobile-panel-switcher" data-testid="vivari-mobile-panel-switcher" class="vivari-mobile-panel-switcher" role="tablist" aria-label="${isZh ? '工作台面板切换' : 'Studio panel switcher'}">` +
    `<button type="button" role="tab" class="vivari-mobile-panel-tab" data-vivari-panel-tab="files" aria-selected="false" tabindex="-1">${isZh ? '文件' : 'Files'}</button>` +
    `<button type="button" role="tab" class="vivari-mobile-panel-tab" data-vivari-panel-tab="editor" aria-selected="true" tabindex="0">${isZh ? '编辑器' : 'Editor'}</button>` +
    `<button type="button" role="tab" class="vivari-mobile-panel-tab" data-vivari-panel-tab="preview" aria-selected="false" tabindex="-1">${isZh ? '预览' : 'Preview'}</button>` +
    `<button type="button" role="tab" class="vivari-mobile-panel-tab" data-vivari-panel-tab="console" aria-selected="false" tabindex="-1">${isZh ? '终端' : 'Console'}</button>` +
    `</nav>`;
  const footerNav =
    `${mobileSwitcherNav}\n<footer class="vivari-site-footer-pill" aria-label="${isZh ? '法律与文档链接' : 'Legal and docs links'}">` +
    `<span class="vivari-site-mobile-hint">${isZh ? '单面板移动视图' : 'Mobile single-panel view'}</span>` +
    `<span class="vivari-site-en-ide-note" data-testid="vivari-ide-locale-note"${isZh ? '' : ' hidden'}>IDE 界面为英文</span>` +
    `<span data-testid="vivari-runtime-boundary">${escapeHtml(boundarySummary)}</span>` +
    `<button type="button" class="vivari-site-compact-boundary" data-testid="vivari-boundary-toggle" aria-expanded="false" title="${escapeHtml(compactBoundaryTooltip)}" aria-label="${escapeHtml(compactBoundaryTooltip)}">${isZh ? '本地 · EN' : 'Local'}</button>` +
    `<span class="vivari-site-footer-links">` +
    `<a href="/docs?lang=${langTag}" target="_blank" rel="noopener noreferrer" data-vivari-aux-link="true" title="${escapeHtml(auxNewTabHint)}">${isZh ? '文档' : 'Docs'}</a>` +
    `<span class="vivari-site-footer-sep" aria-hidden="true">·</span>` +
    `<a href="/terms?lang=${langTag}" target="_blank" rel="noopener noreferrer" data-vivari-aux-link="true" title="${escapeHtml(auxNewTabHint)}">${isZh ? '条款' : 'Terms'}</a>` +
    `<span class="vivari-site-footer-sep" aria-hidden="true">·</span>` +
    `<a href="/privacy?lang=${langTag}" target="_blank" rel="noopener noreferrer" data-vivari-aux-link="true" title="${escapeHtml(auxNewTabHint)}">${isZh ? '隐私' : 'Privacy'}</a>` +
    `<span class="vivari-site-footer-sep" aria-hidden="true">·</span>` +
    `<a href="${escapeHtml(toggleBase)}?lang=${isZh ? 'en' : 'zh-CN'}" data-vivari-language-toggle="true" aria-label="${isZh ? '切换到英文' : 'Switch to Chinese'}">${isZh ? 'EN' : '中文'}</a>` +
    `</span>` +
    `</footer>\n<script type="module" src="${STUDIO_MOBILE_SHELL_SCRIPT_PATH}"></script>\n`;
  let out = html;
  if (/<html\b[^>]*\blang=/i.test(out)) {
    out = out.replace(/(<html\b[^>]*\blang=["'])[^"']*(['"])/i, `$1${langTag}$2`);
  }
  if (!out.includes('name="description"')) {
    out = out.replace(/<\/head>/i, () => `${seoMetaHead}</head>`);
  }
  if (!out.includes('id="vivari-site-shell-enhancements"')) {
    out = out.replace(/<\/head>/i, () => `${styleHead}</head>`);
  }
  if (!/<h1\b/i.test(out) && /<body\b[^>]*>/i.test(out)) {
    out = out.replace(/<body\b[^>]*>/i, (openTag) => `${openTag}\n${semanticHeading}`);
  }
  if (!out.includes('<footer class="vivari-site-footer-pill"')) {
    out = out.replace(/<\/body>/i, () => `${footerNav}</body>`);
  }
  return out;
}

function isSiteBuiltinRoute(pathname: string): boolean {
  if (STATIC_PASSTHROUGH_PATHS.has(pathname)) {
    return true;
  }
  return STATIC_PASSTHROUGH_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function isSpaStudioPath(pathname: string): boolean {
  if (pathname === '/' || pathname === '/studio' || pathname === '/studio/') {
    return true;
  }
  if (!pathname.startsWith('/studio/')) {
    return false;
  }
  const tail = pathname.slice('/studio/'.length);
  return !tail.includes('.');
}

export async function handleVivariSiteFetch(request: Request, env: VivariSiteEnv): Promise<Response> {
  if (!env.ASSETS) {
    return handleVivariSiteRequest(request, env);
  }
  const url = new URL(request.url);
  if ((request.method !== 'GET' && request.method !== 'HEAD') || isSiteBuiltinRoute(url.pathname)) {
    return handleVivariSiteRequest(request, env);
  }

  if (url.pathname === '/sw.js') {
    const assetRes = await env.ASSETS.fetch(new Request(new URL('/sw.js', url.origin), {
      method: request.method,
      headers: request.headers,
    }));
    if (assetRes.ok) {
      return new Response(request.method === 'HEAD' ? null : assetRes.body, {
        status: assetRes.status,
        headers: {
          ...VIVARI_HEADER_POLICY.serviceWorker,
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-cache',
        },
      });
    }
    return handleVivariSiteRequest(request, env);
  }

  if (isSpaStudioPath(url.pathname)) {
    const indexRes = await env.ASSETS.fetch(new Request(new URL('/index.html', url.origin), {
      method: request.method,
      headers: request.headers,
    }));
    if (indexRes.ok) {
      const canonicalUrl = `${url.origin}/studio/`;
      const rawLangQuery = url.searchParams.get('lang') ?? url.searchParams.get('locale');
      const locale = resolveShellLocale(
        normalizeShellLocaleTag(rawLangQuery),
        request.headers.get('accept-language'),
        request.headers.get('cookie'),
      );
      if (request.method === 'HEAD') {
        await indexRes.body?.cancel().catch(() => {});
        return new Response(null, {
          status: 200,
          headers: buildLocaleResponseHeaders(request, url, {
            ...VIVARI_HEADER_POLICY.studio,
            link: `<${canonicalUrl}>; rel="canonical"`,
            'content-type': 'text/html; charset=utf-8',
          }),
        });
      }
      const rawHtml = await readBoundedUtf8Text(indexRes, MAX_STUDIO_HTML_BYTES);
      if (rawHtml === null) {
        return withHeaders('Studio shell document unavailable\n', 502, {
          ...VIVARI_HEADER_POLICY.baseline,
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
        });
      }
      const bodyHtml = enhanceStudioAssetHtml(rawHtml, locale, url.origin, url.pathname);
      return new Response(bodyHtml, {
        status: 200,
        headers: buildLocaleResponseHeaders(request, url, {
          ...VIVARI_HEADER_POLICY.studio,
          link: `<${canonicalUrl}>; rel="canonical"`,
          'content-type': 'text/html; charset=utf-8',
        }),
      });
    }
    return handleVivariSiteRequest(request, env);
  }

  const assetRes = await env.ASSETS.fetch(new Request(new URL(url.pathname, url.origin), {
    method: request.method,
    headers: request.headers,
  }));
  if (assetRes.status !== 404) {
    const headers = new Headers(VIVARI_HEADER_POLICY.baseline);
    headers.set('cross-origin-embedder-policy', 'require-corp');
    headers.set('cross-origin-opener-policy', 'same-origin');
    headers.set('cross-origin-resource-policy', 'same-origin');
    const contentType = assetRes.headers.get('content-type');
    if (contentType) {
      headers.set('content-type', contentType);
    }
    const cacheControl = assetRes.headers.get('cache-control');
    if (cacheControl) {
      headers.set('cache-control', cacheControl);
    } else if (url.pathname.startsWith('/assets/')) {
      headers.set('cache-control', 'public, max-age=31536000, immutable');
    }
    return new Response(request.method === 'HEAD' ? null : assetRes.body, {
      status: assetRes.status,
      headers,
    });
  }

  return handleVivariSiteRequest(request, env);
}

export default {
  async fetch(request: Request, env: VivariSiteEnv): Promise<Response> {
    return handleVivariSiteFetch(request, env);
  },
};
