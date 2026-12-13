import { browserDevelopmentOrigin } from './relay-contract.ts'
import type { BrowserDevelopmentLaunch } from './source-contract.ts'

export function browserDevelopmentLaunchUrl(launch: BrowserDevelopmentLaunch, apiOrigin: string): string {
  if (!browserDevelopmentOrigin(apiOrigin) || !browserDevelopmentOrigin(launch.origin, apiOrigin)
    || !/^[A-Za-z0-9_-]{1,128}$/.test(launch.owner) || !/^[a-f0-9]{64}$/.test(launch.capability)
    || !Number.isSafeInteger(launch.expiresAt) || launch.expiresAt <= Date.now()) throw Error('Invalid development launch')
  const url = new URL(launch.origin)
  url.hash = new URLSearchParams({ api: apiOrigin, owner: launch.owner, capability: launch.capability,
    expiresAt: String(launch.expiresAt) }).toString()
  return url.href
}

export function readBrowserDevelopmentLaunch(url: URL): BrowserDevelopmentLaunch & { apiOrigin: string } {
  if (url.pathname !== '/' || url.search) throw Error('Invalid development launch')
  const fragment = new URLSearchParams(url.hash.slice(1))
  const launch = { origin: url.origin, owner: fragment.get('owner') ?? '', capability: fragment.get('capability') ?? '',
    expiresAt: Number(fragment.get('expiresAt')), apiOrigin: fragment.get('api') ?? '' }
  if ([...fragment.keys()].length !== 4) throw Error('Invalid development launch')
  browserDevelopmentLaunchUrl(launch, launch.apiOrigin)
  return launch
}
