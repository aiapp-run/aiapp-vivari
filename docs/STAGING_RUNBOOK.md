# Vivari staging deployment runbook

This runbook covers the staging release sequence for `aiapp-vivari`: the upstream runtime pin, local development, packing and verifying a Layer-1 candidate, L3 catalog admission through `aiapp-core`, the single-origin Cloudflare deployment, post-deploy smoke checks, and rollback.

Authoritative config in this repository: `wrangler.jsonc` (`env.production`), `app/app.json` (Layer-1 declaration), `scripts/vivari-runtime-pin.json` (upstream runtime pin). Cross-repository admission machinery lives in `aiapp-core` (`scripts/hosted-admit.ts`, `db/d1/migrations/0001_hosted_catalog.sql`).

Variables used in this document:

| Variable | Meaning |
| :--- | :--- |
| `$REPO_ROOT` | Checkout root of this repository |
| `$CORE_REPO_ROOT` | Checkout root of a built `aiapp-core` repository (its `dist/` tree must be fresh) |
| `$STAGING_ORIGIN` | Vivari single origin (`https://vivari.aiapp.run`) |
| `$AIAPP_CORE_DIR` | Path exported as `AIAPP_CORE_DIR=$CORE_REPO_ROOT` for the vivari test suite and packer |

## Single-origin contract

`aiapp-vivari` occupies one exact hosted origin, `$STAGING_ORIGIN` (`https://vivari.aiapp.run`). Zero wildcard subdomains exist anywhere on `aiapp.run`; `scripts/verify-vivari-runtime-pin.mjs` and `scripts/verify-vivari-hygiene.mjs` both fail the repository on any wildcard host shape. The embedded DSH surface (`/embed/*`) is frame-allowed only for the origins listed in the `VIVARI_EMBED_ALLOWED_ORIGINS` var; the standalone surfaces deny framing.

## Upstream runtime pin

The Vivari browser runtime is prepared from the pinned fork (`https://github.com/domon-ai/vivari.git`, submodule `vendor/vivari` in the `aiapp-dsh` product repository) at commit `6c9a5a36f4899b7e140d8f0011e9bf448eb77bda` (16 fork commits on upstream `d2719f9fdd9a0f4feafde7e2e5a9efd46d8c06ff`). `scripts/vivari-runtime-pin.json` records the commit, the required preparation format `2`, and the required prepared assets (`prepared.json` marker, `source/packages/core/dist/index.js`, `source/packages/core/dist/index.d.ts`, `source/packages/studio/public/vendor/npm-pack.bin`, `studio/packages/studio/node_modules/vite/package.json`).

Verify the pin before any release step:

```bash
node scripts/verify-vivari-runtime-pin.mjs --help >/dev/null 2>&1 || true   # syntax gate
node --check scripts/verify-vivari-runtime-pin.mjs
node --test --test-concurrency=1 tests/vivari-runtime-pin.test.mjs
```

The validator fails closed on commit drift (recorded commit versus the authoritative pin embedded in `scripts/verify-vivari-runtime-pin.mjs`, and — when an `aiapp-dsh` checkout is supplied via `options.dshDir` — versus the live `packages/dsh-vivari-runtime/README.md`), on a stale preparation format `1`, on missing prepared assets, on baked host paths inside prepared assets, and on prototype-polluted pin documents. Inside `aiapp-dsh`, the preparation identity is `{format}-{revision}-{lockDigest12}` under `.local/vivari/`; when a prepared cache root is supplied to the validator it audits the marker and scans the required assets directly.

## Step 1: Local development

The standalone dev face is the exported `startVivariSiteServer` in `packages/vivari-site/src/server.ts` (z5-owned; read-only for release work). It binds `127.0.0.1:<port>` and mirrors the Worker request handler (`/health`, `/sw.js`, `/`, `/studio/*`, `/embed/*`). Node `>=22.18` runs it without a transpiler:

```bash
cd "$REPO_ROOT"
node --experimental-transform-types --input-type=module -e \
  'import { startVivariSiteServer } from "./packages/vivari-site/src/server.ts"; const s = await startVivariSiteServer({ port: 19690, embedAllowedOrigins: [] }); console.log(s.origin);'
```

Pick the port from the local seat allocation and keep it off the heavy-test band. Stop the server with `await s.close()`.

## Step 2: Pack and verify the Layer-1 candidate

The candidate packer resolves `aiapp-core` strictly through `AIAPP_CORE_DIR` (or the `../aiapp-core` sibling); it never embeds host paths.

```bash
cd "$REPO_ROOT"
export AIAPP_CORE_DIR="$CORE_REPO_ROOT"
node --check scripts/pack-vivari-candidate.mjs
node scripts/pack-vivari-candidate.mjs --origin "$STAGING_ORIGIN" --out "$REPO_ROOT/out/vivari-candidate"
```

The packer stages a domains-derived `app.json` (so the hosted origin only exists in the candidate), runs `aiapp-core` `buildApp` under `hostedOriginAllowlist: ["https://vivari.aiapp.run"]`, and verifies the deterministic `lock.json`, the `releaseId`, and a passing `auditLayer1StaticFirstScreen` on the built `index-html` artifact. Determinism is pinned by `tests/vivari-core-assembly.test.mjs`: two builds in two temp directories produce byte-identical `lock.json`.

The candidate is then staged as an `app-candidate.v1` directory (`candidate.json` + `lock.json` + digest-verified `artifacts/`) by `stageVivariCandidateDirectory` — the exact shape `aiapp-core` `loadHostedCandidateWorkDir` consumes.

