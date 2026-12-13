import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import {
  createLocalVivariRuntimeManifest,
  LOCAL_VIVARI_RUNTIME_BASE,
  requireEmptyLocalVivariOutputDirectory,
} from '../src/local-assets.ts'
import {
  LOCAL_VIVARI_PREVIEW_ORIGIN_SENTINEL,
  resolveLocalVivariPreviewOrigin,
} from '../src/local-preview-origin.ts'

const previewOrigin = 'http://127.0.0.1:19966'
const revision = 'd2719f9fdd9a0f4feafde7e2e5a9efd46d8c06ff'
const preparationLockDigest = 'e'.repeat(64)
const receiverSourceDigest = 'f'.repeat(64)
const identity = {
  revision,
  preparationLockDigest,
  receiverSourceDigest,
}

test('local runtime manifest pins the namespaced base, loopback preview origin, and both identity digests', () => {
  assert.deepEqual(createLocalVivariRuntimeManifest(previewOrigin, identity), {
    version: 1,
    base: LOCAL_VIVARI_RUNTIME_BASE,
    previewOrigin,
    vivariCommit: revision,
    preparationLockDigest,
    receiverSourceDigest,
  })
  assert.throws(() => createLocalVivariRuntimeManifest('https://preview.example.test', identity), /loopback HTTP origin/)
  assert.throws(() => createLocalVivariRuntimeManifest('http://user:pass@127.0.0.1:19966', identity), /loopback HTTP origin/)
  assert.throws(() => createLocalVivariRuntimeManifest(previewOrigin, { ...identity, revision: 'main' }), /40-character source revision/)
  assert.throws(() => createLocalVivariRuntimeManifest(previewOrigin, { ...identity, receiverSourceDigest: 'stale-digest' }), /receiver source digest/)
  assert.throws(() => createLocalVivariRuntimeManifest(previewOrigin, { ...identity, preparationLockDigest: 'short' }), /preparation lock digest/)
  assert.throws(() => createLocalVivariRuntimeManifest(previewOrigin, { ...identity, preparationLockDigest: 'E'.repeat(64) }), /preparation lock digest/)
})

test('local runtime manifest accepts only the exact same-origin sentinel or a loopback preview origin', () => {
  assert.deepEqual(createLocalVivariRuntimeManifest(LOCAL_VIVARI_PREVIEW_ORIGIN_SENTINEL, identity), {
    version: 1,
    base: LOCAL_VIVARI_RUNTIME_BASE,
    previewOrigin: LOCAL_VIVARI_PREVIEW_ORIGIN_SENTINEL,
    vivariCommit: revision,
    preparationLockDigest,
    receiverSourceDigest,
  })
  assert.equal(resolveLocalVivariPreviewOrigin(LOCAL_VIVARI_PREVIEW_ORIGIN_SENTINEL, 'https://deploy.example.test'), 'https://deploy.example.test')
  assert.equal(resolveLocalVivariPreviewOrigin(previewOrigin, 'https://deploy.example.test'), previewOrigin)
  assert.throws(() => createLocalVivariRuntimeManifest('https://preview.example.test', identity), /loopback HTTP origin/)
  assert.throws(() => createLocalVivariRuntimeManifest('http://10.0.0.8:19966', identity), /loopback HTTP origin/)
  assert.throws(() => createLocalVivariRuntimeManifest('Same-Origin', identity), /loopback HTTP origin/)
  assert.throws(() => createLocalVivariRuntimeManifest('same-origin ', identity), /loopback HTTP origin/)
})

test('output validation creates only an empty Vite target and refuses existing content', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'dsh-vivari-assets-test-'))
  try {
    const output = resolve(root, 'new', 'vivari')
    assert.equal(await requireEmptyLocalVivariOutputDirectory(output), output)
    await writeFile(resolve(output, 'keep.txt'), 'preserve')
    await assert.rejects(requireEmptyLocalVivariOutputDirectory(output), /must be empty/)

    const symlinkPath = resolve(root, 'linked')
    await mkdir(resolve(root, 'real'))
    const { symlink } = await import('node:fs/promises')
    await symlink(resolve(root, 'real'), symlinkPath, 'dir')
    await assert.rejects(requireEmptyLocalVivariOutputDirectory(symlinkPath), /real directory/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
