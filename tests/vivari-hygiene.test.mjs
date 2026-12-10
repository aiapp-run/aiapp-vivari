import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import {
  auditStaticShellHtml,
  verifyVivariHygiene,
  verifyDshBundleManifest,
} from '../scripts/verify-vivari-hygiene.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REAL_SHELL_HTML = readFileSync(join(REPO_ROOT, 'app/shell.html'), 'utf8')

const FORBIDDEN_HOST_PATH = `/${'home'}/`
const FORBIDDEN_UPSTREAM_REFS = [
  ['laimon', 'comfy'].join('-'),
  ['cf', 'gitea'].join('-'),
  ['ComfyUI', 'frontend'].join('_'),
]
const SHELL_PRIVATE_MARKERS = [
  'x-aiapp-session',
  ['aiapp', 'session'].join('_'),
  ['STORE', 'PUBLISH', 'TOKEN'].join('_'),
  ['Authorization', 'Bearer'].join(': '),
  ['private', 'Workspace'].join(''),
  ['session', 'Token'].join(''),
  ['BY', 'OK'].join(''),
]

const TYPE_ESCAPE_SAMPLES = [
  { label: 'as-any', text: `export const a = (x: unknown) => x as ${'any'};\n` },
  { label: 'as-unknown-as', text: `export const b = (x: unknown) => x as ${'unknown'} as string;\n` },
  { label: 'ts-ignore', text: `// @${'ts-'}ignore\nexport const c = 1;\n` },
  { label: 'ts-expect-error', text: `// @${'ts-'}expect-error\nexport const d = 1;\n` },
]

function makeTempRepo(label) {
  const root = mkdtempSync(join(tmpdir(), `vivari-hygiene-${label}-`))
  return {
    root,
    write(relPath, contents) {
      const abs = join(root, relPath)
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, contents, 'utf8')
      return abs
    },
  }
}

const CLEAN_BUNDLE_MANIFEST = {
  name: '@aiapp-vivari/dsh-bundle',
  version: '0.1.0',
  private: true,
  type: 'module',
  icon: './icon.svg',
  dsh: {
    manifestVersion: 1,
    bundle: { patch: './cordis.patch.yml' },
    client: { platform: 'web' },
  },
}

const CLEAN_CORDIS_PATCH = [
  '- insert:',
  '    - id: vivari-runtime-bundle',
  "      name: '@aiapp-vivari/dsh-bundle'",
  '',
].join('\n')

const CLEAN_ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32"><rect width="32" height="32" rx="6"/></svg>\n'

const CLEAN_LOCALE_EN = JSON.stringify({
  'vivari.panel.title': 'Vivari Preview',
  'vivari.panel.ready': 'Vivari runtime ready',
})
const CLEAN_LOCALE_ZH = JSON.stringify({
  'vivari.panel.title': 'Vivari 预览',
  'vivari.panel.ready': 'Vivari 运行时就绪',
})

function makeSyntheticBundle(repo) {
  const bundleDir = 'packages/vivari-dsh-bundle'
  repo.write(`${bundleDir}/package.json`, JSON.stringify(CLEAN_BUNDLE_MANIFEST, null, 2))
  repo.write(`${bundleDir}/cordis.patch.yml`, CLEAN_CORDIS_PATCH)
  repo.write(`${bundleDir}/icon.svg`, CLEAN_ICON_SVG)
  repo.write(`${bundleDir}/locale/en.json`, CLEAN_LOCALE_EN)
  repo.write(`${bundleDir}/locale/zh.json`, CLEAN_LOCALE_ZH)
}

function manifestRelatedErrors(errors) {
  return errors.filter((entry) => /dsh bundle|cordis patch|locale key|manifestVersion/.test(entry))
}

test('vivari hygiene: the real repository passes every structural invariant', () => {
  const result = verifyVivariHygiene()
  assert.equal(result.ok, true, result.errors.join('\n'))
  assert.deepEqual(result.errors, [])
  assert.ok(
    result.scannedFiles >= 6,
    `expected at least 6 scanned non-test files (shell html, app json, plugin json, bundle manifest, locales), got ${String(result.scannedFiles)}`,
  )
})

