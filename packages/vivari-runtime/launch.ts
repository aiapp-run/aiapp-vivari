import { readBrowserDevelopmentLaunch } from './src/launch-contract.ts'
import type { BrowserDevelopmentLaunch } from './src/source-contract.ts'
import { browserDevelopmentApiOrigin } from './runtime-config'

export type VivariDevelopmentLaunch = BrowserDevelopmentLaunch & { readonly apiOrigin: string }

export const consumedLaunch = (() => {
  try {
    const launch = readBrowserDevelopmentLaunch(new URL(window.location.href))
    if (launch.apiOrigin !== browserDevelopmentApiOrigin) throw new Error('Unexpected development API origin')
    window.history.replaceState(null, '', '/')
    return { launch, error: undefined }
  } catch {
    window.history.replaceState(null, '', '/')
    return { launch: undefined, error: 'This DSH development handoff is invalid or expired. Return to DSH and open the project again.' }
  }
})()
