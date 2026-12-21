import { createHash } from 'node:crypto'
import { createRequire, isBuiltin } from 'node:module'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { rmSync } from 'node:fs'
import { access, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createVivariNetworkBoundaryPlugin, NETWORK_BOUNDARY_TRANSFORM_SIGNATURES } from './local-network-transform.ts'
import { createLocalServiceWorkerScopePlugin, SERVICE_WORKER_SCOPE_TRANSFORM_SIGNATURES } from './local-service-worker-scope.ts'
import {
  createLocalVivariRuntimeManifest,
  requireEmptyLocalVivariOutputDirectory,
  type LocalVivariRuntimeManifest,
  type ReceiverArtifactIdentity,
} from './local-assets.ts'

interface VitePreviewServer {
  close(): Promise<void>
}

interface ViteModule {
  build(config: Record<string, unknown>): Promise<unknown>
  preview(config: Record<string, unknown>): Promise<VitePreviewServer>
}

export interface VivariDevelopmentOptions {
  /** The immutable, read-only Vivari source checkout. */
  readonly studioRoot: string
  /** A local package-only dependency install containing the pinned Studio Vite config and node_modules. */
  readonly toolchainRoot?: string
  readonly apiOrigin: string
  readonly editorPort?: number
  readonly previewPort?: number
  /** Explicit internal IDE debug mode; normal execution boots only the SDK. */
  readonly studio?: boolean
  /** Local-only receiver; source travels through same-origin BroadcastChannel, not the API. */
  readonly localTransport?: boolean
}

export interface VivariDevelopmentRuntime {
  readonly editorOrigin: string
  readonly previewOrigin: string
  close(): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const editorHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
}

const previewHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'Cross-Origin-Resource-Policy': 'cross-origin',
}

function getVite(toolchainRoot: string): ViteModule {
  const require = createRequire(resolve(toolchainRoot, 'package.json'))
  const loaded: unknown = require('vite')
  if (typeof loaded !== 'object' || loaded === null) throw new Error('The DSH toolchain Vite runtime is unavailable.')
  const module = loaded as Partial<ViteModule>
  if (typeof module.build !== 'function' || typeof module.preview !== 'function') {
    throw new Error('The DSH toolchain Vite runtime has an unexpected API.')
  }
  return module as ViteModule
}

function previewHeaderPlugin(runtimeAssets: ReadonlySet<string>): Record<string, unknown> {
  return {
    name: 'dsh-vivari-mode-b-preview-headers',
    configurePreviewServer(server: { middlewares: { use(handler: (request: { url?: string }, response: { setHeader(name: string, value: string): void; statusCode: number; end(value?: string): void }, next: () => void) => void): void } }) {
      server.middlewares.use((request, response, next) => {
        const pathname = new URL(request.url ?? '/', 'http://preview.invalid').pathname
        const runtimePage = pathname === '/sw.js' || pathname === '/__vv-bridge.html' || pathname === '/__vv-bridge'
          || pathname === '/__vv-preview-boot.html' || pathname === '/__vv-preview-boot'
        const runtimeAsset = runtimeAssets.has(pathname)
        const devtoolsAsset = pathname.startsWith('/devtools/') || pathname.startsWith('/vv-devtools/')
        if (!runtimePage && !runtimeAsset && !devtoolsAsset) {
          response.statusCode = 404
          response.end('Not found')
          return
        }
        for (const [name, value] of Object.entries(previewHeaders)) response.setHeader(name, value)
        if (pathname === '/sw.js') response.setHeader('Service-Worker-Allowed', '/')
        next()
      })
    },
  }
}

function isBlockedNormalizedPreviewPath(pathname: string): boolean {
  const normalized = pathname.replaceAll('\\', '/')
  if (normalized.startsWith('/@fs/') || normalized === '/@fs') return true
  return normalized.split('/').some(part =>
    part === '.git'
    || part.startsWith('.env')
    || part.startsWith('.dev.vars')
    || /\.(?:pem|crt|key)$/i.test(part),
  )
}

