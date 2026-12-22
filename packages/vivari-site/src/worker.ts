import { EMBED_ALLOWED_ORIGINS_VAR, VIVARI_HEADER_POLICY, methodNotAllowedHeaders, parseEmbedAllowedOrigins } from './headers.ts';
import { buildEmbedBridgeScript, EMBED_BRIDGE_SCRIPT_PATH, EMBED_RUNTIME_CONFIG_PATH } from './embed-bridge-script.ts';
import { VIVARI_EMBED_PROTOCOL_VERSION } from './embed-bridge.ts';
import { buildPreviewLauncherScript, PREVIEW_LAUNCHER_SCRIPT_PATH } from './preview-launcher-script.ts';
import { buildPreviewServiceWorkerScript } from './preview-sw-script.ts';
import { buildEmbedShell, buildLegalPage, buildStudioShell, normalizeShellLocaleTag, readCookieShellLocale, resolveShellLocale } from './shells.ts';

export interface StudioAssetsFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface VivariSiteEnv {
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
  if (pathname === '/robots.txt' || pathname === '/sitemap.xml') {
    const isRobots = pathname === '/robots.txt';
    const content = isRobots
      ? `User-agent: *\nAllow: /\nSitemap: ${url.origin}/sitemap.xml\n`
      : `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${url.origin}/studio/</loc></url>\n  <url><loc>${url.origin}/terms</loc></url>\n  <url><loc>${url.origin}/privacy</loc></url>\n</urlset>\n`;
    return withHeaders(bodyFor(content), 200, {
      ...VIVARI_HEADER_POLICY.baseline,
      'content-type': isRobots ? 'text/plain; charset=utf-8' : 'application/xml; charset=utf-8',
      'cache-control': 'public, max-age=300',
    });
  }
  if (pathname === '/terms' || pathname === '/privacy') {
    const doc = pathname === '/terms' ? 'terms' : 'privacy';
    const canonicalUrl = `${url.origin}/${doc}`;
    return withHeaders(
      bodyFor(buildLegalPage(doc, locale, canonicalUrl)),
      200,
      queryLocaleHeaders({
        ...VIVARI_HEADER_POLICY.baseline,
        link: `<${canonicalUrl}>; rel="canonical"`,
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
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
const STATIC_PASSTHROUGH_PATHS = new Set(['/health', '/robots.txt', '/sitemap.xml', '/terms', '/privacy']);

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
      return new Response(request.method === 'HEAD' ? null : indexRes.body, {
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