test('vivari hygiene: fails closed on every unsafe-cast class with a named label', () => {
  for (const escape of TYPE_ESCAPE_SAMPLES) {
    const repo = makeTempRepo(escape.label)
    try {
      repo.write('scripts/clean.mjs', 'export const ok = 1\n')
      repo.write('scripts/bad.ts', escape.text)
      const result = verifyVivariHygiene({ repoRoot: repo.root, scanRoots: ['scripts'] })
      assert.equal(result.ok, false)
      assert.ok(
        result.errors.some((entry) => entry.includes(`forbidden type escape (${escape.label})`) && entry.endsWith('scripts/bad.ts')),
        `missing ${escape.label} violation in ${JSON.stringify(result.errors)}`,
      )
      assert.ok(!result.errors.some((entry) => entry.endsWith('scripts/clean.mjs')))
    } finally {
      rmSync(repo.root, { recursive: true, force: true })
    }
  }
})

test('vivari hygiene: fails closed on forbidden upstream references and host path leaks', () => {
  const repo = makeTempRepo('forbidden-refs')
  try {
    const leakyLines = [
      `export const hostPath = ${JSON.stringify(FORBIDDEN_HOST_PATH + 'dev')};`,
      ...FORBIDDEN_UPSTREAM_REFS.map((ref, index) => `export const ref${String(index)} = ${JSON.stringify(ref)};`),
    ]
    repo.write('packages/vivari-site/src/leaky.ts', `${leakyLines.join('\n')}\n`)
    const result = verifyVivariHygiene({ repoRoot: repo.root, scanRoots: ['packages'] })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((entry) => entry.includes('forbidden host path leak') && entry.endsWith('packages/vivari-site/src/leaky.ts')))
    for (const ref of FORBIDDEN_UPSTREAM_REFS) {
      assert.ok(
        result.errors.some((entry) => entry.includes(`forbidden upstream reference (${ref})`)),
        `missing forbidden upstream reference (${ref})`,
      )
    }
  } finally {
    rmSync(repo.root, { recursive: true, force: true })
  }
})

test('vivari hygiene: fails closed on wildcard aiapp.run preview routes in wrangler.jsonc, app/, and packages/', () => {
  const repo = makeTempRepo('wildcard')
  try {
    repo.write('wrangler.jsonc', JSON.stringify({ routes: [{ pattern: `https://*${'-vv'}.aiapp.run`, custom_domain: true }] }))
    repo.write('app/leak.html', '<p>preview host: ' + `*.vivari.${'aiapp'}.run` + '</p>\n')
    repo.write('packages/vivari-site/src/note.ts', `export const host = 'https://${'*'}.vivari.${'aiapp'}.run';\n`)
    const result = verifyVivariHygiene({ repoRoot: repo.root, scanRoots: ['app', 'packages'] })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((entry) => entry.includes('forbidden wildcard aiapp.run preview route in wrangler.jsonc')))
    assert.ok(result.errors.some((entry) => entry.includes('forbidden wildcard aiapp.run preview route in app/leak.html')))
    assert.ok(result.errors.some((entry) => entry.includes('forbidden wildcard aiapp.run preview route in packages/vivari-site/src/note.ts')))
  } finally {
    rmSync(repo.root, { recursive: true, force: true })
  }
})

test('vivari hygiene: the exact single-origin route stays accepted with zero wildcard violations', () => {
  const repo = makeTempRepo('exact-origin')
  try {
    repo.write(
      'wrangler.jsonc',
      JSON.stringify({
        routes: [{ pattern: 'vivari.aiapp.run', custom_domain: true }],
      }),
    )
    repo.write('app/shell.html', REAL_SHELL_HTML)
    const result = verifyVivariHygiene({ repoRoot: repo.root, scanRoots: ['app'] })
    assert.ok(
      !result.errors.some((entry) => entry.includes('forbidden wildcard aiapp.run preview route')),
      `exact origin must never trip the wildcard guard: ${JSON.stringify(result.errors)}`,
    )
  } finally {
    rmSync(repo.root, { recursive: true, force: true })
  }
})

