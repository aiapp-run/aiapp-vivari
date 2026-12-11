# aiapp-vivari

Composable AI App for the planned Vivari browser-local Node.js / Wasm VFS runtime (`https://vivari.aiapp.run`), with a shell and integration boundaries plus a standard DSH capability plugin package (`@aiapp-vivari/dsh-bundle`).

## Implemented

- `/` and `/studio/*` serve the current Vivari shell; the editor, terminal, project manager, and complete Studio runtime are not wired yet.
- `/embed/*` serves the isolated shell and protocol bridge. The bundle exposes integration APIs that require a host-configured `vivariOrigin` and a host-provided bridge; the host-to-iframe `MessageChannel` connection is not implemented yet.
- `/sw.js` contains the single-origin, `clientId`-routed preview logic. Launching and managing a preview iframe from Studio or the embedded surface remains planned.

## Planned

- **Standalone mode** (`/` & `/studio/*`): full Vivari Studio with editor, terminal, live preview, and project management.
- **Embedded mode** (`/embed/*`): simplified Agent-controllable preview and runtime surface driven over `MessageChannel` from `@aiapp-vivari/dsh-bundle`.
- **Single-origin root `/` preview**: launch previews through `clientId`-routed `/sw.js` on `vivari.aiapp.run`, with zero wildcard subdomains and zero interference with `domon.ai` / DSH.

See [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) and [`AGENTS.md`](./AGENTS.md).
