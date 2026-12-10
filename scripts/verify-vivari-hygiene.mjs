import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const SCAN_EXTENSIONS_RE = /\.(ts|mjs|json|html)$/
const FORBIDDEN_HOST_PATH = `/${'home'}/`
const FORBIDDEN_UPSTREAM_REFS = [
  ['laimon', 'comfy'].join('-'),
  ['cf', 'gitea'].join('-'),
  ['ComfyUI', 'frontend'].join('_'),
]
const TYPE_ESCAPE_CHECKS = [
  { label: 'as-any', re: new RegExp('\\bas\\s+' + 'any\\b') },
  { label: 'as-unknown-as', re: new RegExp('\\bas\\s+' + 'unknown\\s+as\\b') },
  { label: 'ts-ignore', re: new RegExp('@ts-' + 'ignore\\b') },
  { label: 'ts-expect-error', re: new RegExp('@ts-' + 'expect-error\\b') },
]
const NODE_RUNTIME_IMPORT_RE =
  /\b(?:from\s+['"]node:|import\s*\(\s*['"]node:|require\s*\(\s*['"]node:)|['"]node:[a-z0-9_-]+['"]/i
const WILDCARD_ROUTE_RE = new RegExp('[a-z0-9_-]*\\*[a-z0-9_.-]*\\.' + ['aiapp', 'run'].join('\\.'), 'i')
const SCRIPT_TAG_RE = /<\s*script\b/i
const INLINE_HANDLER_RE = /\son[a-z]+\s*=/i
const JAVASCRIPT_URL_RE = /\bjavascript\s*:/i
const FORBIDDEN_SHELL_MARKERS = [
  'x-aiapp-session',
  ['aiapp', 'session'].join('_'),
  ['STORE', 'PUBLISH', 'TOKEN'].join('_'),
  ['Authorization', 'Bearer'].join(': '),
  ['private', 'Workspace'].join(''),
  ['session', 'Token'].join(''),
  ['BY', 'OK'].join(''),
]
const DSH_MANIFEST_VERSION = 1
const MAX_ICON_SVG_BYTES = 256 * 1024
const NODE_FREE_SITE_FILES = new Set(['worker.ts', 'headers.ts', 'preview-sw-router.ts'])
const NODE_FREE_PACKAGE_SRC = 'packages/vivari-dsh-bundle/src'

function isTestSourcePath(relPath) {
  return (
    relPath.endsWith('.test.ts') ||
    relPath.endsWith('.test.mjs') ||
    relPath.endsWith('.test.js') ||
    relPath.includes('/test/') ||
    relPath.startsWith('test/')
  )
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function listScanFiles(absRoot) {
  if (!existsSync(absRoot)) return []
  return readdirSync(absRoot, { recursive: true })
    .map((entry) => String(entry))
    .filter((rel) => SCAN_EXTENSIONS_RE.test(rel) && !rel.includes('node_modules') && !isTestSourcePath(rel))
    .sort()
}

export function scanSourceInvariants(repoRoot, scanRoots) {
  const errors = []
  const scanned = []
  for (const root of scanRoots) {
    const absRoot = join(repoRoot, root)
    for (const rel of listScanFiles(absRoot)) {
      const absPath = join(absRoot, rel)
      const repoRel = `${root}/${rel.split('\\').join('/')}`
      const content = readFileSync(absPath, 'utf8')
      scanned.push({ root, rel: rel.split('\\').join('/'), repoRel, absPath, content })
      if (content.includes(FORBIDDEN_HOST_PATH)) {
        errors.push(`forbidden host path leak in ${repoRel}`)
      }
      for (const ref of FORBIDDEN_UPSTREAM_REFS) {
        if (content.includes(ref)) {
          errors.push(`forbidden upstream reference (${ref}) in ${repoRel}`)
        }
      }
      for (const escapeCheck of TYPE_ESCAPE_CHECKS) {
        if (escapeCheck.re.test(content)) {
          errors.push(`forbidden type escape (${escapeCheck.label}) in ${repoRel}`)
        }
      }
    }
  }
  return { scanned, errors }
}

export function findWildcardRouteViolations(scanned, wranglerConfigPath) {
  const errors = []
  const candidates = scanned.filter((file) => file.root === 'app' || file.root === 'packages')
  if (typeof wranglerConfigPath === 'string') {
    if (existsSync(wranglerConfigPath)) {
      const content = readFileSync(wranglerConfigPath, 'utf8')
      if (WILDCARD_ROUTE_RE.test(content)) {
        errors.push('forbidden wildcard aiapp.run preview route in wrangler.jsonc')
      }
    }
  }
  for (const file of candidates) {
    if (WILDCARD_ROUTE_RE.test(file.content)) {
      errors.push(`forbidden wildcard aiapp.run preview route in ${file.repoRel}`)
    }
  }
  return errors
}

export function checkNodeRuntimeImports(scanned) {
  const errors = []
  for (const file of scanned) {
    const rel = file.repoRel
    const isBundleSrc = rel.startsWith(`${NODE_FREE_PACKAGE_SRC}/`) && !rel.endsWith('.d.ts')
    const isSiteNodeFreeFile =
      rel.startsWith('packages/vivari-site/src/') && NODE_FREE_SITE_FILES.has(rel.slice('packages/vivari-site/src/'.length))
    if (!isBundleSrc && !isSiteNodeFreeFile) continue
    if (NODE_RUNTIME_IMPORT_RE.test(file.content)) {
      errors.push(`forbidden node:* runtime import in ${rel}`)
    }
  }
  return errors
}

function flattenLocaleKeys(value, prefix, into) {
  if (isPlainObject(value)) {
    for (const key of Object.getOwnPropertyNames(value)) {
      flattenLocaleKeys(value[key], `${prefix}${key}.`, into)
    }
    return
  }
  const leafPath = `${prefix.slice(0, -1)}`
  if (typeof value !== 'string' || value.length === 0) {
    into.set(leafPath, null)
    return
  }
  into.set(leafPath, value)
}

export function verifyDshBundleManifest(bundleDir) {
  const errors = []
  if (!existsSync(bundleDir)) {
    errors.push(`dsh bundle package not found at ${bundleDir}`)
    return errors
  }
  const manifestPath = join(bundleDir, 'package.json')
  if (!existsSync(manifestPath)) {
    errors.push(`dsh bundle package.json missing at ${manifestPath}`)
    return errors
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    errors.push(`dsh bundle package.json is not valid JSON at ${manifestPath}: ${String(error)}`)
    return errors
  }
  if (!isPlainObject(manifest) || !isPlainObject(manifest.dsh)) {
    errors.push(`dsh bundle package.json must declare a standard "dsh" object at ${manifestPath}`)
    return errors
  }
  if (manifest.dsh.manifestVersion !== DSH_MANIFEST_VERSION) {
    errors.push(
      `dsh manifest manifestVersion must be ${String(DSH_MANIFEST_VERSION)}, got ${JSON.stringify(manifest.dsh.manifestVersion)}`,
    )
  }
  const patchRel = isPlainObject(manifest.dsh.bundle) ? manifest.dsh.bundle.patch : undefined
  if (typeof patchRel !== 'string' || patchRel.length === 0) {
    errors.push(`dsh manifest bundle.patch must point at cordis.patch.yml at ${manifestPath}`)
    return errors
  }
  const patchPath = join(bundleDir, patchRel)
  if (!existsSync(patchPath)) {
    errors.push(`dsh bundle cordis patch missing at ${patchPath}`)
  } else {
    const patchText = readFileSync(patchPath, 'utf8')
    const operations = [...patchText.matchAll(/^-\s+([A-Za-z][A-Za-z0-9_-]*)\s*:/gm)].map((match) => match[1])
    if (operations.length === 0) {
      errors.push(`cordis patch declares no top-level - insert: operations at ${patchPath}`)
    }
    for (const op of operations) {
      if (op !== 'insert') {
        errors.push(`cordis patch must be - insert:-only, found top-level - ${op}: at ${patchPath}`)
      }
    }
  }
  const iconPath = join(bundleDir, 'icon.svg')
  if (!existsSync(iconPath)) {
    errors.push(`dsh bundle icon.svg missing at ${iconPath}`)
  } else if (statSync(iconPath).size > MAX_ICON_SVG_BYTES) {
    errors.push(
      `dsh bundle icon.svg exceeds ${String(MAX_ICON_SVG_BYTES)} bytes at ${iconPath}: ${String(statSync(iconPath).size)}`,
    )
  }
  const localeKeys = new Map()
  for (const lang of ['en', 'zh']) {
    const localePath = join(bundleDir, 'locale', `${lang}.json`)
    if (!existsSync(localePath)) {
      errors.push(`dsh bundle locale/${lang}.json missing at ${localePath}`)
      continue
    }
    let parsed
    try {
      parsed = JSON.parse(readFileSync(localePath, 'utf8'))
    } catch (error) {
      errors.push(`dsh bundle locale/${lang}.json is not valid JSON at ${localePath}: ${String(error)}`)
      continue
    }
    if (!isPlainObject(parsed)) {
      errors.push(`dsh bundle locale/${lang}.json must hold a JSON object at ${localePath}`)
      continue
    }
    const keys = new Map()
    flattenLocaleKeys(parsed, '', keys)
    for (const [key, value] of keys) {
      if (value === null) {
        errors.push(`dsh bundle locale/${lang}.json key ${key} must map to a non-empty string at ${localePath}`)
      }
    }
    localeKeys.set(lang, keys)
  }
  const en = localeKeys.get('en')
  const zh = localeKeys.get('zh')
  if (en !== undefined && zh !== undefined) {
    for (const key of en.keys()) {
      if (!zh.has(key)) {
        errors.push(`locale key parity violation: en has ${key} but zh does not`)
      }
    }
    for (const key of zh.keys()) {
      if (!en.has(key)) {
        errors.push(`locale key parity violation: zh has ${key} but en does not`)
      }
    }
  }
  return errors
}

export function auditStaticShellHtml(html) {
  const violations = []
  if (SCRIPT_TAG_RE.test(html)) {
    violations.push('layer-1 shell html must not embed script tags')
  }
  if (INLINE_HANDLER_RE.test(html)) {
    violations.push('layer-1 shell html must not contain inline event handlers')
  }
  if (JAVASCRIPT_URL_RE.test(html)) {
    violations.push('layer-1 shell html must not contain script-scheme URLs')
  }
  for (const marker of FORBIDDEN_SHELL_MARKERS) {
    if (html.includes(marker)) {
      violations.push(`layer-1 shell html must not carry private markers: ${JSON.stringify(marker)}`)
    }
  }
  return violations
}

export function verifyVivariHygiene(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT)
  const scanRoots = options.scanRoots ?? ['app', 'packages', 'scripts']
  const errors = []

  const { scanned, errors: sourceErrors } = scanSourceInvariants(repoRoot, scanRoots)
  errors.push(...sourceErrors)
  errors.push(...findWildcardRouteViolations(scanned, join(repoRoot, 'wrangler.jsonc')))
  errors.push(...checkNodeRuntimeImports(scanned))
  errors.push(...verifyDshBundleManifest(join(repoRoot, 'packages/vivari-dsh-bundle')))

  const shellHtmlPath = typeof options.shellHtmlPath === 'string'
    ? resolve(options.shellHtmlPath)
    : join(repoRoot, 'app/shell.html')
  if (!existsSync(shellHtmlPath)) {
    errors.push(`layer-1 shell html missing at ${shellHtmlPath}`)
  } else {
    for (const violation of auditStaticShellHtml(readFileSync(shellHtmlPath, 'utf8'))) {
      errors.push(`${violation} (${shellHtmlPath})`)
    }
  }

  return { ok: errors.length === 0, scannedFiles: scanned.length, scanned, errors }
}
