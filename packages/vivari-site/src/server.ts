import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { EMBED_ALLOWED_ORIGINS_VAR, baselineSecurityHeaders } from './headers.ts';
import { handleVivariSiteFetch, type StudioAssetsFetcher, type VivariSiteEnv } from './worker.ts';

const STUDIO_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.whl': 'application/zip',
  '.zip': 'application/zip',
  '.bin': 'application/octet-stream',
};

function createLocalStudioAssetsFetcher(rootDir: string): StudioAssetsFetcher {
  const resolvedRoot = realpathSync(resolve(rootDir));
  return {
    async fetch(request: Request): Promise<Response> {
      let decodedPathname: string;
      try {
        decodedPathname = decodeURIComponent(new URL(request.url).pathname);
      } catch {
        return new Response('Bad Request\n', { status: 400 });
      }
      if (decodedPathname.includes('\0')) {
        return new Response('Bad Request\n', { status: 400 });
      }
      const normalizedPath = decodedPathname === '/' ? '/index.html' : decodedPathname;
      const relPath = normalizedPath.replace(/^\/+/, '');
      const candidate = resolve(resolvedRoot, relPath);
      if (candidate !== resolvedRoot && !candidate.startsWith(resolvedRoot + sep)) {
        return new Response('Forbidden\n', { status: 403 });
      }
      if (!existsSync(candidate)) {
        return new Response('Not Found\n', { status: 404 });
      }
      let stat;
      try {
        stat = lstatSync(candidate);
      } catch {
        return new Response('Not Found\n', { status: 404 });
      }
      if (!stat.isFile()) {
        return new Response('Not Found\n', { status: 404 });
      }
      let realTarget: string;
      try {
        realTarget = realpathSync(candidate);
      } catch {
        return new Response('Not Found\n', { status: 404 });
      }
      if (realTarget !== resolvedRoot && !realTarget.startsWith(resolvedRoot + sep)) {
        return new Response('Forbidden\n', { status: 403 });
      }
      const body = await readFile(realTarget);
      const mime = STUDIO_MIME_TYPES[extname(realTarget).toLowerCase()] ?? 'application/octet-stream';
      return new Response(body, {
        status: 200,
        headers: {
          'content-type': mime,
        },
      });
    },
  };
}

export interface StartVivariSiteServerOptions {
  /** Explicit fixed port inside the seat/dev allocation, or 0 for an
   * ephemeral bind. The server always binds exactly 127.0.0.1. */
  readonly port: number;
  /** Raw `VIVARI_EMBED_ALLOWED_ORIGINS` value; falls back to the process
   * environment when omitted. Parsed fail-closed by the shared handler. */
  readonly embedAllowedOrigins?: string;
  /** Trusted public origins (e.g. zone hostnames) allowed to override the local
   * 127.0.0.1 bind origin when matching the incoming Host header. */
  readonly publicOrigins?: readonly string[];
  /** Built official Studio static bundle directory; serves `/`, `/studio/*`,
   * `/sw.js`, and bundled assets when present. */
  readonly studioAssetsDir?: string;
  /** Optional Compliance Hub origin injected at startup (falls back to process.env). */
  readonly complianceHubOrigin?: string;
  /** Optional operator legal name injected at startup (falls back to process.env). */
  readonly operatorLegalName?: string;
  /** Optional operator registered address injected at startup (falls back to process.env). */
  readonly operatorAddress?: string;
  /** Optional operator support email injected at startup (falls back to process.env). */
  readonly operatorSupportEmail?: string;
}

export interface VivariSiteServer {
  readonly origin: string;
  readonly port: number;
  close(): Promise<void>;
}

const REQUEST_BODY_MAX_BYTES = 1024 * 1024;
const REQUEST_HEADERS_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;

const PLAIN_TEXT_HEADERS = Object.freeze({
  ...baselineSecurityHeaders,
  'content-type': 'text/plain; charset=utf-8',
  'cache-control': 'no-store',
});

/** The guarded boundary every local request travels through: the exact
 * `worker.ts` handler with a fail-closed 500 that never leaks stacks,
 * messages, or filesystem paths. */
