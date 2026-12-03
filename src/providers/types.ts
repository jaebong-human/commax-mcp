// Shared domain model and the provider abstraction.
//
// Two Commax ecosystems exist and are mutually incompatible:
//   - "COMMAX IoT"      (com.commax.ipiot)  -> cloud REST at *.ruvie.co.kr:4100
//   - "코맥스 스마트 홈" (com.commax.ruvie)  -> PHP auth at ruvie.co.kr + per-complex SOAP
//
// Every backend maps its native representation to/from the common `Device`
// model below, so the tools layer never needs to know which system is live.

export interface SubDevice {
  subUuid: string
  sort: string
  value: string
  type?: string
  option1?: string
  option2?: string
  precision?: string
}

export interface Device {
  rootUuid: string
  rootDevice: string
  nickname: string
  subDevice: SubDevice[]
}

export interface SceneAction {
  object: {
    subDevice: Array<{ subUuid: string; sort: string; funcCommand: string; value: string }>
    nickname: string
    rootUuid: string
    rootDevice: string
    commaxDevice?: string
  }
  type: string
  gatewayNo: string
}

export interface Scene {
  id: string
  name: string
  enabled: boolean
  actions?: { action: SceneAction[] }
}

/**
 * A smart-home backend. `listDevices` / `sendCommand` are mandatory; scene
 * methods are optional because only the cloud system exposes them. Tools must
 * check for the optional methods and report "미지원" when a backend lacks them.
 */
export interface SmartHomeProvider {
  readonly kind: 'cloud' | 'local'

  listDevices(): Promise<Device[]>
  sendCommand(device: Device): Promise<void>

  listScenes?(): Promise<Scene[]>
  executeScene?(sceneId: string): Promise<void>
  createScene?(name: string, actions: SceneAction[]): Promise<string>

  /** Only the cloud backend tracks a gateway number (used when building scenes). */
  readonly gatewayNo?: string | null
}

export class UnsupportedFeatureError extends Error {
  constructor(feature: string, kind: string) {
    super(`${feature}은(는) 현재 백엔드(${kind})에서 지원하지 않습니다.`)
    this.name = 'UnsupportedFeatureError'
  }
}
