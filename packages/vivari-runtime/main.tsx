import { StrictMode, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { ThemeProvider } from 'next-themes'
import '@xterm/xterm/css/xterm.css'
import '@/index.css'
import { isCrossOriginIsolated, resetVfs } from '@vivari/core'
import { DevelopmentApp } from './development-app'
import { consumedLaunch } from './launch'

function Frame({ children }: { children: ReactNode }) {
  return <StrictMode>
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
      {children}
    </ThemeProvider>
  </StrictMode>
}

function StartupNotice({ children }: { children: ReactNode }) {
  return <Frame><div className="flex h-full items-center justify-center bg-background p-8 text-center text-sm text-foreground">
    <div className="max-w-lg space-y-2"><h1 className="text-lg font-semibold">DSH browser workspace</h1><p className="text-muted-foreground">{children}</p></div>
  </div></Frame>
}

async function hasExistingWorkspace(): Promise<boolean> {
  try {
    if (localStorage.getItem('vv-workspace-projects')) return true
  } catch {
    // Keep checking OPFS when the browser disables localStorage.
  }
  try {
    const root = await navigator.storage.getDirectory()
    for (const name of ['vv-vfs', 'vv-depcache']) {
      try {
        await root.getDirectoryHandle(name)
        return true
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error
      }
    }
  } catch {
    // Studio can still run without OPFS; the recent-project registry is checked above.
  }
  return false
}

function cancelLaunch(): void {
  const launch = consumedLaunch.launch
  if (!launch) return
  const url = new URL(`/api/dsh-browser-development/${encodeURIComponent(launch.owner)}/cancel`, launch.apiOrigin)
  void fetch(url, {
    method: 'POST', mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error', keepalive: true,
    headers: { Authorization: `Bearer ${launch.capability}` },
    signal: AbortSignal.timeout(20_000),
  }).then(response => response.body?.cancel().catch(() => undefined)).catch(() => undefined)
}

const root = createRoot(document.getElementById('root')!)
root.render(<StartupNotice>Preparing the isolated browser workspace…</StartupNotice>)

async function boot(): Promise<void> {
  if (!consumedLaunch.launch) {
    root.render(<StartupNotice>{consumedLaunch.error ?? 'Return to DSH and open the project again.'}</StartupNotice>)
    return
  }
  if (!isCrossOriginIsolated()) {
    cancelLaunch()
    root.render(<StartupNotice>SharedArrayBuffer is unavailable. The editor origin must use COOP same-origin and COEP require-corp.</StartupNotice>)
    return
  }
  if (await hasExistingWorkspace() && !window.confirm('Opening a new DSH handoff replaces the previous Vivari browser workspace on this origin. Export any old draft before continuing. Continue?')) {
    cancelLaunch()
    root.render(<StartupNotice>Existing browser drafts were kept. Return to DSH and open a new handoff when ready.</StartupNotice>)
    return
  }
  try {
    await resetVfs()
    localStorage.removeItem('vv-workspace-projects')
  } catch {
    cancelLaunch()
    root.render(<StartupNotice>The previous browser workspace could not be cleared safely. No DSH files were changed.</StartupNotice>)
    return
  }
  root.render(<Frame><DevelopmentApp /></Frame>)
}

void (!consumedLaunch.launch ? boot() : navigator.locks ? navigator.locks.request('vivari-runtime-lock', { ifAvailable: true }, async lock => {
  if (!lock) throw Error('Another browser runtime is open')
  await boot()
  await new Promise<void>(resolve => window.addEventListener('pagehide', () => resolve(), { once: true }))
}) : Promise.reject(Error('Browser workspace locking unavailable'))).catch(() => {
  cancelLaunch()
  root.render(<StartupNotice>The browser workspace could not be prepared. No DSH files were changed.</StartupNotice>)
})
