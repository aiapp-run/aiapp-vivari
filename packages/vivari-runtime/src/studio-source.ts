export interface StudioSourceBridge {
  request(type: string, body: Record<string, unknown>): Promise<Record<string, unknown>>
}

export function assertStudioSourceFilesComplete(expected: ReadonlySet<string>, actual: readonly { path: string }[]) {
  const returned = new Set(actual.map(file => file.path))
  if (returned.size !== actual.length || returned.size !== expected.size || [...expected].some(path => !returned.has(path))) {
    throw new Error('The browser source changed or could not be read completely. No Computer files were changed.')
  }
}

export async function readStudioSourceTree(bridge: StudioSourceBridge, root: string) {
  const result = await bridge.request('vv-read-tree', { root })
  if (result.ok !== true || !Array.isArray(result.files) || result.truncated === true) {
    throw new Error('The browser source tree could not be read completely. No Computer files were changed.')
  }
  return result.files.map((file: unknown): { path: string; bytes: Uint8Array } => {
    if (typeof file !== 'object' || file === null || typeof Reflect.get(file, 'path') !== 'string'
      || !(Reflect.get(file, 'bytes') instanceof Uint8Array)) {
      throw new Error('The browser source tree contains an unreadable file. No Computer files were changed.')
    }
    return { path: Reflect.get(file, 'path') as string, bytes: Reflect.get(file, 'bytes') as Uint8Array }
  })
}

export async function readStudioSourceDirectory(bridge: StudioSourceBridge, path: string) {
  const result = await bridge.request('vv-readdir', { path })
  if (result.ok !== true || !Array.isArray(result.entries)) {
    throw new Error('A browser source directory could not be read. No Computer files were changed.')
  }
  return result.entries.map((entry: unknown): { name: string; dir: boolean } => {
    if (typeof entry !== 'object' || entry === null || typeof Reflect.get(entry, 'name') !== 'string'
      || typeof Reflect.get(entry, 'dir') !== 'boolean') {
      throw new Error('A browser source directory contains an unreadable entry. No Computer files were changed.')
    }
    return { name: Reflect.get(entry, 'name') as string, dir: Reflect.get(entry, 'dir') as boolean }
  })
}
