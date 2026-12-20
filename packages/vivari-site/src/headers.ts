export const EMBED_ALLOWED_ORIGINS_VAR = 'VIVARI_EMBED_ALLOWED_ORIGINS';

export type VivariSurface = 'studio' | 'embed' | 'service-worker' | 'baseline';

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const LOOPBACK_HTTP_ORIGIN_RE =
  /^http:\/\/(?:127\.0\.0\.1|localhost|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+localhost):[1-9][0-9]{0,4}$/;

export interface VivariHeaderPolicy {
  readonly studio: Readonly<Record<string, string>>;
  readonly embed: (allowedOrigins: readonly string[]) => Readonly<Record<string, string>>;
  readonly serviceWorker: Readonly<Record<string, string>>;
  readonly baseline: Readonly<Record<string, string>>;
}

export const methodNotAllowedHeaders = (allow: string): Readonly<Record<string, string>> => ({
  ...baselineSecurityHeaders,
  allow,
  'content-type': 'text/plain; charset=utf-8',
  'cache-control': 'no-store',
});

export const baselineSecurityHeaders: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

/** Embed frame-ancestors is fail-closed: an empty or unparsable allowlist
 * denies every framer instead of falling open. */
export function embedFrameAncestors(allowedOrigins: readonly string[]): string {
  if (allowedOrigins.length === 0) return "frame-ancestors 'none'";
  return `frame-ancestors ${allowedOrigins.join(' ')}`;
}

const vivariHeaderPolicy: VivariHeaderPolicy = {
  studio: Object.freeze({
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-embedder-policy': 'require-corp',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
  }),
  embed: (allowedOrigins) =>
    Object.freeze({
      'document-isolation-policy': 'isolate-and-require-corp',
      'cross-origin-embedder-policy': 'require-corp',
      'cross-origin-resource-policy': 'cross-origin',
      'content-security-policy': embedFrameAncestors(allowedOrigins),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    }),
  serviceWorker: Object.freeze({
    'content-type': 'text/javascript; charset=utf-8',
    'service-worker-allowed': '/',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-embedder-policy': 'require-corp',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  }),
  baseline: baselineSecurityHeaders,
};

export const VIVARI_HEADER_POLICY: VivariHeaderPolicy = Object.freeze(vivariHeaderPolicy);

/** Parses `VIVARI_EMBED_ALLOWED_ORIGINS` into canonical frame-ancestors
 * sources: exact `https://` origins, or explicit loopback `http://`
 * origins on 127.0.0.1 / localhost / *.localhost with a concrete port.
 * Wildcards, paths, queries, hashes, userinfo, bare hosts, and control
 * characters are refused; invalid entries are dropped rather than loosened. */
export function parseEmbedAllowedOrigins(raw: unknown): readonly string[] {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 4096 || CONTROL_CHARS_RE.test(raw)) {
    return [];
  }
  const seen = new Set<string>();
  for (const candidate of raw.split(',')) {
    const origin = candidate.trim();
    if (origin.length === 0 || origin.includes('*')) continue;
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      continue;
    }
    if (parsed.username !== '' || parsed.password !== '') continue;
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') continue;
    if (parsed.origin !== origin) continue;
    const isHttps = parsed.protocol === 'https:';
    const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HTTP_ORIGIN_RE.test(origin);
    if (!isHttps && !isLoopbackHttp) continue;
    seen.add(origin);
  }
  return [...seen];
}
