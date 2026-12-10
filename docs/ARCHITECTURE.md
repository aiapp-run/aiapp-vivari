# aiapp-vivari Architecture

`aiapp-vivari` is a composable AI App built on `aiapp-core` that hosts the Vivari browser-local Node.js / Wasm VFS runtime and exposes a standard DSH capability plugin (`@aiapp-vivari/dsh-bundle`).

## 1. Dual Operating Modes (Single Exact Origin: `https://vivari.aiapp.run`)

| Surface | Path | Mode | Headers |
|---|---|---|---|
| Standalone IDE | `/` (redirects or mounts `/studio/`), `/studio/*` | Full Vivari Studio (editor, terminal, live preview, git) | `COOP: same-origin`, `COEP: require-corp` |
| DSH Embedded Surface | `/embed/*` | Simplified Agent-controllable runtime + preview + console | `Document-Isolation-Policy: isolate-and-require-corp`, `COEP: require-corp`, `CORP: cross-origin`, `CSP: frame-ancestors <allowlist>` |
| Preview Service Worker | `/sw.js` | `clientId`-routed single-origin preview proxy | `Service-Worker-Allowed: /`, `COOP: same-origin`, `COEP: require-corp` |

## 2. Single-Origin Root `/` Preview Without Modifying User Project `base`

To respect the `https://<slug>.aiapp.run` exact-origin contract (zero wildcard subdomains) while running unmodified Vite, React Router, Vue Router, Docusaurus, Express, and static projects at real root `/`:

1. Studio or `/embed/` opens a preview iframe at `https://vivari.aiapp.run/?__vv_port=<port>&__vv_kernel=<token>`.
2. `/sw.js` intercepts the initial navigation, binds `event.resultingClientId -> { port, kernelToken }` in persisted storage (surviving 30s SW idle eviction), returns `200` with the VM's `/` HTML directly (no 302 redirect dependency), and prepends a synchronous `history.replaceState` script in `<head>` stripping `__vv_port` & `__vv_kernel` before any user framework runs.
3. Every subsequent subresource (`/src/main.js`, `/@vite/client`, `/api/*`), SPA `pushState`, `<a href="/about">` navigation (`event.clientId` inherited to `event.resultingClientId`), reload, and child Web Worker fetch is routed strictly by `event.clientId`.
4. Requests from `/studio/*`, `/embed/*`, `/__vv-*`, or unbound top-level navigations synchronously `return` from the SW `fetch` handler without calling `event.respondWith`, guaranteeing zero interference with Studio itself.

## 3. Isolation From `domon.ai` / DSH

- `domon.ai` never registers `/sw.js` and never needs `COOP/COEP` on Chromium (thanks to `Document-Isolation-Policy` on `vivari.aiapp.run/embed/`).
- `vivari.aiapp.run` stores zero DomonAI auth cookies, billing tokens, or BYOK API keys.
- `@aiapp-vivari/dsh-bundle` reads host-configured `vivariOrigin` (defaulting to local `http://127.0.0.1:<port>` in local dev, `https://vivari.aiapp.run` in production) and communicates over an explicit `MessageChannel`.
