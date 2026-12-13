import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NETWORK_BOUNDARY_TRANSFORM_SIGNATURES } from '../src/local-network-transform.ts'
import { LOCAL_VIVARI_PREVIEW_ORIGIN_SENTINEL } from '../src/local-preview-origin.ts'
import { SERVICE_WORKER_SCOPE_TRANSFORM_SIGNATURES } from '../src/local-service-worker-scope.ts'
import { vivariPreparationGate } from '../src/prepared.ts'
import {
  buildLocalVivariRuntimeAssets,
  RECEIVER_APP_ROOT_FILES,
  RECEIVER_APP_SRC_FILES,
  receiverFingerprintScopes,
} from '../src/server.ts'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function collectEmittedCode(directory: string, into: string[]): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) await collectEmittedCode(path, into)
    else if (/\.(?:js|html)$/.test(entry.name)) into.push(await readFile(path, 'utf8'))
  }
}

const gate = vivariPreparationGate()

test('the fingerprint scope equals the repository-local inputs a real localTransport build reads', {
  skip: gate.action === 'skip' ? gate.reason : false,
}, async () => {
  if (gate.action !== 'run') throw new Error(gate.reason)
  const prepared = gate.paths
  const observed = new Set<string>()
  const emittedCode: string[] = []
  const outputDirectory = await mkdtemp(resolve(tmpdir(), 'dsh-receiver-build-inputs-'))
  try {
    await buildLocalVivariRuntimeAssets({
      studioRoot: resolve(process.env.DSH_VIVARI_SOURCE ?? prepared.source, 'packages', 'studio'),
      toolchainRoot: resolve(process.env.DSH_VIVARI_STUDIO_TOOLCHAIN ?? prepared.studioToolchain),
      outputDirectory,
      previewOrigin: LOCAL_VIVARI_PREVIEW_ORIGIN_SENTINEL,
      vivariCommit: prepared.revision,
      preparationLockDigest: prepared.lockDigest,
      onLocalBuildInput: files => { for (const file of files) observed.add(file) },
    })
    await collectEmittedCode(outputDirectory, emittedCode)
  } finally {
    await rm(outputDirectory, { recursive: true, force: true })
  }
  const declared = new Set<string>()
  for (const scope of receiverFingerprintScopes(packageRoot, resolve(packageRoot, 'src'))) {
    for (const file of scope.files) declared.add(resolve(scope.root, file))
  }
  assert.ok(observed.size >= RECEIVER_APP_ROOT_FILES.length + RECEIVER_APP_SRC_FILES.length,
    `the real build reported only ${observed.size} local inputs; the staging channel alone accounts for ${RECEIVER_APP_ROOT_FILES.length + RECEIVER_APP_SRC_FILES.length}`)
  const missing = [...observed].filter(file => !declared.has(file)).sort()
  const extra = [...declared].filter(file => !observed.has(file)).sort()
  assert.deepEqual(missing, [], `the real receiver build reads local files the fingerprint omits: ${JSON.stringify(missing)}`)
  assert.deepEqual(extra, [], `the fingerprint covers local files the real build does not read: ${JSON.stringify(extra)}`)
  const artifactHas = (signature: string | RegExp): boolean => emittedCode.some(code =>
    typeof signature === 'string' ? code.includes(signature) : signature.test(code))
  for (const signature of NETWORK_BOUNDARY_TRANSFORM_SIGNATURES) {
    assert.ok(artifactHas(signature),
      `the built receiver artifact lost the browser-local network boundary install call (${JSON.stringify(String(signature))}); removing the build wiring cannot keep the fingerprint equal`)
  }
  for (const signature of SERVICE_WORKER_SCOPE_TRANSFORM_SIGNATURES) {
    assert.ok(artifactHas(signature),
      `the built receiver artifact lost the directory-scoped service worker registration (${JSON.stringify(String(signature))}); removing the build wiring cannot keep the fingerprint equal`)
  }
})
