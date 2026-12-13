import assert from 'node:assert/strict'
import test from 'node:test'
import { assertStudioSourceFilesComplete, readStudioSourceDirectory, readStudioSourceTree } from '../src/studio-source.ts'

test('a failed or partial Studio read is not interpreted as deletion', async () => {
  for (const result of [{ ok: false }, { ok: false, files: [] }, { ok: true, files: [], truncated: true },
    { ok: true, files: [{ path: 'bad', bytes: null }] }]) {
    await assert.rejects(readStudioSourceTree({ request: async () => result }, '/project'))
  }
  for (const result of [{ ok: false }, { ok: false, entries: [] }, { ok: true, entries: [null] }]) {
    await assert.rejects(readStudioSourceDirectory({ request: async () => result }, '/project'))
  }
})

test('a successful empty tree remains distinguishable from read failure', async () => {
  assert.deepEqual(await readStudioSourceTree({ request: async () => ({ ok: true, files: [] }) }, '/project'), [])
  assert.deepEqual(await readStudioSourceDirectory({ request: async () => ({ ok: true, entries: [] }) }, '/project'), [])
  const bytes = new TextEncoder().encode('browser source')
  assert.deepEqual(await readStudioSourceTree({ request: async () => ({ ok: true, files: [{ path: 'src/main.ts', bytes }] }) }, '/project'),
    [{ path: 'src/main.ts', bytes }])
})

test('a successful but partial kernel tree cannot silently delete unreadable files', () => {
  const expected = new Set(['src/main.ts', 'src/config.json'])
  assert.throws(() => assertStudioSourceFilesComplete(expected, [{ path: 'src/main.ts' }]))
  assert.throws(() => assertStudioSourceFilesComplete(expected, []))
  assert.throws(() => assertStudioSourceFilesComplete(expected, [{ path: 'src/main.ts' }, { path: 'src/main.ts' }]))
  assertStudioSourceFilesComplete(expected, [{ path: 'src/config.json' }, { path: 'src/main.ts' }])
  assertStudioSourceFilesComplete(new Set(), [])
})
