import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeRuntimeSource, snapshotRuntimeSource } from '../src/runtime-source.ts'

test('SDK receiver imports only bounded safe source trees', () => {
  const source = { root: '/local-probe/project', files: { 'src/main.ts': btoa('export {}') }, directories: ['', 'src'] }
  assert.deepEqual(JSON.parse(JSON.stringify(decodeRuntimeSource(source))), source)
  for (const path of ['../escape', '/absolute', '.env', 'node_modules/pkg/index.js'])
    assert.throws(() => decodeRuntimeSource({ ...source, files: { [path]: btoa('bad') } }))
  assert.throws(() => decodeRuntimeSource({ ...source, directories: ['../escape'] }))
})

test('runtime snapshot returns source/empty directories but not dependencies or build outputs', async () => {
  const bytes = new TextEncoder().encode('updated')
  const bridge = { request: async (type: string, body: Record<string, unknown>) => {
    if (type === 'vv-read-tree') return { ok: true, files: [{ path: 'src/main.ts', bytes }, { path: 'dist/bundle.js', bytes }] }
    if (body.path === '/browser/project') return { ok: true, entries: [
      { name: 'src', dir: true }, { name: 'empty', dir: true }, { name: 'node_modules', dir: true }, { name: 'dist', dir: true },
    ] }
    if (body.path === '/browser/project/src') return { ok: true, entries: [{ name: 'main.ts', dir: false }] }
    return { ok: true, entries: [] }
  } }
  assert.deepEqual(JSON.parse(JSON.stringify(await snapshotRuntimeSource(bridge, '/browser/project', '/local-probe/project'))), {
    root: '/local-probe/project', files: { 'src/main.ts': btoa('updated') }, directories: ['', 'empty', 'src'],
  })
  await assert.rejects(snapshotRuntimeSource({ request: async (type, body) => type === 'vv-read-tree'
    ? { ok: true, files: [] } : bridge.request(type, body) }, '/browser/project', '/local-probe/project'), /completely/)
})
