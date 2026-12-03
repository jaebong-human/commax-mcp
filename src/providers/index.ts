// Backend selection: cloud (COMMAX IoT) vs local (코맥스 스마트 홈).
import type { SmartHomeProvider } from './types.js'
import { CloudProvider } from './cloud.js'
import { LocalProvider, type LocalTransport } from './local.js'

export * from './types.js'
export { CloudProvider } from './cloud.js'
export { LocalProvider } from './local.js'

export interface CreateProviderConfig {
  username: string
  password: string
  /** 'cloud' | 'local' | 'auto'. Default 'auto': try local (ruvie) login type first. */
  provider?: string
  /** For the local backend: 'direct' (home LAN, default) or 'relay' (off-site). */
  localTransport?: LocalTransport
  /** For the local backend: override the in-home device server host. */
  homeHost?: string
}

/**
 * Build the active provider. With provider='auto' (or unset) we ask the ruvie
 * login-type endpoint whether this account is a "코맥스 스마트 홈" account and
 * pick the local backend if so, otherwise fall back to the cloud backend.
 */
export async function createProvider(cfg: CreateProviderConfig): Promise<SmartHomeProvider> {
  const choice = (cfg.provider ?? process.env.COMMAX_PROVIDER ?? 'auto').toLowerCase()

  const makeLocal = () =>
    new LocalProvider(cfg.username, cfg.password, {
      transport: cfg.localTransport ?? (process.env.COMMAX_LOCAL_TRANSPORT as LocalTransport | undefined),
      homeHost: cfg.homeHost ?? process.env.COMMAX_HOME_HOST
    })

  if (choice === 'cloud') return new CloudProvider(cfg.username, cfg.password)
  if (choice === 'local') return makeLocal()

  // auto: probe the ruvie login type (cheap, no credentials leaked beyond the id).
  try {
    const local = makeLocal()
    const type = await local.loginType()
    if (type.toLowerCase().includes('ruvie')) return local
  } catch {
    // fall through to cloud
  }
  return new CloudProvider(cfg.username, cfg.password)
}