test('vivari hygiene: fails closed on node:* imports inside the dsh bundle src and the three node-free site faces', () => {
  const repo = makeTempRepo('node-imports')
  try {
    repo.write('packages/vivari-dsh-bundle/src/leaky.ts', "import { createHash } from 'node:crypto';\nexport const h = createHash;\n")
    repo.write('packages/vivari-site/src/worker.ts', "import { readFileSync } from 'node:fs';\nexport const r = readFileSync;\n")
    repo.write('packages/vivari-site/src/headers.ts', "import { join } from 'node:path';\nexport const j = join;\n")
    repo.write('packages/vivari-site/src/preview-sw-router.ts', "import { tmpdir } from 'node:os';\nexport const t = tmpdir;\n")
    repo.write('packages/vivari-site/src/build-script.ts', "import { writeFileSync } from 'node:fs';\nexport const w = writeFileSync;\n")
    repo.write('packages/vivari-dsh-bundle/src/kinds.d.ts', "import type { Buffer } from 'node:buffer';\nexport type B = Buffer;\n")
    const result = verifyVivariHygiene({ repoRoot: repo.root, scanRoots: ['packages'] })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((entry) => entry.includes('forbidden node:* runtime import') && entry.endsWith('packages/vivari-dsh-bundle/src/leaky.ts')))
    assert.ok(result.errors.some((entry) => entry.includes('forbidden node:* runtime import') && entry.endsWith('packages/vivari-site/src/worker.ts')))
    assert.ok(result.errors.some((entry) => entry.includes('forbidden node:* runtime import') && entry.endsWith('packages/vivari-site/src/headers.ts')))
    assert.ok(result.errors.some((entry) => entry.includes('forbidden node:* runtime import') && entry.endsWith('packages/vivari-site/src/preview-sw-router.ts')))
    assert.ok(!result.errors.some((entry) => entry.endsWith('packages/vivari-site/src/build-script.ts')), 'build-script.ts is outside the node-free scope')
    assert.ok(!result.errors.some((entry) => entry.endsWith('packages/vivari-dsh-bundle/src/kinds.d.ts')), 'declaration files are outside the node-free scope')
  } finally {
    rmSync(repo.root, { recursive: true, force: true })
  }
})

test('vivari hygiene: a fully standard dsh bundle manifest produces zero manifest errors', () => {
  const repo = makeTempRepo('bundle-clean')
  try {
    makeSyntheticBundle(repo)
    repo.write('app/shell.html', REAL_SHELL_HTML)
    const result = verifyVivariHygiene({ repoRoot: repo.root, scanRoots: ['app', 'packages'] })
    assert.deepEqual(manifestRelatedErrors(result.errors), [])
  } finally {
    rmSync(repo.root, { recursive: true, force: true })
  }
})

