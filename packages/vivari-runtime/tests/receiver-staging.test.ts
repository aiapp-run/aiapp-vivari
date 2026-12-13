import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RECEIVER_APP_ROOT_FILES, RECEIVER_APP_SRC_FILES } from '../src/server.ts'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RELATIVE_SRC_IMPORT = /from ['"]\.\/src\/([^'"]+)['"]/g
const RELATIVE_SIBLING_IMPORT = /from ['"]\.\/([^'"/]+\.ts)['"]/g

test('every src module imported by a staged receiver root file is staged', async () => {
  const staged = new Set(RECEIVER_APP_SRC_FILES)
  for (const file of RECEIVER_APP_ROOT_FILES) {
    const source = await readFile(resolve(packageRoot, file), 'utf8')
    for (const match of source.matchAll(RELATIVE_SRC_IMPORT)) {
      const imported = match[1]
      assert.ok(imported !== undefined, `${file} has a malformed relative src import`)
      assert.ok(staged.has(imported), `${file} imports ./src/${imported} but RECEIVER_APP_SRC_FILES omits it`)
    }
  }
})

test('every sibling module imported by a staged src file is staged too', async () => {
  const staged = new Set(RECEIVER_APP_SRC_FILES)
  for (const file of RECEIVER_APP_SRC_FILES) {
    const source = await readFile(resolve(packageRoot, 'src', file), 'utf8')
    for (const match of source.matchAll(RELATIVE_SIBLING_IMPORT)) {
      const imported = match[1]
      assert.ok(imported !== undefined, `src/${file} has a malformed relative sibling import`)
      assert.ok(staged.has(imported), `src/${file} imports ./src/${imported} but RECEIVER_APP_SRC_FILES omits it`)
    }
  }
})
