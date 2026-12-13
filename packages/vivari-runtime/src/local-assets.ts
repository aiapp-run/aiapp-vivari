import { lstat, mkdir, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { LOCAL_VIVARI_PREVIEW_ORIGIN_SENTINEL } from './local-preview-origin.ts'

export const LOCAL_VIVARI_RUNTIME_BASE = '/chat/browser-local/vivari/'

export interface ReceiverArtifactIdentity {
  readonly revision: string
  readonly preparationLockDigest: string
  readonly receiverSourceDigest: string
}

export interface LocalVivariRuntimeManifest {
  readonly version: 1
  readonly base: typeof LOCAL_VIVARI_RUNTIME_BASE
  readonly previewOrigin: string
  readonly vivariCommit: string
  readonly preparationLockDigest: string
  readonly receiverSourceDigest: string
}

export function createLocalVivariRuntimeManifest(previewOrigin: string, identity: ReceiverArtifactIdentity): LocalVivariRuntimeManifest {
  if (previewOrigin !== LOCAL_VIVARI_PREVIEW_ORIGIN_SENTINEL) {
    let preview: URL
    try { preview = new URL(previewOrigin) }
    catch { throw new Error('The local Vivari preview must be a loopback HTTP origin.') }
    if (preview.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(preview.hostname)
      || !preview.port || preview.origin !== previewOrigin || preview.pathname !== '/' || preview.search || preview.hash
      || preview.username || preview.password) {
      throw new Error('The local Vivari preview must be a loopback HTTP origin.')
    }
  }
  if (!/^[a-f0-9]{40}$/.test(identity.revision)) throw new Error('The local Vivari artifact requires a prepared 40-character source revision.')
  if (!/^[a-f0-9]{64}$/.test(identity.preparationLockDigest)) throw new Error('The local Vivari artifact requires a 64-character lowercase hex preparation lock digest.')
  if (!/^[a-f0-9]{64}$/.test(identity.receiverSourceDigest)) throw new Error('The local Vivari artifact requires a receiver source digest.')
  return {
    version: 1,
    base: LOCAL_VIVARI_RUNTIME_BASE,
    previewOrigin,
    vivariCommit: identity.revision,
    preparationLockDigest: identity.preparationLockDigest,
    receiverSourceDigest: identity.receiverSourceDigest,
  }
}

/** Make sure Vite can only clear a newly created or explicitly empty output directory. */
export async function requireEmptyLocalVivariOutputDirectory(path: string): Promise<string> {
  const outputDirectory = resolve(path)
  await mkdir(outputDirectory, { recursive: true })
  const info = await lstat(outputDirectory)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('The local Vivari output must be a real directory.')
  if ((await readdir(outputDirectory)).length !== 0) throw new Error('The local Vivari output directory must be empty.')
  return outputDirectory
}