export function isBlockedEditorPreviewPath(rawUrl: string): boolean {
  let pathname: string
  try {
    pathname = new URL(rawUrl, 'http://editor.invalid').pathname
  } catch {
    return true
  }
  if (isBlockedNormalizedPreviewPath(pathname)) return true
  let current = pathname
  for (let round = 0; round < 4; round += 1) {
    if (!current.includes('%')) break
    let next: string
    try {
      next = decodeURIComponent(current)
    } catch {
      return true
    }
    if (/[\x00-\x1f\x7f\\]/.test(next)) return true
    if (next === current) break
    current = next
  }
  if (current.includes('%')) return true
  return isBlockedNormalizedPreviewPath(current)
}

function editorPreviewGuardPlugin(): Record<string, unknown> {
  return {
    name: 'dsh-vivari-editor-preview-guard',
    configurePreviewServer(server: { middlewares: { use(handler: (request: { url?: string }, response: { statusCode: number; end(value?: string): void }, next: () => void) => void): void } }) {
      server.middlewares.use((request, response, next) => {
        if (isBlockedEditorPreviewPath(request.url ?? '/')) {
          response.statusCode = 404
          response.end('Not found')
          return
        }
        next()
      })
    },
  }
}

function studioDependencyResolver(toolchainRoot: string): Record<string, unknown> {
  const importer = resolve(toolchainRoot, 'vite.config.ts')
  return {
    name: 'dsh-vivari-studio-dependency-resolver',
    enforce: 'post',
    async resolveId(this: {
      resolve(source: string, importer: string, options: { skipSelf: boolean }): Promise<{ id: string } | null>
    }, id: string) {
      const queryAt = id.indexOf('?')
      const specifier = queryAt < 0 ? id : id.slice(0, queryAt)
      const query = queryAt < 0 ? '' : id.slice(queryAt)
      if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('\0') || isBuiltin(specifier)) return null
      const resolved = await this.resolve(specifier, importer, { skipSelf: true })
      return resolved ? `${resolved.id}${query}` : null
    },
  }
}

function studioBufferResolver(toolchainRoot: string): Record<string, unknown> {
  const require = createRequire(resolve(toolchainRoot, 'package.json'))
  return {
    name: 'dsh-vivari-buffer-polyfill',
    enforce: 'pre',
    resolveId(id: string) {
      const queryAt = id.indexOf('?')
      const specifier = queryAt < 0 ? id : id.slice(0, queryAt)
      if (specifier !== 'buffer' && !specifier.startsWith('buffer/')) return null
      try { return `${require.resolve(specifier === 'buffer' ? 'buffer/' : specifier)}${queryAt < 0 ? '' : id.slice(queryAt)}` }
      catch { return null }
    },
  }
}

async function studioConfig(toolchainRoot: string): Promise<Record<string, unknown>> {
  const url = pathToFileURL(resolve(toolchainRoot, 'vite.config.ts'))
  url.searchParams.set('dsh-run', crypto.randomUUID())
  const imported: unknown = await import(url.href)
  if (!isRecord(imported) || !isRecord(imported.default)) throw new Error('The pinned Studio Vite config is unavailable.')
  const config = imported.default
  const rawPlugins: unknown[] = []
  const appendPlugins = async (entries: unknown[], target: unknown[]): Promise<void> => {
    for (const entry of entries) {
      const resolved: unknown = await Promise.resolve(entry)
      if (Array.isArray(resolved)) await appendPlugins(resolved, target)
      else if (resolved) target.push(resolved)
    }
  }
  await appendPlugins(Array.isArray(config.plugins) ? config.plugins : [], rawPlugins)
  if (!rawPlugins.some(plugin => isRecord(plugin) && plugin.name === '@rolldown/plugin-babel')) {
    throw new Error('The pinned Studio React Compiler plugin was not found.')
  }
  if (!rawPlugins.some(plugin => isRecord(plugin) && plugin.name === 'unplugin-icons')) {
    throw new Error('The pinned Studio icon plugin was not found.')
  }
  const required = createRequire(resolve(toolchainRoot, 'package.json'))
  const iconsModule: unknown = required('unplugin-icons/vite')
  if (typeof iconsModule !== 'function') throw new Error('The pinned Studio icon plugin factory is unavailable.')
  const iconFactory = iconsModule as (options: Record<string, unknown>) => unknown
  const iconPlugin: unknown = await Promise.resolve(iconFactory({ compiler: 'jsx', jsx: 'react', collectionsNodeResolvePath: toolchainRoot }))
  const plugins: unknown[] = []
  const replacement: unknown[] = []
  await appendPlugins(Array.isArray(iconPlugin) ? iconPlugin : [iconPlugin], replacement)
  // This is an optional React Compiler optimization. It resolves its Babel plugin
  // from process.cwd(), which belongs to the API/Vite host in the composed dev
  // server; keep the original React/Vite UI plugins while omitting that transform.
  // The icon plugin gets its collection resolver rooted at the isolated Studio deps.
  for (const plugin of rawPlugins) {
    if (isRecord(plugin) && plugin.name === '@rolldown/plugin-babel') continue
    if (isRecord(plugin) && plugin.name === 'unplugin-icons') plugins.push(...replacement)
    else plugins.push(plugin)
  }
  return { ...config, plugins }
}