test('vivari hygiene: fails closed on dsh manifestVersion drift, missing/forbidden cordis operations, oversized icons, and locale parity breaks', () => {
  const mutations = [
    {
      label: 'manifest-version-drift',
      mutate(repo) {
        repo.write(
          'packages/vivari-dsh-bundle/package.json',
          JSON.stringify({ ...CLEAN_BUNDLE_MANIFEST, dsh: { ...CLEAN_BUNDLE_MANIFEST.dsh, manifestVersion: 2 } }, null, 2),
        )
      },
      expect: /manifestVersion must be 1/,
    },
    {
      label: 'missing-cordis-patch',
      mutate(repo) {
        makeSyntheticBundle(repo)
        rmSync(join(repo.root, 'packages/vivari-dsh-bundle/cordis.patch.yml'), { force: true })
      },
      expect: /cordis patch missing/,
    },
    {
      label: 'non-insert-operation',
      mutate(repo) {
        repo.write(
          'packages/vivari-dsh-bundle/cordis.patch.yml',
          '- insert:\n    - id: keep\n- update:\n    - id: drift\n',
        )
      },
      expect: /cordis patch must be - insert:-only, found top-level - update:/,
    },
    {
      label: 'no-top-level-operation',
      mutate(repo) {
        repo.write(
          'packages/vivari-dsh-bundle/cordis.patch.yml',
          '    - id: only-nested-config\n      name: not-an-operation\n',
        )
      },
      expect: /cordis patch declares no top-level - insert: operations/,
    },
    {
      label: 'oversized-icon',
      mutate(repo) {
        const padded = `<svg>${'x'.repeat(256 * 1024 + 1)}</svg>\n`
        repo.write('packages/vivari-dsh-bundle/icon.svg', padded)
      },
      expect: /icon\.svg exceeds/,
    },
    {
      label: 'locale-key-parity',
      mutate(repo) {
        repo.write(
          'packages/vivari-dsh-bundle/locale/zh.json',
          JSON.stringify({ 'vivari.panel.title': 'Vivari 预览', 'vivari.panel.extra': '多出来的键' }),
        )
      },
      expect: /locale key parity violation/,
    },
    {
      label: 'locale-empty-string',
      mutate(repo) {
        repo.write('packages/vivari-dsh-bundle/locale/en.json', JSON.stringify({ 'vivari.panel.title': '' }))
      },
      expect: /must map to a non-empty string/,
    },
    {
      label: 'missing-bundle',
      mutate(repo) {
        rmSync(join(repo.root, 'packages/vivari-dsh-bundle'), { recursive: true, force: true })
      },
      expect: /dsh bundle package not found/,
    },
  ]
  for (const mutation of mutations) {
    const repo = makeTempRepo(mutation.label)
    try {
      makeSyntheticBundle(repo)
      mutation.mutate(repo)
      const errors = verifyDshBundleManifest(join(repo.root, 'packages/vivari-dsh-bundle'))
      assert.equal(errors.length >= 1, true, `expected a violation for ${mutation.label}`)
      assert.ok(
        errors.some((entry) => mutation.expect.test(entry)),
        `missing ${mutation.label} violation in ${JSON.stringify(errors)}`,
      )
    } finally {
      rmSync(repo.root, { recursive: true, force: true })
    }
  }
})

test('vivari hygiene: fails closed on script tags, inline handlers, script-scheme URLs, and private markers in the shell html', () => {
  const mutations = [
    { label: 'script-tag', html: REAL_SHELL_HTML.replace('</body>', '<' + 'script>void 0</' + 'script></body>'), expect: /must not embed script tags/ },
    { label: 'inline-handler', html: REAL_SHELL_HTML.replace('<body>', '<body onload' + '=alert(1)>'), expect: /must not contain inline event handlers/ },
    { label: 'script-scheme-url', html: `${REAL_SHELL_HTML}\n<a href="j${'avascript'}:void(0)">dead link</a>\n`, expect: /must not contain script-scheme URLs/ },
    ...SHELL_PRIVATE_MARKERS.map((marker) => ({
      label: `private-marker-${marker}`,
      html: `${REAL_SHELL_HTML}<!-- ${marker} -->`,
      expect: new RegExp(`must not carry private markers: .*${JSON.stringify(marker).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
    })),
  ]
  for (const mutation of mutations) {
    const violations = auditStaticShellHtml(mutation.html)
    assert.equal(violations.length >= 1, true, `expected a violation for ${mutation.label}`)
    assert.ok(
      violations.some((violation) => mutation.expect.test(violation)),
      `missing ${mutation.label} violation in ${JSON.stringify(violations)}`,
    )
  }
  assert.deepEqual(auditStaticShellHtml(REAL_SHELL_HTML), [], 'the real shell html must audit clean')
})

test('vivari hygiene: fails closed when the layer-1 shell html is missing', () => {
  const repo = makeTempRepo('shell-missing')
  try {
    const result = verifyVivariHygiene({ repoRoot: repo.root, scanRoots: ['app'], shellHtmlPath: join(repo.root, 'app/absent.html') })
    assert.equal(result.ok, false)
    assert.ok(result.errors.some((entry) => entry.includes('layer-1 shell html missing')))
  } finally {
    rmSync(repo.root, { recursive: true, force: true })
  }
})
