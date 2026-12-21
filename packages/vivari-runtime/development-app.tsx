import { useEffect, useRef, useState } from 'react'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Toaster } from '@/components/ui/sonner'
import { Button } from '@/components/ui/button'
import { IdeProvider } from '@/components/ide/IdeProvider'
import { AppShell } from '@/components/ide/AppShell'
import { useIde } from '@/components/ide/useIde'
import type { FileTree } from '@/vv/controller'
import { isCrossOriginIsolated } from '@vivari/core'
import { isComputerSourceIgnoredPath, type ComputerProjectSnapshot } from './src/source-contract.ts'
import { consumedLaunch, type VivariDevelopmentLaunch } from './launch'
import { readBoundedRelayJson } from './src/relay-contract.ts'
import { assertStudioSourceFilesComplete, readStudioSourceDirectory, readStudioSourceTree } from './src/studio-source.ts'
import { connectBrowserRuntime } from './runtime-client'

type Phase = 'booting' | 'opening' | 'ready' | 'preparing' | 'saving' | 'saved' | 'blocked' | 'failed' | 'running'

class SourceResponseError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`DSH source request failed with HTTP ${status}`)
    this.status = status
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isProjectSnapshot(value: unknown): value is ComputerProjectSnapshot {
  if (!isRecord(value) || typeof value.root !== 'string' || !isRecord(value.files) || !Array.isArray(value.directories)) return false
  return Object.values(value.files).every(item => typeof item === 'string')
    && value.directories.every(item => typeof item === 'string')
}

function endpoint(launch: VivariDevelopmentLaunch, operation: 'read' | 'apply' | 'cancel' | 'poll' | 'output' | 'complete'): string {
  return new URL(`/api/dsh-browser-development/${encodeURIComponent(launch.owner)}/${operation}`, launch.apiOrigin).href
}

async function request(launch: VivariDevelopmentLaunch, operation: 'read' | 'apply' | 'cancel' | 'poll' | 'output' | 'complete', body?: unknown, keepalive = false): Promise<unknown> {
  const headers = new Headers({ Authorization: `Bearer ${launch.capability}` })
  let encodedBody: string | undefined
  if (body !== undefined) {
    headers.set('Content-Type', 'application/json')
    encodedBody = JSON.stringify(body)
  }
  const response = await fetch(endpoint(launch, operation), {
    method: 'POST', mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error',
    headers, body: encodedBody, keepalive, signal: AbortSignal.timeout(20_000),
  })
  let payload: unknown
  try { payload = await readBoundedRelayJson(response) } catch { payload = undefined }
  if (!response.ok) {
    const code = isRecord(payload) && typeof payload.error === 'string' ? payload.error : 'UNKNOWN'
    throw new SourceResponseError(response.status, code)
  }
  return payload
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x4000) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x4000, bytes.length)))
  }
  return btoa(binary)
}

function safeRelative(path: string): boolean {
  return path.length > 0 && !path.startsWith('/') && !path.includes('\\') && !path.includes('\0')
    && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

function decodeSnapshot(snapshot: ComputerProjectSnapshot): FileTree {
  const entries = Object.entries(snapshot.files)
  if (entries.some(([path]) => !safeRelative(path))) throw new Error('The selected project contains an invalid file path.')
  return entries.filter(([path]) => !isComputerSourceIgnoredPath(path))
    .map(([path, encoded]) => ({ path, bytes: decodeBase64(encoded) }))
}

function makeProjectName(root: string): string {
  const last = root.split('/').filter(Boolean).at(-1) ?? 'project'
  return last.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 48) || 'project'
}

function newWorkspaceRoot(): string {
  const random = new Uint8Array(12)
  crypto.getRandomValues(random)
  const suffix = [...random].map(value => value.toString(16).padStart(2, '0')).join('')
  return ['', 'home', 'user', 'projects', `dsh-${suffix}`].join('/')
}

