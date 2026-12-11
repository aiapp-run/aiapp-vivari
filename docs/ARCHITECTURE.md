# aiapp-vivari Architecture

`aiapp-vivari` is a composable AI App built on `aiapp-core` that provides the shell and integration boundaries for the planned Vivari browser-local Node.js / Wasm VFS runtime and exposes a standard DSH capability plugin (`@aiapp-vivari/dsh-bundle`).

## 1. Dual Operating Modes (Single Exact Origin: `https://vivari.aiapp.run`)

| Surface | Path | Mode | Headers |
|---|---|---|---|
| Standalone IDE | `/`, `/studio/*` | Implemented shell; full Studio (editor, terminal, live preview, git) is planned | `COOP: same-origin`, `COEP: require-corp` |
| DSH Embedded Surface | `/embed/*` | Implemented shell and protocol boundary; runtime, preview, and console integration are planned | `Document-Isolation-Policy: isolate-and-require-corp`, `COEP: require-corp`, `CORP: cross-origin`, `CSP: frame-ancestors <allowlist>` |
| Preview Service Worker | `/sw.js` | `clientId`-routed single-origin preview proxy | `Service-Worker-Allowed: /`, `COOP: same-origin`, `COEP: require-corp` |

## 2. Single-Origin Root `/` Preview Without Modifying User Project `base`

To respect the `https://<slug>.aiapp.run` exact-origin contract (zero wildcard subdomains) while running unmodified Vite, React Router, Vue Router, Docusaurus, Express, and static projects at real root `/`:

1. Planned Studio or `/embed/` integration opens a preview iframe at `https://vivari.aiapp.run/?__vv_port=<port>&__vv_kernel=<token>`; this repository does not yet launch that iframe.
2. `/sw.js` intercepts the initial navigation, binds `event.resultingClientId -> { port, kernelToken }` in persisted storage (surviving 30s SW idle eviction), returns `200` with the VM's `/` HTML directly (no 302 redirect dependency), and prepends a synchronous `history.replaceState` script in `<head>` stripping `__vv_port` & `__vv_kernel` before any user framework runs.
3. Every subsequent network request for subresources (`/src/main.js`, `/@vite/client`, `/api/*`), link navigation (`event.clientId` inherited to `event.resultingClientId`), reload, and child Web Worker fetch is routed strictly by `event.clientId`. A SPA `pushState` alone does not dispatch a service-worker fetch event.
4. Requests from `/studio/*`, `/embed/*`, `/__vv-*`, or unbound top-level navigations synchronously `return` from the SW `fetch` handler without calling `event.respondWith`, guaranteeing zero interference with Studio itself.

## 3. Isolation From `domon.ai` / DSH

- This repository serves `/sw.js` from the Vivari site; it does not establish whether `domon.ai` registers that worker or needs `COOP/COEP`.
- The Vivari Worker has no auth-cookie, billing-token, or BYOK storage path; behavior in external services is outside this repository's evidence.
- `@aiapp-vivari/dsh-bundle` requires host-configured `vivariOrigin` and fails closed when it is missing. The bundle consumes a host-provided bridge; it does not create a `MessageChannel` or supply local or production origin defaults.