export async function serveVivariRequest(request: Request, env: VivariSiteEnv): Promise<Response> {
  try {
    return await handleVivariSiteFetch(request, env);
  } catch {
    return new Response('Internal Server Error\n', { status: 500, headers: { ...PLAIN_TEXT_HEADERS } });
  }
}

type BoundedBody =
  | { readonly kind: 'none' }
  | { readonly kind: 'drained' }
  | { readonly kind: 'too_large' }
  | { readonly kind: 'invalid_length' };

function drainBoundedBody(req: IncomingMessage): Promise<BoundedBody> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD') return Promise.resolve({ kind: 'none' });
  const rawLength = req.headers['content-length'];
  if (Array.isArray(rawLength)) {
    req.pause();
    return Promise.resolve({ kind: 'invalid_length' });
  }
  if (typeof rawLength === 'string' && rawLength.trim().length > 0) {
    const trimmed = rawLength.trim();
    const declared = Number(trimmed);
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(declared)) {
      req.pause();
      return Promise.resolve({ kind: 'invalid_length' });
    }
    if (declared > REQUEST_BODY_MAX_BYTES) {
      req.pause();
      return Promise.resolve({ kind: 'too_large' });
    }
  }
  return new Promise((resolve) => {
    let total = 0;
    let settled = false;
    const onData = (chunk: Buffer): void => {
      total += chunk.byteLength;
      if (total > REQUEST_BODY_MAX_BYTES) {
        req.pause();
        finish({ kind: 'too_large' });
      }
    };
    const onEnd = (): void => finish({ kind: 'drained' });
    const onError = (): void => finish({ kind: 'drained' });
    const onClose = (): void => finish({ kind: 'drained' });
    const finish = (result: BoundedBody): void => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('close', onClose);
      resolve(result);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

function nodeRequestToFetch(req: IncomingMessage, origin: string): Request | null {
  const target = req.url ?? '';
  if (!target.startsWith('/') || target.startsWith('//') || /[\u0000-\u001f\u007f]/.test(target)) {
    return null;
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (name === 'host' || name === 'connection' || name === 'content-length' || name === 'transfer-encoding') continue;
    for (const single of Array.isArray(value) ? value : [value]) {
      headers.append(name, single);
    }
  }
  const method = (req.method ?? 'GET').toUpperCase();
  try {
    return new Request(`${origin}${target}`, { method, headers });
  } catch {
    return null;
  }
}

export async function writeNodeResponse(
  res: ServerResponse,
  response: Response,
  method = 'GET',
): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => {
    if (name === 'set-cookie') return;
    headers[name] = value;
  });
  const setCookies = response.headers.getSetCookie?.() ?? [];
  if (setCookies.length > 0) {
    headers['set-cookie'] = setCookies;
  }
  res.writeHead(response.status, headers);
  if (
    response.body === null ||
    method.toUpperCase() === 'HEAD' ||
    response.status === 204 ||
    response.status === 304
  ) {
    await response.body?.cancel().catch(() => {});
    res.end();
    return;
  }
  res.end(Buffer.from(await response.arrayBuffer()));
}

function writeTextStatus(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    ...PLAIN_TEXT_HEADERS,
    'content-length': String(Buffer.byteLength(body)),
    connection: 'close',
  });
  res.end(body);
}

const SAFE_SEO_HOST_RE = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/;

export function resolveVivariRequestOrigin(
  rawHost: string | undefined,
  fallbackOrigin: string,
  trustedOrigins: ReadonlySet<string>,
): string {
  const host = typeof rawHost === 'string' ? rawHost.trim() : '';
  if (host.length === 0 || !SAFE_SEO_HOST_RE.test(host)) {
    return fallbackOrigin;
  }
  for (const scheme of ['https', 'http'] as const) {
    try {
      const candidate = new URL(`${scheme}://${host}`).origin;
      if (trustedOrigins.has(candidate)) {
        return candidate;
      }
    } catch {
      // ignore invalid candidate
    }
  }
  return fallbackOrigin;
}