function config(options: {
  appRoot: string
  studioRoot: string
  toolchainRoot: string
  productHostSource: string
  repositoryRoot: string
  previewOrigin: string
  distDir: string
  editorPort: number
  previewPort: number
  editorPreview: boolean
  includePreviewPlugin: boolean
  localTransport?: boolean
  /** Vite base used by a namespaced, build-only local receiver artifact. */
  base?: string
  runtimeAssets?: ReadonlySet<string>
  /** Observes the modules of both receiver graphs and the participating transform sources. */
  observeBuildInputs?: { readonly collector: ReceiverBuildInputCollector }
  studioConfig: Record<string, unknown>
}): Record<string, unknown> {
  const original = options.studioConfig
  const originalServer = isRecord(original.server) ? original.server : {}
  const originalServerFs = isRecord(originalServer.fs) ? originalServer.fs : {}
  const originalResolve = isRecord(original.resolve) ? original.resolve : {}
  const originalAliases = isRecord(originalResolve.alias) ? originalResolve.alias : {}
  const originalPreview = isRecord(original.preview) ? original.preview : {}
  const originalBuild = isRecord(original.build) ? original.build : {}
  if (options.includePreviewPlugin && !options.runtimeAssets) throw new Error('The preview origin requires a runtime-asset allowlist.')
  const plugins = [
    ...(Array.isArray(original.plugins) ? original.plugins : []),
    studioBufferResolver(options.toolchainRoot),
    studioDependencyResolver(options.toolchainRoot),
    ...(options.editorPreview ? [editorPreviewGuardPlugin()] : []),
    ...(options.includePreviewPlugin ? [previewHeaderPlugin(options.runtimeAssets!)] : []),
    ...(options.localTransport ? [createLocalServiceWorkerScopePlugin(resolve(options.studioRoot, '../core/src/bridge.ts'))] : []),
    ...(options.observeBuildInputs ? [collectBuildModules(options.observeBuildInputs.collector, 'main')] : []),
  ]
  return {
    ...original,
    configFile: false,
    root: options.appRoot,
    base: options.base ?? '/',
    publicDir: resolve(options.studioRoot, 'public'),
    define: {
      'import.meta.env.VITE_PREVIEW_ORIGIN': JSON.stringify(options.previewOrigin),
      'import.meta.env.VITE_PREVIEW_POPOUT': JSON.stringify('isolated'),
      'import.meta.env.VITE_PREVIEW_WILDCARD_DOMAIN': JSON.stringify(''),
    },
    plugins,
    resolve: { ...originalResolve,
      dedupe: [...new Set([...(Array.isArray(originalResolve.dedupe)
        ? originalResolve.dedupe.filter((entry): entry is string => typeof entry === 'string') : []), 'react', 'react-dom'])],
      alias: {
        ...originalAliases,
        '@': resolve(options.studioRoot, 'src'),
        '@vivari/core': resolve(options.studioRoot, '../core/src/index.ts'),
      },
    },
    server: { ...originalServer,
      host: '127.0.0.1', port: options.editorPort, strictPort: true, headers: editorHeaders,
      fs: { ...originalServerFs,
        allow: [options.appRoot, options.toolchainRoot, options.repositoryRoot, options.studioRoot, options.productHostSource],
        deny: [...new Set([...(Array.isArray(originalServerFs.deny) ? originalServerFs.deny.filter((entry): entry is string => typeof entry === 'string') : []), '**/.dev.vars*', '**/.env*', '**/.git/**', '**/*.{pem,crt,key}'])],
      },
    },
    preview: { ...originalPreview, host: '127.0.0.1', port: options.editorPreview ? options.editorPort : options.previewPort, strictPort: true, headers: options.editorPreview ? editorHeaders : previewHeaders },
    build: { ...originalBuild, outDir: options.distDir, emptyOutDir: true },
    worker: { format: 'es', ...(options.localTransport ? { plugins: () => [createVivariNetworkBoundaryPlugin(
      resolve(options.studioRoot, '../core/src/workers/fetcher-worker.ts'),
      resolve(options.studioRoot, '../core/src/workers/process-worker.ts'),
      resolve(options.productHostSource, 'src/network-boundary.ts'),
    ), ...(options.observeBuildInputs ? [collectBuildModules(options.observeBuildInputs.collector, 'worker')] : [])] } : {}) },
  }
}

