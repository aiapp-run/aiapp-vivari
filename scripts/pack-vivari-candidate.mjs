import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const DEFAULT_LOCAL_ORIGIN = 'http://127.0.0.1:19690'
export const HOSTED_ORIGIN = 'https://vivari.aiapp.run'
const LOOPBACK_ORIGIN_RE = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}$/
const CORE_DIST_ENTRIES = [
  'dist/build/index.js',
  'dist/contracts/plugin-layers.js',
  'dist/contracts/hash.js',
  'dist/runtime/hosted-entry.js',
  'dist/build/dual-namespace-guard.js',
]

export function resolveAiappCoreDir(explicit = process.env.AIAPP_CORE_DIR) {
  if (typeof explicit !== 'string' || explicit.trim() === '') {
    throw new Error('AIAPP_CORE_DIR is required; set it to an absolute aiapp-core checkout')
  }
  const coreDir = explicit.trim()
  if (!isAbsolute(coreDir)) {
    throw new Error(`AIAPP_CORE_DIR must be an absolute path, got ${JSON.stringify(coreDir)}`)
  }
  return resolve(coreDir)
}

export function aiappCoreDistStatus(coreDir = resolveAiappCoreDir()) {
  const missing = CORE_DIST_ENTRIES.filter((rel) => !existsSync(join(coreDir, rel)))
  return { coreDir, ready: missing.length === 0, missing }
}

export async function importAiappCore(coreDir = resolveAiappCoreDir()) {
  const status = aiappCoreDistStatus(coreDir)
  if (!status.ready) {
    throw new Error(
      `aiapp-core dist unavailable at ${status.coreDir}: missing ${status.missing.join(', ')} (set AIAPP_CORE_DIR or build dist)`,
    )
  }
  const build = await import(pathToFileURL(join(coreDir, 'dist/build/index.js')).href)
  const layers = await import(pathToFileURL(join(coreDir, 'dist/contracts/plugin-layers.js')).href)
  const hash = await import(pathToFileURL(join(coreDir, 'dist/contracts/hash.js')).href)
  const runtime = await import(pathToFileURL(join(coreDir, 'dist/runtime/hosted-entry.js')).href)
  const guard = await import(pathToFileURL(join(coreDir, 'dist/build/dual-namespace-guard.js')).href)
  return {
    coreDir: status.coreDir,
    buildApp: build.buildApp,
    auditLayer1StaticFirstScreen: layers.auditLayer1StaticFirstScreen,
    DEFAULT_FORBIDDEN_PRIVATE_MARKERS: layers.DEFAULT_FORBIDDEN_PRIVATE_MARKERS,
    digestOf: hash.digestOf,
    handleHostedRequest: runtime.handleHostedRequest,
    validatePluginDirDualNamespaces: guard.validatePluginDirDualNamespaces,
  }
}

function isLoopbackOrigin(origin) {
  return LOOPBACK_ORIGIN_RE.test(origin)
}

function parseJson(text, path) {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`invalid JSON at ${path}: ${String(error)}`)
  }
}

function readShellArtifactBytes(workDir, lock) {
  const indexHtml = lock.artifacts.find((artifact) => artifact.role === 'index-html')
  if (indexHtml === undefined) {
    throw new Error('built release lock declares no index-html artifact')
  }
  return {
    role: indexHtml.role,
    digest: indexHtml.digest,
    bytes: readFileSync(join(workDir, 'artifacts', indexHtml.digest.slice('sha256:'.length))),
  }
}

export async function packVivariCandidate(options = {}) {
  const { buildApp, auditLayer1StaticFirstScreen, DEFAULT_FORBIDDEN_PRIVATE_MARKERS } = await importAiappCore(
    options.coreDir,
  )
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT)
  const origin = options.origin ?? DEFAULT_LOCAL_ORIGIN
  if (!isLoopbackOrigin(origin) && !/^https:\/\/[a-z0-9.-]+$/.test(origin)) {
    throw new Error(`--origin must be a loopback http origin or a canonical https origin, got ${JSON.stringify(origin)}`)
  }
  const outDir = resolve(options.outDir ?? join(repoRoot, 'out/vivari-candidate'))
  const stagedDir = join(outDir, 'staged')
  rmSync(outDir, { recursive: true, force: true })
  mkdirSync(stagedDir, { recursive: true })

  const sourceAppJsonPath = join(repoRoot, 'app/app.json')
  const sourceAppJson = parseJson(readFileSync(sourceAppJsonPath, 'utf8'), sourceAppJsonPath)
  const stagedAppJson = { ...sourceAppJson, domains: [origin] }
  const stagedAppJsonPath = join(stagedDir, 'app.json')
  writeFileSync(stagedAppJsonPath, `${JSON.stringify(stagedAppJson, null, 2)}\n`, 'utf8')

  const hostedOriginAllowlist = isLoopbackOrigin(origin) ? undefined : [origin]
  const build = await buildApp({
    appJsonPath: stagedAppJsonPath,
    workDir: outDir,
    pluginDirs: { 'vivari-shell': join(repoRoot, 'app') },
    ...(hostedOriginAllowlist === undefined ? {} : { hostedOriginAllowlist }),
  })

  const lockBytes = readFileSync(join(outDir, 'lock.json'))
  const lockPath = join(outDir, 'lock.json')
  const lock = parseJson(lockBytes.toString('utf8'), lockPath)
  const shell = readShellArtifactBytes(outDir, lock)
  const verdict = auditLayer1StaticFirstScreen({
    html: Buffer.from(shell.bytes).toString('utf8'),
    contract: { forbiddenPrivateMarkers: DEFAULT_FORBIDDEN_PRIVATE_MARKERS },
  })
  if (verdict.kind !== 'pass') {
    throw new Error(`layer-1 static first-screen audit failed on the built candidate: ${JSON.stringify(verdict)}`)
  }

  return {
    releaseId: build.releaseId,
    lock: build.lock,
    lockBytes,
    outDir,
    stagedAppJsonPath,
    origin,
    hostedOriginAllowlist,
    shellAudit: verdict,
    shellDigest: shell.digest,
  }
}

