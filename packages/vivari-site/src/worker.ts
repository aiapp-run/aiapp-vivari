import { EMBED_ALLOWED_ORIGINS_VAR, VIVARI_HEADER_POLICY, methodNotAllowedHeaders, parseEmbedAllowedOrigins } from './headers.ts';
import { buildEmbedBridgeScript, EMBED_BRIDGE_SCRIPT_PATH, EMBED_RUNTIME_CONFIG_PATH } from './embed-bridge-script.ts';
import { VIVARI_EMBED_PROTOCOL_VERSION } from './embed-bridge.ts';
import { buildPreviewServiceWorkerScript } from './preview-sw-script.ts';

export interface VivariSiteEnv {
  readonly VIVARI_EMBED_ALLOWED_ORIGINS?: unknown;
}

const STUDIO_SHELL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Vivari Studio</title>
<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#101418;color:#e8eef4}main{max-width:36rem;padding:2rem;text-align:center}code{background:#1d242c;padding:0.1em 0.4em;border-radius:4px}</style>
</head>
<body>
<main>
<h1>Vivari Studio</h1>
<p>The standalone Vivari browser-runtime studio loads here.</p>
<p>This shell is static and carries no private data. The studio application,
its terminal, and the workspace views mount from the Vivari kernel once the
preview runtime is prepared.</p>
<p>Embedded agent surfaces live under <code>/embed/</code>; the single-origin
preview runtime registers <code>/sw.js</code> at the root scope.</p>
<noscript>Vivari Studio requires JavaScript once the application mounts; this
shell remains readable without it.</noscript>
</main>
</body>
</html>
`;

const EMBED_SHELL_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Vivari Embedded Runtime</title>
<style>body{font-family:system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#101418;color:#e8eef4}main{max-width:32rem;padding:1.5rem;text-align:center}code{background:#1d242c;padding:0.1em 0.4em;border-radius:4px}</style>
</head>
<body>
<main>
<h1>Vivari Embedded Runtime</h1>
<p>The simplified agent-controllable Vivari surface loads here over an
authenticated <code>MessageChannel</code> from its embedding host.</p>
<p>This surface stores no credentials and renders no host data of its own.</p>
<noscript>The embedded runtime requires JavaScript; this shell remains
readable without it.</noscript>
</main>
</body>
</html>
`;

function withHeaders(body: string, status: number, headers: Readonly<Record<string, string>>): Response {
  return new Response(body, { status, headers });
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
  if (pathname === '/' || pathname === '/studio' || pathname.startsWith('/studio/')) {
    return withHeaders(bodyFor(STUDIO_SHELL_HTML), 200, { ...VIVARI_HEADER_POLICY.studio, 'content-type': 'text/html; charset=utf-8' });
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
    return withHeaders(bodyFor(EMBED_SHELL_HTML), 200, { ...embedHeaders, 'content-type': 'text/html; charset=utf-8' });
  }
  return withHeaders(bodyFor('Not Found\n'), 404, VIVARI_HEADER_POLICY.baseline);
}

export default {
  async fetch(request: Request, env: VivariSiteEnv): Promise<Response> {
    return handleVivariSiteRequest(request, env);
  },
};