function runtimeOnlyGraph(): Record<string, unknown> {
  return { name: 'vivari-runtime-only-graph',
    generateBundle(this: { error(message: string): never }, _options: unknown, bundle: Record<string, { type: string; modules?: Record<string, unknown> }>) {
      const forbidden = Object.values(bundle).flatMap(chunk => Object.keys(chunk.modules ?? {}))
        .filter(path => /\/studio\/src\/|\/node_modules\/(?:react(?:-dom)?|monaco-editor)\//.test(path))
      if (forbidden.length) this.error(`Runtime-only receiver imported IDE/UI modules: ${forbidden.join(', ')}`)
    },
  }
}

interface ReceiverBuildInputCollector {
  readonly main: string[]
  readonly worker: string[]
  readonly transformSourceSignatures: readonly TransformSourceSignatures[]
  readonly transformSourceHits: Set<string>
}

interface TransformSourceSignatures {
  readonly source: string
  readonly signatures: readonly (string | RegExp)[]
}

function matchesBuildSignature(code: string, signature: string | RegExp): boolean {
  return typeof signature === 'string' ? code.includes(signature) : signature.test(code)
}

function collectBuildModules(collector: ReceiverBuildInputCollector, graph: 'main' | 'worker'): Record<string, unknown> {
  return { name: `vivari-build-input-collector:${graph}`,
    generateBundle(_options: unknown, bundle: Record<string, { type: string; modules?: Record<string, unknown>; code?: unknown }>) {
      for (const chunk of Object.values(bundle)) {
        collector[graph].push(...Object.keys(chunk.modules ?? {}))
        const code = typeof chunk.code === 'string' ? chunk.code : ''
        for (const entry of collector.transformSourceSignatures) {
          if (entry.signatures.some(signature => matchesBuildSignature(code, signature))) collector.transformSourceHits.add(entry.source)
        }
      }
    },
  }
}

interface ReceiverBuildRoots {
  readonly appRoot: string
  readonly packageRoot: string
  readonly adapterRoot: string
  readonly productRoot: string
  readonly studioRoot: string
  readonly toolchainRoot: string
}

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`)
}

function classifyLocalBuildModule(modulePath: string, roots: ReceiverBuildRoots): string | undefined {
  if (modulePath.startsWith('\0')) return undefined
  const queryAt = modulePath.indexOf('?')
  const path = resolve(queryAt < 0 ? modulePath : modulePath.slice(0, queryAt))
  if (isUnder(path, roots.appRoot)) {
    const staged = relative(roots.appRoot, path)
    if (staged === 'runtime-config.ts') return undefined
    return resolve(roots.packageRoot, staged)
  }
  if (isUnder(path, resolve(roots.studioRoot, '../..')) || isUnder(path, resolve(roots.toolchainRoot, '../..'))) return undefined
  if (path.includes(`${sep}node_modules${sep}`)) return undefined
  return isUnder(path, roots.productRoot) ? path : undefined
}

export const RECEIVER_APP_ROOT_FILES = [
  'index.html', 'launch.ts', 'bootstrap.ts', 'main.tsx', 'development-app.tsx',
  'runtime-client.ts', 'runtime-main.ts', 'local-runtime-main.ts',
]
export const RECEIVER_APP_SRC_FILES = [
  'studio-source.ts', 'runtime-source.ts', 'local-channel.ts', 'connection-handoff.ts', 'local-preview-origin.ts',
  'source-contract.ts', 'launch-contract.ts', 'relay-contract.ts',
]
/** Repository-local files the localTransport build reads outside the staged receiver copies,
 * relative to the vivari-runtime package root. `tests/receiver-build-inputs.test.ts`
 * reconciles this list against the modules a real build actually reads. */
export const RECEIVER_BUILD_INPUT_FILES = [
  'src/local-network-transform.ts', 'src/local-service-worker-scope.ts', 'src/network-boundary.ts',
]

export interface ReceiverFingerprintScope {
  readonly kind: 'root' | 'src' | 'build-input'
  readonly root: string
  readonly files: readonly string[]
}

export function receiverFingerprintScopes(packageRoot: string, adapterRoot: string): readonly ReceiverFingerprintScope[] {
  const packageRootPath = resolve(packageRoot)
  return [
    { kind: 'root', root: packageRootPath, files: RECEIVER_APP_ROOT_FILES },
    { kind: 'src', root: resolve(adapterRoot), files: RECEIVER_APP_SRC_FILES },
    { kind: 'build-input', root: packageRootPath, files: RECEIVER_BUILD_INPUT_FILES },
  ]
}

/** Identity of every repository-local input a receiver artifact was built from: an order-fixed
 * sha256 over exactly receiverFingerprintScopes(packageRoot, adapterRoot). Artifact caches must
 * compare this digest, not just the Vivari revision, or a stale bundle outlives a source change. */
export async function computeReceiverSourceDigest(packageRoot: string, adapterRoot: string): Promise<string> {
  const digest = createHash('sha256')
  for (const scope of receiverFingerprintScopes(packageRoot, adapterRoot)) {
    for (const file of scope.files) {
      digest.update(`${scope.kind}\0${file}\0`)
      digest.update(await readFile(resolve(scope.root, file)))
      digest.update('\0')
    }
  }
  return digest.digest('hex')
}

export type { ReceiverArtifactIdentity }

/** Consumers must compare all three values. */
export async function computeReceiverArtifactIdentity(
  prepared: { readonly revision: string; readonly lockDigest: string },
  packageRoot: string,
  adapterRoot: string,
): Promise<ReceiverArtifactIdentity> {
  return {
    revision: prepared.revision,
    preparationLockDigest: prepared.lockDigest,
    receiverSourceDigest: await computeReceiverSourceDigest(packageRoot, adapterRoot),
  }
}

function runtimeConfigSource(apiOrigin: string, previewOrigin: string, runtimeBase: string): string {
  return `export const browserDevelopmentApiOrigin = ${JSON.stringify(apiOrigin)} as const\nexport const browserDevelopmentPreviewOrigin = ${JSON.stringify(previewOrigin)} as const\nexport const browserDevelopmentRuntimeBase = ${JSON.stringify(runtimeBase)} as const\n`
}

async function populateReceiverApp(
  appRoot: string,
  adapterRoot: string,
  toolchainRoot: string,
  apiOrigin: string,
  previewOrigin: string,
  runtimeBase: string,
  onLocalRead?: (source: string) => void,
): Promise<void> {
  const packageRoot = resolve(adapterRoot, '..')
  await symlink(resolve(toolchainRoot, 'node_modules'), resolve(appRoot, 'node_modules'))
  for (const file of RECEIVER_APP_ROOT_FILES) {
    const source = resolve(packageRoot, file)
    onLocalRead?.(source)
    await copyFile(source, resolve(appRoot, file))
  }
  await mkdir(resolve(appRoot, 'src'), { recursive: true })
  for (const file of RECEIVER_APP_SRC_FILES) {
    const source = resolve(adapterRoot, file)
    onLocalRead?.(source)
    await copyFile(source, resolve(appRoot, 'src', file))
  }
  await writeFile(resolve(appRoot, 'runtime-config.ts'), runtimeConfigSource(apiOrigin, previewOrigin, runtimeBase))
}

async function selectLocalRuntimeEntry(appRoot: string): Promise<void> {
  await writeFile(resolve(appRoot, 'bootstrap.ts'), "void import('./local-runtime-main.ts')\n")
  const html = await readFile(resolve(appRoot, 'index.html'), 'utf8')
  await writeFile(resolve(appRoot, 'index.html'), html.replace('Vivari Studio · DSH development', 'DSH browser runtime'))
}

function receiverConfig(originalConfig: Record<string, unknown>): Record<string, unknown> {
  return { ...originalConfig,
    plugins: [...(Array.isArray(originalConfig.plugins) ? originalConfig.plugins : []).filter(plugin => isRecord(plugin)
      && ['vv-cross-origin-isolation', 'vv-precache-and-hints'].includes(String(plugin.name))), runtimeOnlyGraph()] }
}

async function verifyLocalRuntimeArtifact(outputDirectory: string, manifest: LocalVivariRuntimeManifest): Promise<void> {
  const builtHtml = await readFile(resolve(outputDirectory, 'index.html'), 'utf8')
  const entryMatch = builtHtml.match(/<script\b[^>]*\bsrc="([^"]+\.js)"[^>]*>/)
  if (!entryMatch) throw new Error('The local Vivari build did not emit an identifiable browser entry script.')
  const entryPath = new URL(entryMatch[1]!, 'http://artifact.invalid').pathname
  if (!entryPath.startsWith(manifest.base)) throw new Error('The local Vivari entry script escaped its configured URL namespace.')

  const serviceWorkerSource = await readFile(resolve(outputDirectory, 'sw.js'), 'utf8')
  await Promise.all([
    readFile(resolve(outputDirectory, '__vv-bridge.html'), 'utf8'),
    readFile(resolve(outputDirectory, '__vv-preview-boot.html'), 'utf8'),
    access(resolve(outputDirectory, 'vendor/npm-pack.bin')),
  ])
  const manifestStart = 'const __VV_PRECACHE__ = '
  const manifestAt = serviceWorkerSource.indexOf(manifestStart)
  const manifestEnd = serviceWorkerSource.indexOf(';', manifestAt)
  if (manifestAt < 0 || manifestEnd < 0) throw new Error('The local Vivari build did not emit its runtime asset manifest.')
  const parsed: unknown = JSON.parse(serviceWorkerSource.slice(manifestAt + manifestStart.length, manifestEnd))
  if (!isRecord(parsed) || !Array.isArray(parsed.assets) || !parsed.assets.every(asset => typeof asset === 'string')
    || !parsed.assets.every(asset => asset.startsWith(manifest.base))
    || parsed.shell !== `${manifest.base}index.html`
    || !Array.isArray(parsed.prefixes) || !parsed.prefixes.includes(`${manifest.base}assets/`)) {
    throw new Error('The local Vivari asset manifest escaped its configured URL namespace.')
  }
}

export interface LocalVivariRuntimeAssetOptions {
  /** Prepared Vivari Studio source tree; source checkouts are never modified. */
  readonly studioRoot: string
  /** Matching isolated Studio dependency install. */
  readonly toolchainRoot?: string
  /** Explicit empty target, normally the image's `vivari/` directory. */
  readonly outputDirectory: string
  /** Loopback origin for Mode B or the build-time same-origin sentinel for Mode A. */
  readonly previewOrigin: string
  /** The prepared, pinned 40-character Vivari source revision. */
  readonly vivariCommit: string
  readonly preparationLockDigest: string
  /** Observes the repository-local files this real build read: staged receiver sources and
   * directly bundled local modules. `tests/receiver-build-inputs.test.ts` reconciles this
   * against the fingerprint scope. */
  readonly onLocalBuildInput?: (files: readonly string[]) => void
}

/** Build a namespaced receiver artifact with the normal pinned Studio Vite pipeline and no servers. */
export async function buildLocalVivariRuntimeAssets(
  options: LocalVivariRuntimeAssetOptions,
): Promise<LocalVivariRuntimeManifest> {
  const adapterRoot = dirname(fileURLToPath(import.meta.url))
  const packageRoot = resolve(adapterRoot, '..')
  const receiverIdentity = await computeReceiverArtifactIdentity(
    { revision: options.vivariCommit, lockDigest: options.preparationLockDigest },
    packageRoot,
    adapterRoot,
  )
  const manifest = createLocalVivariRuntimeManifest(options.previewOrigin, receiverIdentity)
  const outputDirectory = await requireEmptyLocalVivariOutputDirectory(options.outputDirectory)
  const studioRoot = resolve(options.studioRoot)
  const toolchainRoot = resolve(options.toolchainRoot ?? process.env.DSH_VIVARI_STUDIO_TOOLCHAIN ?? studioRoot)
  const productRoot = resolve(adapterRoot, '../../..')
  const productHostSource = resolve(productRoot, 'packages/vivari-runtime')
  const repositoryRoot = resolve(studioRoot, '../..')
  const appRoot = await mkdtemp(resolve(tmpdir(), 'dsh-vivari-local-build-'))
  const buildReadLocalFiles = new Set<string>()
  const collector: ReceiverBuildInputCollector = {
    main: [],
    worker: [],
    transformSourceSignatures: [
      { source: resolve(packageRoot, 'src/local-network-transform.ts'), signatures: NETWORK_BOUNDARY_TRANSFORM_SIGNATURES },
      { source: resolve(packageRoot, 'src/local-service-worker-scope.ts'), signatures: SERVICE_WORKER_SCOPE_TRANSFORM_SIGNATURES },
    ],
    transformSourceHits: new Set<string>(),
  }
  try {
    await populateReceiverApp(appRoot, adapterRoot, toolchainRoot, '', manifest.previewOrigin, manifest.base,
      source => { buildReadLocalFiles.add(source) })
    await selectLocalRuntimeEntry(appRoot)
    const originalConfig = await studioConfig(toolchainRoot)
    const localReceiverConfig = receiverConfig(originalConfig)
    await getVite(toolchainRoot).build(config({
      appRoot,
      studioRoot,
      toolchainRoot,
      productHostSource,
      repositoryRoot,
      previewOrigin: manifest.previewOrigin,
      distDir: outputDirectory,
      editorPort: Number(process.env.DSH_VIVARI_LOCAL_BUILD_EDITOR_PORT ?? 19965),
      previewPort: Number(process.env.DSH_VIVARI_LOCAL_BUILD_PREVIEW_PORT ?? 19966),
      editorPreview: false,
      includePreviewPlugin: false,
      localTransport: true,
      base: manifest.base,
      observeBuildInputs: { collector },
      studioConfig: localReceiverConfig,
    }))
    for (const graph of ['main', 'worker'] as const) {
      for (const modulePath of collector[graph]) {
        const localInput = classifyLocalBuildModule(modulePath,
          { appRoot, packageRoot, adapterRoot, productRoot, studioRoot, toolchainRoot })
        if (localInput !== undefined) buildReadLocalFiles.add(localInput)
      }
    }
    for (const source of collector.transformSourceHits) buildReadLocalFiles.add(source)
    options.onLocalBuildInput?.([...buildReadLocalFiles].sort())
    await verifyLocalRuntimeArtifact(outputDirectory, manifest)
    await writeFile(resolve(outputDirectory, 'local-runtime.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    return manifest
  } finally {
    await rm(appRoot, { recursive: true, force: true })
  }
}

/** Build the SDK receiver (or explicit Studio debug UI) with isolated preview. */
export async function startVivariDevelopment(options: VivariDevelopmentOptions): Promise<VivariDevelopmentRuntime> {
  if (options.localTransport && options.studio) throw Error('Local transport uses the SDK receiver, not Studio')
  const studioRoot = resolve(options.studioRoot)
  const toolchainRoot = resolve(options.toolchainRoot ?? process.env.DSH_VIVARI_STUDIO_TOOLCHAIN ?? studioRoot)
  const adapterRoot = dirname(fileURLToPath(import.meta.url))
  const productRoot = resolve(adapterRoot, '../../..')
  const productHostSource = resolve(productRoot, 'packages/vivari-runtime')
  const repositoryRoot = resolve(studioRoot, '../..')
  const editorPort = options.editorPort ?? Number(process.env.DSH_VIVARI_EDITOR_PORT ?? 19967)
  const previewPort = options.previewPort ?? Number(process.env.DSH_VIVARI_PREVIEW_PORT ?? 19968)
  if (editorPort === previewPort) throw new Error('The editor and preview require different ports.')
  const editorOrigin = `http://127.0.0.1:${editorPort}`
  const previewOrigin = `http://127.0.0.1:${previewPort}`
  const api = new URL(options.apiOrigin)
  if (api.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(api.hostname) || !api.port || api.origin !== options.apiOrigin
    || api.hostname === new URL(editorOrigin).hostname) throw new Error('The API must be a loopback origin on a different hostname from the editor.')
  const vite = getVite(toolchainRoot)
  const appRoot = await mkdtemp(resolve(tmpdir(), 'dsh-vivari-app-'))
  const distDir = await mkdtemp(resolve(tmpdir(), 'dsh-vivari-preview-'))
  const cleanupOnExit = () => {
    rmSync(distDir, { recursive: true, force: true })
    rmSync(appRoot, { recursive: true, force: true })
  }
  process.once('exit', cleanupOnExit)
  const cleanup = async () => {
    try { await Promise.all([rm(distDir, { recursive: true, force: true }), rm(appRoot, { recursive: true, force: true })]) }
    finally { process.removeListener('exit', cleanupOnExit) }
  }
  const runtimeBase = '/'
  const base = { appRoot, studioRoot, toolchainRoot, productHostSource, repositoryRoot, previewOrigin, distDir, editorPort, previewPort, editorPreview: false, includePreviewPlugin: false, localTransport: options.localTransport === true }
  let previewServer: VitePreviewServer | undefined
  let editorServer: VitePreviewServer | undefined
  try {
    await populateReceiverApp(appRoot, adapterRoot, toolchainRoot, options.apiOrigin, previewOrigin, runtimeBase)
    const originalConfig = await studioConfig(toolchainRoot)
    const receiverBuildConfig = options.studio ? originalConfig : receiverConfig(originalConfig)
    if (!options.studio) {
      if (options.localTransport) await selectLocalRuntimeEntry(appRoot)
      else {
        await writeFile(resolve(appRoot, 'bootstrap.ts'), "import './launch'\nvoid import('./runtime-main.ts')\n")
        const html = await readFile(resolve(appRoot, 'index.html'), 'utf8')
        await writeFile(resolve(appRoot, 'index.html'), html.replace('Vivari Studio · DSH development', 'DSH browser runtime'))
      }
    }
    await vite.build(config({ ...base, studioConfig: receiverBuildConfig }))
    const builtHtml = await readFile(resolve(distDir, 'index.html'), 'utf8')
    const entryMatch = builtHtml.match(/<script\b[^>]*\bsrc="([^"]+\.js)"[^>]*>/)
    if (!entryMatch) throw new Error('The Studio build did not emit an identifiable browser entry script.')
    const editorEntryAsset = new URL(entryMatch[1]!, editorOrigin).pathname
    const serviceWorkerSource = await readFile(resolve(distDir, 'sw.js'), 'utf8')
    const manifestStart = 'const __VV_PRECACHE__ = '
    const manifestAt = serviceWorkerSource.indexOf(manifestStart)
    const manifestEnd = serviceWorkerSource.indexOf(';', manifestAt)
    if (manifestAt < 0 || manifestEnd < 0) throw new Error('The Studio build did not emit its runtime asset manifest.')
    const manifest: unknown = JSON.parse(serviceWorkerSource.slice(manifestAt + manifestStart.length, manifestEnd))
    if (!isRecord(manifest) || !Array.isArray(manifest.assets) || !manifest.assets.every(asset => typeof asset === 'string')) {
      throw new Error('The Studio runtime asset manifest has an unexpected shape.')
    }
    const runtimeAssets = new Set(manifest.assets)
    if (runtimeAssets.has(editorEntryAsset)) throw new Error('The receiver entry script must not be exposed on the preview origin.')
    editorServer = await vite.preview(config({ ...base, editorPreview: true, studioConfig: receiverBuildConfig }))
    previewServer = await vite.preview(config({ ...base, includePreviewPlugin: true, runtimeAssets, studioConfig: receiverBuildConfig }))
    return {
      editorOrigin,
      previewOrigin,
      async close() {
        await Promise.allSettled([editorServer?.close(), previewServer?.close()])
        await cleanup()
      },
    }
  } catch (error) {
    await Promise.allSettled([editorServer?.close(), previewServer?.close()])
    await cleanup()
    throw error
  }
}
