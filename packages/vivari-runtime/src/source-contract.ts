export const COMPUTER_SOURCE_IGNORED_SEGMENTS = [
  'node_modules', '.git', 'dist', 'build', 'target', '.vite', 'coverage',
  '.dev.vars', '.npmrc', '.netrc', '.pypirc', '.yarnrc', '.yarnrc.yml',
  '.ssh', '.aws', '.azure', '.kube', '.docker', '.gnupg', '.wrangler', '.vercel',
  'credentials.json', 'service-account.json', 'application_default_credentials.json',
  'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
] as const

const ignoredSegments = new Set<string>(COMPUTER_SOURCE_IGNORED_SEGMENTS)

export function isComputerSourceIgnoredPath(path: string): boolean {
  return path.split('/').some(part => ignoredSegments.has(part)
    || part === '.env' || part.startsWith('.env.')
    || part.startsWith('.dev.vars.') || /\.(?:pem|key|p12|pfx)$/i.test(part))
}

export interface ComputerProjectSnapshot {
  root: string
  files: Record<string, string>
  directories: string[]
}

export interface ComputerSourceHandoff {
  token: string
  owner: string
  sessionId: string
  snapshot: ComputerProjectSnapshot
  expiresAt: number
}

export interface BrowserDevelopmentLaunch {
  readonly origin: string
  readonly owner: string
  readonly capability: string
  readonly expiresAt: number
}

export interface BrowserDevelopmentSource {
  readonly snapshot: ComputerProjectSnapshot
  readonly expiresAt: number
}
