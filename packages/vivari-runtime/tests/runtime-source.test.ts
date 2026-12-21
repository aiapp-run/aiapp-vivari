import assert from 'node:assert/strict'
import test from 'node:test'
import { readBoundedRelayJson } from '../src/relay-contract.ts'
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

test('readBoundedRelayJson enforces Content-Length, stream cap, UTF-8, and prototype safety', async () => {
  assert.deepEqual(await readBoundedRelayJson(new Response(JSON.stringify({ ok: true }), { status: 200 }), 1024), { ok: true })

  for (const badCl of ['', 'abc', '-1', '9007199254740993', '2048']) {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"ok":true}'))
      },
      cancel() {
        cancelled = true
      },
    })
    await assert.rejects(() => readBoundedRelayJson(new Response(stream, { status: 200, headers: { 'content-length': badCl } }), 1024))
    assert.equal(cancelled, true, `expected body cancel for content-length=${JSON.stringify(badCl)}`)
  }

  let overflowCancelled = false
  const overflowStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(64).fill(0x20))
    },
    cancel() {
      overflowCancelled = true
    },
  })
  await assert.rejects(() => readBoundedRelayJson(new Response(overflowStream, { status: 200 }), 100), /exceeds size limit/)
  assert.equal(overflowCancelled, true)

  await assert.rejects(() => readBoundedRelayJson(new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }), 1024))
  await assert.rejects(() => readBoundedRelayJson(new Response('{"__proto__":{"admin":true}}', { status: 200 }), 1024), /prototype/)
  const deepJson = `${'{"a":'.repeat(70)}1${'}'.repeat(70)}`
  await assert.rejects(() => readBoundedRelayJson(new Response(deepJson, { status: 200 }), 4096), /prototype/)
})