async function importSelectedProject(controller: ReturnType<typeof useIde>['c'], launch: VivariDevelopmentLaunch): Promise<{ root: string; computerRoot: string; executionEnabled: boolean }> {
  if (launch.expiresAt <= Date.now()) throw new Error('The DSH handoff expired before the selected project could be opened.')
  const payload = await request(launch, 'read')
  if (!isRecord(payload) || !isProjectSnapshot(payload.snapshot)
    || typeof payload.expiresAt !== 'number' || payload.expiresAt <= Date.now()) {
    throw new Error('The DSH handoff did not return a usable project snapshot.')
  }
  const snapshot = payload.snapshot
  const files = decodeSnapshot(snapshot)
  if (files.length === 0) throw new Error('The selected folder has no importable files.')
  if (snapshot.directories.some(path => path !== '' && !safeRelative(path))) throw new Error('The selected project contains an invalid directory path.')
  const directories = [...new Set(snapshot.directories.filter(path => path === '' || !isComputerSourceIgnoredPath(path)))]
  const entryCount = files.length + directories.length
  const totalBytes = files.reduce((sum, file) => sum + file.bytes.byteLength, 0)
  if (entryCount > 512 || totalBytes > 8 * 1024 * 1024 || directories[0] !== '') {
    throw new Error('The selected project exceeds the source handoff limits or has an invalid directory tree.')
  }
  const root = newWorkspaceRoot()
  const name = makeProjectName(snapshot.root)
  const imported = await controller.importFilesAsProject({ name, dir: root, files, excludedNodeModules: true, silent: true })
  if (!imported) throw new Error('Vivari could not open the selected project.')

  const fileDirectories = new Set<string>()
  for (const file of files) {
    const parts = file.path.split('/')
    for (let index = 1; index < parts.length; index++) fileDirectories.add(parts.slice(0, index).join('/'))
  }
  for (const directory of directories.filter(Boolean).sort((a, b) => a.split('/').length - b.split('/').length)) {
    if (fileDirectories.has(directory)) continue
    const parts = directory.split('/')
    const parent = parts.slice(0, -1).join('/')
    await controller.newFolder(parent ? `${root}/${parent}` : root, parts.at(-1)!)
  }
  return { root, computerRoot: snapshot.root, executionEnabled: payload.executionEnabled === true }
}

async function collectDirectories(controller: ReturnType<typeof useIde>['c'], root: string) {
  const directories = new Set<string>([''])
  const files = new Set<string>()
  const visit = async (absolute: string, relative: string): Promise<void> => {
    for (const entry of await readStudioSourceDirectory(controller.bridge, absolute)) {
      const child = relative ? `${relative}/${entry.name}` : entry.name
      if (isComputerSourceIgnoredPath(child)) continue
      if (!safeRelative(child)) throw new Error('The browser project contains an invalid source path.')
      if (!entry.dir) {
        files.add(child)
        if (files.size + directories.size > 512) throw new Error('The project has too many source entries to save.')
        continue
      }
      directories.add(child)
      if (files.size + directories.size > 512) throw new Error('The project has too many source entries to save.')
      await visit(`${absolute}/${entry.name}`, child)
    }
  }
  await visit(root, '')
  return { directories: [...directories].sort(), files }
}

async function collectSnapshot(controller: ReturnType<typeof useIde>['c'], root: string, computerRoot: string): Promise<ComputerProjectSnapshot> {
  for (const path of [...controller.getSnapshot().dirty]) controller.saveFile(path)
  const tree = await readStudioSourceTree(controller.bridge, root)
  const listing = await collectDirectories(controller, root)
  const directories = listing.directories
  assertStudioSourceFilesComplete(listing.files, tree.filter(file => !isComputerSourceIgnoredPath(file.path)))
  const files: Record<string, string> = Object.create(null) as Record<string, string>
  let totalBytes = 0
  for (const file of tree) {
    if (!safeRelative(file.path)) throw new Error('The browser project contains an invalid file path.')
    if (isComputerSourceIgnoredPath(file.path)) continue
    totalBytes += file.bytes.byteLength
    files[file.path] = encodeBase64(file.bytes)
  }
  if (Object.keys(files).length + directories.length > 512 || totalBytes > 8 * 1024 * 1024) {
    throw new Error('The browser project exceeds the source handoff limits.')
  }
  return { root: computerRoot, files, directories }
}

function errorMessage(error: unknown, sent: boolean): string {
  if (error instanceof SourceResponseError) {
    if (error.status === 409) return 'The Computer folder changed since this handoff opened. Your browser draft is kept; reopen the folder from DSH before saving again.'
    if (error.status === 410) return 'This DSH handoff expired or was already used. Your browser draft is kept; reopen the folder from DSH to save again.'
    if (error.status === 403) return 'DSH no longer permits this save. Your browser draft is kept; reopen the folder from DSH.'
    if (error.status === 413) return 'The project is too large for this handoff. Your browser draft is kept.'
    return `DSH did not accept the save (HTTP ${error.status}). Your browser draft is kept; reopen the folder from DSH.`
  }
  if (error instanceof Error && !sent) return error.message
  return 'The save result is unknown. Your browser draft is kept; do not retry this handoff. Reopen the folder from DSH to save again.'
}

function InvalidLaunch({ message }: { message: string }) {
  return <div className="flex h-full items-center justify-center bg-background p-8 text-center text-sm text-foreground">
    <div className="max-w-md space-y-2"><h1 className="text-lg font-semibold">Development handoff unavailable</h1><p className="text-muted-foreground">{message}</p></div>
  </div>
}