export async function stageVivariCandidateDirectory(options = {}) {
  const { digestOf } = await importAiappCore(options.coreDir)
  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT)
  const origin = options.origin ?? DEFAULT_LOCAL_ORIGIN
  const candidateRoot = resolve(options.outDir ?? join(repoRoot, 'out/vivari-candidate'))
  const packed = await packVivariCandidate({
    origin,
    outDir: join(candidateRoot, 'built'),
    repoRoot,
    ...(options.coreDir === undefined ? {} : { coreDir: options.coreDir }),
  })
  const candidateDir = join(candidateRoot, 'candidate')
  const artifactsDir = join(candidateDir, 'artifacts')
  mkdirSync(artifactsDir, { recursive: true })
  writeFileSync(join(candidateDir, 'lock.json'), packed.lockBytes)
  for (const artifact of packed.lock.artifacts) {
    const hex = artifact.digest.slice('sha256:'.length)
    writeFileSync(join(artifactsDir, hex), readFileSync(join(packed.outDir, 'artifacts', hex)))
  }
  const candidateManifest = {
    schema: 'app-candidate.v1',
    appId: packed.lock.app.id,
    appVersion: options.appVersion ?? '0.1.0',
    environment: packed.lock.app.environment,
    releaseId: packed.releaseId,
    lockDigest: packed.releaseId,
    lockFileSha256: digestOf(packed.lockBytes),
    workDir: '.',
    lockPath: 'lock.json',
    kernelVersion: packed.lock.kernel.version,
    allowedOrigins: [origin],
    sourceMode: 'core-build',
    artifacts: packed.lock.artifacts.map((artifact) => ({
      role: artifact.role,
      path: `artifacts/${artifact.digest.slice('sha256:'.length)}`,
      sha256: artifact.digest,
      mediaType: artifact.mediaType,
      byteSize: artifact.byteSize,
    })),
  }
  writeFileSync(join(candidateDir, 'candidate.json'), `${JSON.stringify(candidateManifest, null, 2)}\n`, 'utf8')
  return {
    ...packed,
    candidateRoot,
    workRoot: candidateRoot,
    candidateDir,
    candidateManifest,
  }
}

export function createCatalogFaceFromLock(lock, releaseId) {
  return {
    resolveEntry(origin) {
      if (!lock.app.domains.includes(origin)) {
        return { status: 'not-found' }
      }
      return {
        status: 'ok',
        appId: lock.app.id,
        environment: lock.app.environment,
        releaseId,
        canonicalOrigin: origin,
        publicOrigins: [...lock.app.domains],
        hostDepsRevoked: false,
        artifacts: lock.artifacts.map((artifact) => ({
          role: artifact.role,
          digest: artifact.digest,
          mediaType: artifact.mediaType,
        })),
      }
    },
  }
}

export function createArtifactFaceFromWorkDir(workDir) {
  return {
    async loadArtifact(digest) {
      const path = join(workDir, 'artifacts', digest.slice('sha256:'.length))
      if (!existsSync(path)) return null
      return new Uint8Array(readFileSync(path))
    },
  }
}

async function main() {
  const args = process.argv.slice(2)
  let origin = DEFAULT_LOCAL_ORIGIN
  let outDir
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--origin') {
      const value = args[i + 1]
      if (typeof value !== 'string' || value.length === 0) throw new Error('--origin requires a value')
      origin = value
      i += 1
      continue
    }
    if (arg === '--out') {
      const value = args[i + 1]
      if (typeof value !== 'string' || value.length === 0) throw new Error('--out requires a value')
      outDir = value
      i += 1
      continue
    }
    throw new Error(`unknown argument ${JSON.stringify(arg)} (supported: --origin <origin>, --out <dir>)`)
  }
  const packed = await packVivariCandidate({ origin, ...(outDir === undefined ? {} : { outDir }) })
  process.stdout.write(
    `${JSON.stringify(
      {
        releaseId: packed.releaseId,
        origin: packed.origin,
        hostedOriginAllowlist: packed.hostedOriginAllowlist,
        lockPath: join(packed.outDir, 'lock.json'),
        shellAudit: packed.shellAudit,
        shellDigest: packed.shellDigest,
      },
      null,
      2,
    )}\n`,
  )
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
