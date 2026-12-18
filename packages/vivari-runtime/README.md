# Local Vivari receiver

Layout: `src/` holds the toolchain-independent modules (contracts, prepared-cache,
staging server, fixture, local channel/assets transforms) under the repository root
typecheck; `tests/` their node:test suites. The staged receiver app entry files
(`index.html`, `bootstrap.ts`, `main.tsx`, `development-app.tsx`, `launch.ts`,
`runtime-client.ts`, `runtime-main.ts`, `local-runtime-main.ts`, `runtime-config.ts`)
and `check.ts` stay at the package root and remain covered by the strict
`check.ts` program, because they need the prepared Studio toolchain types.

This package's default is the runtime-only SDK receiver (SPEC 0102), without
Studio, React or Monaco in its browser graph. Studio remains an explicit internal
debug option: append `--studio` to the serve/fixture command. Both keep the
handoff capability in memory and use the same scoped read/poll/output/complete/
cancel relay. The preview origin is a separate Mode B origin and refuses the receiver
page/entry bundle; it serves the Vivari service worker, bridge and runtime assets.

Source is the pinned `vendor/vivari` fork submodule
(`https://github.com/aiapp-run/vivari.git`). The pin is the fork branch tip
`6c9a5a36f4899b7e140d8f0011e9bf448eb77bda` (16 fork commits on upstream
d2719f9fdd9a0f4feafde7e2e5a9efd46d8c06ff). SDK/WASM
assets and the isolated Studio dependency installation are prepared from that
source under ignored `.local/vivari`, without modifying the submodule. See
[the fork's own runtime and contribution guide](../../vendor/vivari/AGENTS.md).

After preparing the recorded toolchain, run from the product repository root:

```sh
pnpm prepare:vivari
pnpm verify:vivari
node packages/vivari-runtime/fixture.ts --check-only
```

The last command builds the receiver once and checks local HTTP isolation
without opening a browser. The real local DSH composition serve (the
`browser-development-serve` entry) lands together with the browser-development
import; the fixture above is the local acceptance available before that. Receiver strict checks
can override `DSH_VIVARI_STUDIO_TOOLCHAIN` and `DSH_VIVARI_SOURCE`; normal
composition uses the matching preparation for the clean submodule revision.

In this explicit composition, **Connect browser runtime** selects Vivari for
that native Session. Use original bash with the exact selected folder as workdir;
the Agent receives this selection/path as native prompt context. Its whole
command chain and original Jobs output/cancellation use Computer's `vivari`
backend. **Switch to Worker shell** explicitly revokes that selection and returns
to limited just-bash, without experimental Node/Lifo. Missing, consumed or
revoked browser grants fail rather than falling back, including after Host
restart. Commands remain bounded to 60 seconds/64 KiB output and one use per
handoff. Reopen the folder for a new baseline. No paid Container fallback exists.

`fixture.ts` runs a local-only fake source API and the actual SDK/Vite build on
ports from the 19960-19969 band (env-overridable via `DSH_VIVARI_FIXTURE_*_PORT`). It uses a synthetic project and fake capability; it does not
validate Better Auth, the Computer Host, or production authorization. Open the
printed launch URL in a fresh browser context; a fixed Node shell chain updates
one source file and returns it to the fake API. This is not real Computer/auth
acceptance. With `--studio`, use the retained explicit “Save to Computer” UI.
The fixture checks
that the launch page and its entry bundle are unavailable from the preview
origin, while `/sw.js` and `/__vv-bridge.html` have the expected Mode B headers,
and that the editor origin cannot serve `.dev.vars`. Stop with Ctrl-C to
close its servers and remove generated temporary build roots.

The optional Studio debug build resolves React through the isolated scratch toolchain (`resolve.dedupe`
for `react` and `react-dom`). The prepared SDK dependency graph has React 19.2.8
while the Studio lock supplies the paired React/React DOM 19.2.7.
Without dedupe, production preview bundled separate React instances and failed at
`useEffect` before Studio mounted. A local Playwright run after dedupe mounted the
original Studio, accepted keyboard edits in Monaco, and the fake API observed an
edited `package.json` on explicit save. The same browser run executed
`node build.cjs` in Vivari's in-browser runtime and observed its output with exit
code 0; this is not a host Node process or real Computer acceptance.

The optional Studio UI is served from the exact production build via Vite preview on its
isolated editor origin; Studio HMR is intentionally off. Vivari's in-browser
project server and Mode B preview still provide project-level live refresh.
The original optional React Compiler transform is omitted because its plugin
resolution assumes a different process working directory. Original React/Vite
UI plugins remain; icon lookup is rooted at the isolated locked dependencies.

Source export uses the original public KernelBridge protocol and checks its
success response, rather than the IDE convenience readers that turn failures
into empty results. A failed/partial tree or directory read cannot be submitted
as source deletion. Because the kernel bulk reader can silently skip individual
files, the adapter also compares its file set with checked directory enumeration.
The successful empty-tree case remains explicit and valid.

The main DSH composition verifies the pinned source before calling
`startVivariDevelopment`; callers must pass the isolated `toolchainRoot` when the
read-only Studio checkout has no installed dependencies. This does not change
the closed default/release profiles and is not a remote browser acceptance.
