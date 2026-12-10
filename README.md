# aiapp-vivari

Composable AI App hosting the Vivari browser-local Node.js / Wasm VFS runtime (`https://vivari.aiapp.run`) and exposing a standard DSH capability plugin (`@aiapp-vivari/dsh-bundle`).

- **Standalone mode** (`/` & `/studio/*`): full Vivari Studio.
- **Embedded mode** (`/embed/*`): simplified Agent-controllable preview & runtime surface driven over `MessageChannel` from `@aiapp-vivari/dsh-bundle`.
- **Single-origin root `/` preview**: powered by a `clientId`-routed `/sw.js` on `vivari.aiapp.run` with zero wildcard subdomains and zero interference with `domon.ai` / DSH.

See [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) and [`AGENTS.md`](./AGENTS.md).
