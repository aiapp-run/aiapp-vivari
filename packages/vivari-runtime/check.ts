import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { requireVivariPreparation } from './src/prepared.ts'

const prepared = process.env.DSH_VIVARI_STUDIO_TOOLCHAIN && process.env.DSH_VIVARI_SOURCE ? undefined : requireVivariPreparation()
const studio = resolve(process.env.DSH_VIVARI_STUDIO_TOOLCHAIN ?? prepared!.studioToolchain)
const source = resolve(process.env.DSH_VIVARI_SOURCE ?? prepared!.source)
const require = createRequire(resolve(studio, 'package.json'))
const ts = require('typescript') as typeof import('typescript')
const root = process.cwd()
const config = ts.readConfigFile(resolve(studio, 'tsconfig.app.json'), ts.sys.readFile)
if (config.error) throw Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'))
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, studio)
const options: import('typescript').CompilerOptions = {
  ...parsed.options,
  target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.ReactJSX,
  strict: true, noEmit: true, skipLibCheck: true, allowImportingTsExtensions: true,
  allowArbitraryExtensions: true, verbatimModuleSyntax: true, noUnusedLocals: true,
  noUnusedParameters: true, erasableSyntaxOnly: true, noFallthroughCasesInSwitch: true,
  ignoreDeprecations: '6.0', types: ['node', 'react', 'react-dom'],
  typeRoots: [resolve(studio, 'node_modules/@types')], baseUrl: studio,
  paths: { ...parsed.options.paths,
    '@vivari/core': [resolve(source, 'packages/core/dist/index.d.ts')],
    'next-themes': [resolve(studio, 'node_modules/next-themes/dist/index.d.ts')],
    'react': [resolve(studio, 'node_modules/@types/react')],
    'react/jsx-runtime': [resolve(studio, 'node_modules/@types/react/jsx-runtime')],
    'react-dom': [resolve(studio, 'node_modules/@types/react-dom')],
    'react-dom/client': [resolve(studio, 'node_modules/@types/react-dom/client')],
  },
}
const files = ['src/server.ts', 'launch.ts', 'bootstrap.ts', 'runtime-config.ts', 'main.tsx',
  'development-app.tsx', 'src/studio-source.ts', 'tests/studio-source.test.ts', 'fixture.ts',
  'src/prepared.ts', 'tests/prepared.test.ts', 'tests/prepared-runtime-path-hygiene.test.ts', 'src/prepare.ts', 'check.ts', 'runtime-main.ts', 'src/runtime-source.ts', 'tests/runtime-source.test.ts', 'runtime-client.ts',
  'local-runtime-main.ts', 'src/local-channel.ts', 'tests/local-channel.test.ts', 'src/local-network-transform.ts', 'tests/local-network-transform.test.ts',
  'src/connection-handoff.ts', 'tests/connection-handoff.test.ts',
  'src/local-assets.ts', 'tests/local-assets.test.ts', 'src/local-service-worker-scope.ts', 'tests/local-service-worker-scope.test.ts',
  'src/network-boundary.ts', 'tests/receiver-identity.test.ts', 'tests/receiver-build-inputs.test.ts',
  'src/source-contract.ts', 'src/launch-contract.ts', 'src/relay-contract.ts']
  .map(file => resolve(root, 'packages/vivari-runtime', file))
files.push(resolve(source, 'packages/studio/src/vite-env.d.ts'),
  resolve(studio, 'node_modules/unplugin-icons/types/react.d.ts'))
const diagnostics = [...parsed.errors, ...ts.getPreEmitDiagnostics(ts.createProgram(files, options))]
console.log(`Vivari receiver strict: ${diagnostics.length} diagnostics`)
if (diagnostics.length) {
  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCurrentDirectory: () => root, getCanonicalFileName: file => file, getNewLine: () => '\n',
  }))
  process.exitCode = 1
}
