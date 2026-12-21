import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import test from 'node:test'
import { vivariPreparationPaths } from '../src/prepared.ts'
import { isBlockedEditorPreviewPath } from '../src/server.ts'

const paths = vivariPreparationPaths()

/**
 * Trees of a prepared Vivari runtime whose bytes are packed into the browser
 * receiver artifact: the wasm-bindgen `pkg/` outputs, the built core bundle the
 * receiver imports, and the vendored public payloads copied via the Vite
 * publicDir. Both text and binary files are scanned as raw bytes.
 */
const RECEIVER_INPUT_TREES: string[] = [
  resolve(paths.cache, 'source/packages/core/dist'),
  resolve(paths.cache, 'source/packages/studio/public/vendor'),
]
const receiverInputPackages = resolve(paths.cache, 'source/packages')
if (existsSync(receiverInputPackages)) {
  for (const entry of readdirSync(receiverInputPackages)) {
    const pkgOutput = resolve(receiverInputPackages, entry, 'pkg')
    if (existsSync(pkgOutput)) RECEIVER_INPUT_TREES.push(pkgOutput)
  }
}

const MAX_SCANNED_BYTES = 128 * 1024 * 1024

const HOME_PREFIX = Buffer.from(`${homedir()}/`)

function countByteSequenceOccurrence(bytes: Buffer, needle: Buffer): number {
  let count = 0
  let at = bytes.indexOf(needle)
  while (at >= 0) {
    count += 1
    at = bytes.indexOf(needle, at + needle.length)
  }
  return count
}

test('the prepared Vivari runtime packs no builder home paths into receiver-bound files', {
  skip: existsSync(paths.cache) ? false : 'Vivari runtime is not prepared',
}, () => {
  assert(existsSync(resolve(paths.cache, 'source/packages/core/dist/index.js')),
    'the prepared runtime cache is missing its built core bundle')
  const leaks: string[] = []
  const stack = [...RECEIVER_INPUT_TREES]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      const info = lstatSync(full)
      if (!info.isFile()) continue
      if (info.size > MAX_SCANNED_BYTES) {
        throw new Error(`receiver-bound file exceeds the ${MAX_SCANNED_BYTES}-byte scan cap: ${relative(paths.cache, full)}`)
      }
      const occurrences = countByteSequenceOccurrence(readFileSync(full), HOME_PREFIX)
      if (occurrences > 0) leaks.push(`${relative(paths.cache, full)}: ${occurrences}`)
    }
  }
  assert.equal(leaks.length, 0,
    `builder home path bytes are baked into the prepared runtime receiver inputs:\n${leaks.join('\n')}`)
})

test('isBlockedEditorPreviewPath rejects raw, percent-encoded, and malformed private paths', () => {
  assert.equal(isBlockedEditorPreviewPath('/@fs/etc/passwd'), true)
  assert.equal(isBlockedEditorPreviewPath('/%40fs/etc/passwd'), true)
  assert.equal(isBlockedEditorPreviewPath('/%2eenv'), true)
  assert.equal(isBlockedEditorPreviewPath('/%252eenv'), true)
  assert.equal(isBlockedEditorPreviewPath('/%2egit/config'), true)
  assert.equal(isBlockedEditorPreviewPath('/secret.pem'), true)
  assert.equal(isBlockedEditorPreviewPath('/%ZZ'), true)
  assert.equal(isBlockedEditorPreviewPath('/assets/index.js'), false)
})
