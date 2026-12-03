// Back-compat surface. The real code moved under ./providers/.
// `CommaxApi` is retained as an alias of the cloud backend.
export type { Device, SubDevice, Scene, SceneAction, SmartHomeProvider } from './providers/types.js'
export { CloudProvider as CommaxApi } from './providers/cloud.js'
export { CloudProvider, LocalProvider, createProvider } from './providers/index.js'