async function handleNodeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  env: VivariSiteEnv,
  origin: string,
  trustedOrigins: ReadonlySet<string>,
): Promise<void> {
  try {
    const requestOrigin = resolveVivariRequestOrigin(
      typeof req.headers.host === 'string' ? req.headers.host : undefined,
      origin,
      trustedOrigins,
    );
    const request = nodeRequestToFetch(req, requestOrigin);
    if (request === null) {
      writeTextStatus(res, 400, 'Bad Request\n');
      return;
    }
    const body = await drainBoundedBody(req);
    if (body.kind === 'invalid_length') {
      writeTextStatus(res, 400, 'Bad Request\n');
      return;
    }
    if (body.kind === 'too_large') {
      writeTextStatus(res, 413, 'Payload Too Large\n');
      return;
    }
    const response = await serveVivariRequest(request, env);
    await writeNodeResponse(res, response, request.method);
  } catch {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(500, { ...PLAIN_TEXT_HEADERS, 'content-length': String(Buffer.byteLength('Internal Server Error\n')) });
    res.end('Internal Server Error\n');
  }
}

/** Local Node HTTP dev server mirroring the Cloudflare Worker entry: every
 * request is answered by the exact `worker.ts` handler over real TCP on
 * 127.0.0.1, with bounded bodies/timeouts, fail-closed error containment,
 * and a clean close that leaves zero lingering sockets. */
export async function startVivariSiteServer(options: StartVivariSiteServerOptions): Promise<VivariSiteServer> {
  const port = options.port;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('The Vivari site server requires a port between 0 and 65535.');
  }
  const embedAllowedOrigins = options.embedAllowedOrigins ?? process.env[EMBED_ALLOWED_ORIGINS_VAR];
  const complianceHubOrigin = options.complianceHubOrigin ?? process.env['COMPLIANCE_HUB_ORIGIN'];
  const operatorLegalName = options.operatorLegalName ?? process.env['OPERATOR_LEGAL_NAME'];
  const operatorAddress = options.operatorAddress ?? process.env['OPERATOR_ADDRESS'];
  const operatorSupportEmail = options.operatorSupportEmail ?? process.env['OPERATOR_SUPPORT_EMAIL'];
  const env: VivariSiteEnv = {
    [EMBED_ALLOWED_ORIGINS_VAR]: embedAllowedOrigins,
    ...(complianceHubOrigin ? { COMPLIANCE_HUB_ORIGIN: complianceHubOrigin } : {}),
    ...(operatorLegalName ? { OPERATOR_LEGAL_NAME: operatorLegalName } : {}),
    ...(operatorAddress ? { OPERATOR_ADDRESS: operatorAddress } : {}),
    ...(operatorSupportEmail ? { OPERATOR_SUPPORT_EMAIL: operatorSupportEmail } : {}),
    ...(options.studioAssetsDir && existsSync(options.studioAssetsDir)
      ? { ASSETS: createLocalStudioAssetsFetcher(options.studioAssetsDir) }
      : {}),
  };
  const trustedOrigins = new Set<string>();
  for (const rawPublicOrigin of options.publicOrigins ?? []) {
    if (typeof rawPublicOrigin !== 'string' || rawPublicOrigin.trim().length === 0) continue;
    try {
      const parsed = new URL(rawPublicOrigin.trim());
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        trustedOrigins.add(parsed.origin);
      }
    } catch {
      // ignore invalid public origin
    }
  }

  const originRef: { origin: string } = { origin: `http://127.0.0.1:${port}` };
  const server: Server = createServer((req, res) => {
    void handleNodeRequest(req, res, env, originRef.origin, trustedOrigins);
  });
  server.headersTimeout = REQUEST_HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.on('clientError', (_err, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    socket.destroy();
  });

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  };

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    await close();
    throw new Error('The Vivari site server failed to report its bound address.');
  }
  originRef.origin = `http://127.0.0.1:${address.port}`;
  return { origin: originRef.origin, port: address.port, close };
}
