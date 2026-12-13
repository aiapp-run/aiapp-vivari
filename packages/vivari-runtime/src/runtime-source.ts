import type { ComputerProjectSnapshot } from './source-contract.ts'
import { isComputerSourceIgnoredPath } from './source-contract.ts'
import { assertStudioSourceFilesComplete, readStudioSourceDirectory, readStudioSourceTree, type StudioSourceBridge } from './studio-source.ts'

const safe = (path: string) => path.length > 0 && !path.startsWith('/') && !path.includes('\\') && !path.includes('\0')
  && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')

function isComputerSnapshotShape(value: unknown): value is { root: string; files: Record<string, unknown>; directories: unknown[] } {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.root === 'string'
    && typeof record.files === 'object' && record.files !== null && !Array.isArray(record.files)
    && Array.isArray(record.directories)
}

export function decodeRuntimeSource(value: unknown): ComputerProjectSnapshot {
  if (!isComputerSnapshotShape(value)) throw Error('Invalid Computer source snapshot')
  const files: Record<string, string> = Object.create(null) as Record<string, string>
  let bytes = 0
  for (const [path, content] of Object.entries(value.files)) {
    if (!safe(path) || isComputerSourceIgnoredPath(path) || typeof content !== 'string') throw Error('Invalid source file')
    bytes += atob(content).length
    files[path] = content
  }
  if (!value.directories.every((path): path is string => typeof path === 'string'
    && (path === '' || safe(path) && !isComputerSourceIgnoredPath(path)))) throw Error('Invalid source directories')
  if (!value.directories.includes('') || value.directories.length + Object.keys(files).length > 512 || bytes > 8 * 1024 * 1024)
    throw Error('Computer source exceeds browser handoff limits')
  return { root: value.root, files, directories: value.directories as string[] }
}

export async function snapshotRuntimeSource(bridge: StudioSourceBridge, root: string, computerRoot: string): Promise<ComputerProjectSnapshot> {
  const directories = ['']
  const expected = new Set<string>()
  const visit = async (relative: string): Promise<void> => {
    for (const entry of await readStudioSourceDirectory(bridge, relative ? `${root}/${relative}` : root)) {
      const path = relative ? `${relative}/${entry.name}` : entry.name
      if (isComputerSourceIgnoredPath(path)) continue
      if (!safe(path)) throw Error('Invalid browser source path')
      if (entry.dir) directories.push(path)
      else expected.add(path)
      if (directories.length + expected.size > 512) throw Error('Browser source exceeds entry limit')
      if (entry.dir) await visit(path)
    }
  }
  await visit('')
  const tree = (await readStudioSourceTree(bridge, root)).filter(file => !isComputerSourceIgnoredPath(file.path))
  assertStudioSourceFilesComplete(expected, tree)
  const files: Record<string, string> = Object.create(null) as Record<string, string>
  let bytes = 0
  for (const file of tree) {
    bytes += file.bytes.byteLength
    if (bytes > 8 * 1024 * 1024) throw Error('Browser source exceeds byte limit')
    let binary = ''
    for (let offset = 0; offset < file.bytes.length; offset += 0x4000)
      binary += String.fromCharCode(...file.bytes.subarray(offset, offset + 0x4000))
    files[file.path] = btoa(binary)
  }
  return { root: computerRoot, files, directories: directories.sort() }
}
