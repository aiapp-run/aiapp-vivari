> **架构宪法（最高约束 / Architecture Constitution）**：动手改代码或拆任务前，必读 `../aiapp-specs/ARCHITECTURE-CONSTITUTION.md`（中文：`../aiapp-specs/zh-CN/ARCHITECTURE-CONSTITUTION.md`，在线：https://github.com/aiapp-run/aiapp-specs/blob/main/ARCHITECTURE-CONSTITUTION.md）。
> 任何实现不得违反其中的插件交付、DSH 双向兼容、共享后端边界与测试卫生棘轮。

# Engineering Principles & Standards

> Curated from [`cursor/plugins/pstack`](https://github.com/cursor/plugins/tree/main/pstack) @ `2c2c4f1991c216e7e861971c072ce52c1fb5a8e0` (MIT License; see `.agents/skills/LICENSE-pstack.txt`).

## Core Engineering Principles

1. **Prove It Works (`principle-prove-it-works`)**
   Verify every output against the real artifact—run the feature, read the actual value, inspect the diff. Proxies (file mtimes, self-reports, cached output, "it compiles") do not count.
2. **Fix Root Causes (`principle-fix-root-causes`)**
   Reproduce first and trace the fault back to the first wrong decision in code with runtime evidence. Do not ship speculative workarounds that hide invalid states.
3. **Subtract Before You Add & Delete Legacy APIs (`principle-subtract-before-you-add`, `principle-migrate-callers-then-delete-legacy-apis`)**
   Delete dead code and compatibility shims in the same wave.
4. **Type-System & Boundary Discipline (`principle-type-system-discipline`, `principle-boundary-discipline`)**
   External data is `unknown` until parsed once at the boundary into a named domain type. Use discriminated unions; zero `as any` / `as unknown as` / `@ts-ignore` / `@ts-expect-error`; enforce exhaustiveness with `const _exhaustive: never = x;`.
5. **Model the Domain & Minimize Reader Load (`principle-model-the-domain`, `principle-minimize-reader-load`)**
   Prefer explicit state machines over scattered booleans. Strip narrative or workaround slop comments.
6. **Test Behavior, Not Implementation (`principle-test-behavior-not-implementation`)**
   Assert observable outputs, errors, persisted state, and external effects through public interfaces.
7. **Sequence Verifiable Units & Idempotency (`principle-sequence-verifiable-units`, `principle-make-operations-idempotent`)**
   Keep every unit small, idempotent, and green.
8. **Encode Lessons in Structure (`principle-encode-lessons-in-structure`)**
   Fix recurring issues at architecture → types → lint → test → docs last.

## Repository Boundaries (`aiapp-vivari`)

- `aiapp-vivari` is the standalone Vivari browser-runtime AI App (`https://vivari.aiapp.run` in production; `http://127.0.0.1:<port>` locally) plus its standard DSH capability plugin bundle (`@aiapp-vivari/dsh-bundle`).
- **Single-Origin `aiapp.run` Contract**: `aiapp-vivari` occupies a single exact hosted origin (`https://vivari.aiapp.run`). Never introduce wildcard subdomains on `aiapp.run` (e.g. `*-vv.aiapp.run`).
- **Zero DSH / `domon.ai` Interference**: Vivari's Service Worker (`/sw.js`) runs ONLY on `vivari.aiapp.run` (or local `aiapp-vivari` origin) and NEVER on `domon.ai` or host DSH origins. Preview iframes run at real root `/` via `clientId`/`resultingClientId`-keyed SW routing persisted across SW idle eviction.
- **Zero Credentials on `vivari.aiapp.run`**: Never store DomonAI auth cookies, billing tokens, or plaintext BYOK API keys on `vivari.aiapp.run`. Workspace file sync and agent control travel strictly over an authenticated `MessageChannel` from the parent DSH plugin.
- **Plugin Portability**: `@aiapp-vivari/dsh-bundle` MUST follow standard `package.json#dsh` v1 (`cordis.patch.yml` `- insert:`-only, `@deepseek-ai/dsh@0.3.0-rc.2` zero drift, zero `node:*` in browser bundles, zero hardcoded external origins—read host-configured `vivariOrigin`).
- Never read or write frozen sibling upstream repos at runtime or in tests. Never push to remote unless explicitly requested by the user.
