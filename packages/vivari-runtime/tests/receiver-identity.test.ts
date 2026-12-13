import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import test from 'node:test'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  computeReceiverArtifactIdentity,
  computeReceiverSourceDigest,
  RECEIVER_APP_ROOT_FILES,
  RECEIVER_APP_SRC_FILES,
  RECEIVER_BUILD_INPUT_FILES,
  receiverFingerprintScopes,
} from '../src/server.ts'

const rootContent = (file: string): string => `root ${file}\n${'r'.repeat(64)}\n`
const srcContent = (file: string): string => `src ${file}\n${'s'.repeat(64)}\n`
const buildInputContent = (file: string): string => `build-input ${file}\n${'b'.repeat(64)}\n`

async function stageReceiverSources(): Promise<string> {
  const outer = await mkdtemp(join(tmpdir(), 'vivari-receiver-identity-test-'))
  const root = resolve(outer, 'vivari-runtime')
  await mkdir(resolve(root, 'src'), { recursive: true })
  for (const file of RECEIVER_APP_ROOT_FILES) await writeFile(resolve(root, file), rootContent(file))
  for (const file of RECEIVER_APP_SRC_FILES) await writeFile(resolve(root, 'src', file), srcContent(file))
  for (const file of RECEIVER_BUILD_INPUT_FILES) await writeFile(resolve(root, file), buildInputContent(file))
  return root
}

test('receiver source digest is stable across independent stagings of the same contents', async () => {
  const firstRoot = await stageReceiverSources()
  const secondRoot = await stageReceiverSources()
  try {
    const first = await computeReceiverSourceDigest(firstRoot, resolve(firstRoot, 'src'))
    const second = await computeReceiverSourceDigest(secondRoot, resolve(secondRoot, 'src'))
    assert.equal(first, second)
    assert.match(first, /^[a-f0-9]{64}$/)
  } finally {
    await rm(resolve(firstRoot, '..'), { recursive: true, force: true })
    await rm(resolve(secondRoot, '..'), { recursive: true, force: true })
  }
})

test('a one-byte change to any fingerprinted receiver file changes the digest', async () => {
  const root = await stageReceiverSources()
  try {
    const baseline = await computeReceiverSourceDigest(root, resolve(root, 'src'))
    let checked = 0
    for (const scope of receiverFingerprintScopes(root, resolve(root, 'src'))) {
      for (const file of scope.files) {
        const path = resolve(scope.root, file)
        const original = await readFile(path, 'utf8')
        await writeFile(path, `${original.slice(0, original.length - 2)}X\n`)
        const mutated = await computeReceiverSourceDigest(root, resolve(root, 'src'))
        assert.notEqual(mutated, baseline, `a one-byte change to ${scope.kind} file ${file} must change the receiver source digest`)
        await writeFile(path, original)
        checked += 1
      }
    }
    const expected = RECEIVER_APP_ROOT_FILES.length + RECEIVER_APP_SRC_FILES.length + RECEIVER_BUILD_INPUT_FILES.length
    assert.equal(checked, expected)
  } finally {
    await rm(resolve(root, '..'), { recursive: true, force: true })
  }
})

test('files outside the fingerprint scopes do not affect the digest', async () => {
  const root = await stageReceiverSources()
  try {
    const baseline = await computeReceiverSourceDigest(root, resolve(root, 'src'))
    await writeFile(resolve(root, 'decoy-root-file.ts'), 'decoy\n')
    await writeFile(resolve(root, 'src', 'decoy-src-file.ts'), 'decoy\n')
    await writeFile(resolve(root, '..', 'decoy-sibling-file.ts'), 'decoy\n')
    const withDecoys = await computeReceiverSourceDigest(root, resolve(root, 'src'))
    assert.equal(withDecoys, baseline)
  } finally {
    await rm(resolve(root, '..'), { recursive: true, force: true })
  }
})

test('the receiver artifact identity combines the revision, the prepared lock digest, and the source digest', async () => {
  const root = await stageReceiverSources()
  try {
    const identity = await computeReceiverArtifactIdentity(
      { revision: 'd'.repeat(40), lockDigest: '1'.repeat(64) },
      root,
      resolve(root, 'src'),
    )
    assert.deepEqual(identity, {
      revision: 'd'.repeat(40),
      preparationLockDigest: '1'.repeat(64),
      receiverSourceDigest: await computeReceiverSourceDigest(root, resolve(root, 'src')),
    })
    const otherLock = await computeReceiverArtifactIdentity(
      { revision: 'd'.repeat(40), lockDigest: '2'.repeat(64) },
      root,
      resolve(root, 'src'),
    )
    assert.equal(otherLock.receiverSourceDigest, identity.receiverSourceDigest)
    assert.notEqual(otherLock.preparationLockDigest, identity.preparationLockDigest)
  } finally {
    await rm(resolve(root, '..'), { recursive: true, force: true })
  }
})