## Step 3: L3 catalog admission (D1 + R2)

`aiapp-core` owns the hosted catalog. Its CLI `scripts/hosted-admit.ts` migrates a local Miniflare D1 with `db/d1/migrations/0001_hosted_catalog.sql`, verifies the candidate directory, admits it into D1 + R2, and supports rollback and revocation:

```bash
cd "$CORE_REPO_ROOT"
npx tsx scripts/hosted-admit.ts verify  --candidate-dir "$REPO_ROOT/out/vivari-candidate/candidate" --origin "$STAGING_ORIGIN"
npx tsx scripts/hosted-admit.ts admit   --candidate-dir "$REPO_ROOT/out/vivari-candidate/candidate" --origin "$STAGING_ORIGIN" --operation-id "<unique-operation-id>"
npx tsx scripts/hosted-admit.ts rollback --origin "$STAGING_ORIGIN" --target-release-id "<release-id>"
npx tsx scripts/hosted-admit.ts revoke  --origin "$STAGING_ORIGIN"
```

Run the operation id once per publish: replaying the same id converges `duplicate: true` with zero extra D1/R2 writes, and stale `expectedGeneration` inputs fail with a named generation conflict. The live end-to-end equivalent (admission → `200` serving → spoofed-host `404`s → replay idempotency → immediate revocation `404`) is pinned by `tests/vivari-hosted-l3-admission.test.mjs`, which disposes its Miniflare in `finally`.

## Step 4: Deploy the single origin

`wrangler.jsonc` declares the production env with one `custom_domain` route, `vivari.aiapp.run`, and no wildcard routes. Deploy from `$REPO_ROOT`:

```bash
cd "$REPO_ROOT"
npx wrangler deploy --config wrangler.jsonc --env production
```

Cloudflare provisions the custom domain on first deploy; subsequent deploys update the worker in place. `VIVARI_EMBED_ALLOWED_ORIGINS` in `env.production.vars` lists the parent origins allowed to frame `/embed/*` (currently `https://domon.ai` and `https://domon.aiapp.run`); never add a wildcard entry. No D1/R2 bindings exist on this worker — the hosted catalog artifacts live behind `aiapp-core`'s publish control plane, and this repository ships no secrets; the embed allowlist stays a plaintext `vars` entry by design.

## Step 5: Post-deploy smoke checks

Read-only probes against `$STAGING_ORIGIN`:

```bash
curl -fsS "https://vivari.aiapp.run/health"
curl -fsS "https://vivari.aiapp.run/" | head -n 8
curl -fsSI "https://vivari.aiapp.run/studio/"
curl -fsSI "https://vivari.aiapp.run/embed/"
curl -fsSI "https://vivari.aiapp.run/sw.js"
```

Expected results:

| Probe | Expected |
| :--- | :--- |
| `/health` | `200` with `{"ok":true,"app":"vivari"}` |
| `/` | `200` bilingual Layer-1 HTML, zero `<script>` tags, `Link: <https://vivari.aiapp.run/>; rel="canonical"`, `x-aiapp-release` when the catalog entry is active |
| `/studio/` | `200` studio shell HTML with COOP/COEP isolation headers |
| `/embed/` | `200` embed surface; framing allowed only for `VIVARI_EMBED_ALLOWED_ORIGINS` |
| `/sw.js` | `200` service worker script with `Service-Worker-Allowed: /` |

Every response carries the baseline security headers (`x-content-type-options: nosniff`, `x-frame-options`, `referrer-policy: no-referrer`). `HEAD` variants of all probes are safe for frequent monitoring.

## Step 6: Rollback

Roll the deployed worker back, then re-run the Step 5 smoke checks:

```bash
cd "$REPO_ROOT"
npx wrangler deployments list --config wrangler.jsonc --env production
npx wrangler rollback --config wrangler.jsonc --env production -y -m "reason for rollback"
```

For catalog-level rollback (serving a previous release or revoking the origin), use the `aiapp-core` `scripts/hosted-admit.ts` `rollback` / `revoke` commands from Step 3 — the served face answers `404` immediately after revocation.

## Local verification gates

All vivari test suites run serially under the repository concurrency lock:

```bash
AIAPP_TEST_PORT_BAND="19950-19959" node --experimental-transform-types --test --test-concurrency=1 packages/vivari-site/tests/*.test.ts packages/vivari-dsh-bundle/tests/*.test.ts
AIAPP_TEST_PORT_BAND="19950-19959" node --test --test-concurrency=1 tests/vivari-test-port-band.test.mjs tests/vivari-hygiene.test.mjs tests/vivari-runtime-pin.test.mjs tests/vivari-full-stack-e2e.test.mjs
AIAPP_CORE_DIR="$CORE_REPO_ROOT" AIAPP_TEST_PORT_BAND="19950-19959" node --test --test-concurrency=1 tests/vivari-hosted-l3-admission.test.mjs tests/vivari-core-assembly.test.mjs
```

Replace `19950-19959` with the assigned `AIAPP_TEST_PORT_BAND`. The core-assembly and L3 suites are optional named checks that require `AIAPP_CORE_DIR` to name an absolute aiapp-core checkout with built `dist/`; L3 also requires that checkout's Miniflare and esbuild dependencies. Missing paths or dependencies fail with an explicit message. These suites do not search for a sibling checkout.