function DevelopmentSession({ launch }: { launch: VivariDevelopmentLaunch }) {
  const { c, snap } = useIde()
  const [phase, setPhase] = useState<Phase>('booting')
  const [message, setMessage] = useState('Starting the browser workspace…')
  const [projectRoot, setProjectRoot] = useState<string>()
  const [computerRoot, setComputerRoot] = useState<string>()
  const [executionEnabled, setExecutionEnabled] = useState(false)
  const loadStarted = useRef(false)
  const pageClosing = useRef(false)
  const applySent = useRef(false)

  useEffect(() => {
    const onPageHide = () => {
      pageClosing.current = true
      if (!applySent.current) void request(launch, 'cancel', undefined, true).catch(() => undefined)
    }
    window.addEventListener('pagehide', onPageHide)
    return () => window.removeEventListener('pagehide', onPageHide)
  }, [launch])

  useEffect(() => {
    if (!snap.kernelReady || loadStarted.current) return
    loadStarted.current = true
    setPhase('opening')
    setMessage('Opening the selected Computer folder…')
    void importSelectedProject(c, launch).then(project => {
      setProjectRoot(project.root)
      setComputerRoot(project.computerRoot)
      setExecutionEnabled(project.executionEnabled)
      setPhase('ready')
      setMessage('Browser copy is ready. Changes reach Computer only when you save explicitly.')
    }).catch(error => {
      setPhase('failed')
      setMessage(errorMessage(error, false))
    })
  }, [c, launch, snap.kernelReady])

  useEffect(() => {
    if (!executionEnabled || !projectRoot || !computerRoot) return
    const controller = new AbortController()
    void connectBrowserRuntime({ bridge: c.bridge, root: projectRoot, signal: controller.signal,
      request: (operation, body) => request(launch, operation, body),
      snapshot: () => collectSnapshot(c, projectRoot, computerRoot),
      status: (state, text) => { if (state === 'running') applySent.current = true; setPhase(state); setMessage(text) },
    }).catch(error => { if (!controller.signal.aborted) { setPhase('blocked'); setMessage(errorMessage(error, true)) } })
    return () => controller.abort()
  }, [c, launch, projectRoot, computerRoot, executionEnabled])

  const saveToComputer = async () => {
    if (phase !== 'ready' || !projectRoot || !computerRoot || applySent.current) return
    setPhase('preparing')
    setMessage('Preparing the current browser copy…')
    let snapshot: ComputerProjectSnapshot
    try {
      snapshot = await collectSnapshot(c, projectRoot, computerRoot)
    } catch (error) {
      setPhase('ready')
      setMessage(errorMessage(error, false))
      return
    }
    if (pageClosing.current) return
    applySent.current = true
    setPhase('saving')
    setMessage('Saving this snapshot to Computer…')
    try {
      const payload = await request(launch, 'apply', { snapshot })
      if (!isRecord(payload) || payload.applied !== true) throw new Error('DSH returned an unconfirmed save result.')
      setPhase('saved')
      setMessage('Saved to Computer. This handoff is used; reopen from DSH to save another snapshot.')
    } catch (error) {
      setPhase('blocked')
      setMessage(errorMessage(error, true))
    }
  }

  if (!isCrossOriginIsolated()) return <InvalidLaunch message="SharedArrayBuffer is unavailable. The local Studio origin must use COOP same-origin and COEP require-corp." />

  return <div className="flex h-full w-full flex-col overflow-hidden bg-background text-foreground">
        <header className="flex h-11 shrink-0 items-center gap-4 border-b border-border bg-background px-4 text-sm">
          <span className="font-medium">DSH browser workspace</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground" role="status" aria-live="polite">{message}</span>
          {phase === 'ready' && <Button size="sm" onClick={() => void saveToComputer()}>Save to Computer</Button>}
          {phase === 'preparing' && <Button size="sm" disabled>Preparing…</Button>}
          {phase === 'saving' && <Button size="sm" disabled>Saving…</Button>}
          {phase === 'running' && <Button size="sm" disabled>Running in browser…</Button>}
          {phase === 'saved' && <Button size="sm" variant="secondary" disabled>Saved</Button>}
          {phase === 'blocked' && <Button size="sm" variant="secondary" disabled>Draft kept</Button>}
        </header>
        <div className="min-h-0 flex-1" inert={phase === 'running' || phase === 'preparing' || phase === 'saving'}><AppShell /></div>
        <Toaster />
        {(phase === 'booting' || phase === 'opening') && <div className="fixed inset-0 z-[100] flex items-center justify-center bg-background/85">
          <div className="rounded-lg border border-border bg-card px-6 py-5 text-sm text-muted-foreground shadow-lg" role="status" aria-live="polite">{message}</div>
        </div>}
        {(phase === 'preparing' || phase === 'saving') && <div className="fixed inset-0 z-[90] cursor-progress bg-background/15" aria-hidden="true" />}
        {phase === 'saved' && snap.dirty.length > 0 && <div className="pointer-events-none fixed bottom-3 left-1/2 z-[70] -translate-x-1/2 rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground shadow-lg">
          New browser edits are not in Computer; this handoff cannot save twice.
        </div>}
  </div>
}

export function DevelopmentApp() {
  const { launch, error } = consumedLaunch
  if (!launch) return <InvalidLaunch message={error ?? 'Return to DSH and open the project again.'} />
  return <TooltipProvider delay={300}><IdeProvider><DevelopmentSession launch={launch} /></IdeProvider></TooltipProvider>
}
