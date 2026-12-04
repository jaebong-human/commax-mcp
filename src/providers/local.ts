// 코맥스 스마트 홈 (com.commax.ruvie) — PHP auth + per-complex SOAP backend.
//
// Reverse-engineered from the official app (APK static analysis + live probes):
//
//   1. Auth    : POST https://www.ruvie.co.kr/app/login/ruvie_new.php
//                (x-www-form-urlencoded) -> account's complex returns
//                code / ls (complex local server) / home (in-home server) /
//                dong / ho / mac / ssl.  [VERIFIED against a real account]
//
//   2. Transport: SOAP 1.1 envelope, method element in its namespace.
//                The in-home device server (urn:cds) is reached two ways, and
//                the two Commax services use DIFFERENT relay mechanisms:
//
//                  - direct : on the home LAN -> POST http://{home}:29700
//                             (plain POST, no proxy). Default.
//
//                  - relay  : off-site, through the complex relay, which is a
//                             classic HTTP FORWARD PROXY (not a `proxy`-header
//                             endpoint). Open a TCP socket to {ls}:30128 and
//                             send an absolute-URI request whose target is the
//                             in-home server:
//                                 POST http://{home}:29700 HTTP/1.1
//                                 Proxy-Authorization: Basic base64(user:pass)
//                             The proxy forwards it to {home}:29700. The relay
//                             port (30128), the absolute-URI form and the
//                             built-in proxy credentials are taken verbatim
//                             from libsmartHomeDS.so (gSOAP soap.proxy_host /
//                             proxy_port / proxy_userid / proxy_passwd, set in
//                             every get*Count / get*Item / set* path).
//
//                NOTE: ls:29730 + an HTTP `proxy` header is the CCTV relay only
//                (urn:cmds, handled by the complex server itself). Sending a
//                urn:cds request there makes the CCTV service answer with
//                "Method '...' not implemented" — it is the wrong relay.
//
//   3. Services:
//        - urn:cds  @ home:29700 (direct) or via {ls}:30128 forward proxy
//                   -> devices (light, boiler, gasvalve, fansystem,
//                      envsensor, readypower, ...)
//        - urn:cmds @ ls:29730 with `proxy: {ls}` header -> CCTV / DVR info
//
// Envelope / method names / param element names (`in`, `dev`, `func`, `order`,
// `ch`, `out`) and the '&'-delimited item payloads are taken from the app's
// Java entry classes and the native libsmartHomeDS symbol table.

import net from 'node:net'
import type { Device, SmartHomeProvider } from './types.js'

const RUVIE_AUTH = 'https://www.ruvie.co.kr/app/login/ruvie_new.php'
const RUVIE_TYPE = 'https://www.ruvie.co.kr/app/login/type_new.php'
const USER_AGENT = 'com.commax.ruvie/android/12001'
const NS_DEVICE = 'urn:cds'
const DEVICE_PORT = 29700
// CCTV (urn:cmds) relay: POST to this port with a `proxy: {ls}` header.
const CCTV_RELAY_PORT = 29730
// Device (urn:cds) relay: {ls} is a forward proxy on this port.
const DEVICE_RELAY_PROXY_PORT = 30128
// Built-in forward-proxy credentials, hardcoded in libsmartHomeDS.so
// (gSOAP proxy_userid / proxy_passwd). Shared by all units, not per-account.
const DEVICE_RELAY_PROXY_USER = 'hajari'
const DEVICE_RELAY_PROXY_PASS = 'wlzlal'

export interface LocalSession {
  code: string
  ls: string        // complex local/relay server (public)
  home: string      // in-home device server (usually LAN-private)
  dong: string
  ho: string
  mac: string
  ssl: boolean
  raw: Record<string, string>
}

export type LocalTransport = 'direct' | 'relay'

export interface LocalProviderOptions {
  /** 'direct' (home LAN -> home:29700, default) or 'relay' (off-site via ls:29730). */
  transport?: LocalTransport
  /** Override the in-home device server host (defaults to the `home` from login). */
  homeHost?: string
}

/** Device types exposed by the urn:cds service, with how they map to the common model. */
interface DeviceTypeSpec {
  /** SOAP base name, e.g. 'Light' -> getLightCount / getLightItem / setLight. */
  soap: string
  rootDevice: string
  /** Build a common nickname for item #index. */
  nickname: (index: number, fields: string[]) => string
  /** Map one '&'-delimited item payload to common subDevices. */
  toSubDevices: (fields: string[]) => Device['subDevice']
}

const DEVICE_TYPES: DeviceTypeSpec[] = [
  {
    soap: 'Light',
    rootDevice: 'switch',
    nickname: (i, f) => f[8]?.trim() || f[9]?.trim() || `조명 ${String(i + 1).padStart(2, '0')}`,
    // EntryLight fields: [0]dev [1]proto [2]intf [3]order [4]dimmableLevel
    //                    [5]model [6]lightPower(0/1) [7]switchMode [8]zoneMain [9]zoneSub
    toSubDevices: f => [{ subUuid: f[0] ?? '', sort: 'switchBinary', value: f[6] === '1' ? 'on' : 'off' }]
  },
  {
    soap: 'GasValve',
    rootDevice: 'lock',
    nickname: (i) => `가스밸브 ${String(i + 1).padStart(2, '0')}`,
    // EntryGasValve: [0]dev [1]proto [2]intf [3]order [4]model [5]gvDo(0/1) [6]alarm [7]devErr [8]func
    toSubDevices: f => [{ subUuid: f[0] ?? '', sort: 'gasLock', value: f[5] === '1' ? 'open' : 'lock' }]
  },
  {
    soap: 'Boiler',
    rootDevice: 'thermostat',
    nickname: (i) => `보일러 ${String(i + 1).padStart(2, '0')}`,
    // EntryHeatingController: [0]dev [1]proto [2]intf [3]order [4]model
    //   [5]boilerPower(0/1) [6]currentTemp [7]setTemp [8]dipSwitchMode [9]awayMode(4/5) ...
    toSubDevices: f => [
      { subUuid: f[0] ?? '', sort: 'thermostatMode', value: f[5] === '1' ? 'heat' : 'off' },
      { subUuid: f[0] ?? '', sort: 'thermostatSetpoint', value: f[7] ?? '' },
      { subUuid: f[0] ?? '', sort: 'thermostatCurrent', value: f[6] ?? '' }
    ]
  },
  {
    soap: 'FanSystem',
    rootDevice: 'switch',
    nickname: (i) => `환기 ${String(i + 1).padStart(2, '0')}`,
    // FanSystemData: [0]dev [1]proto [2]intf [3]order [4]model [5]power(0/1) [6]speed ...
    toSubDevices: f => [
      { subUuid: f[0] ?? '', sort: 'switchBinary', value: f[5] === '1' ? 'on' : 'off' },
      { subUuid: f[0] ?? '', sort: 'fanSpeed', value: f[6] ?? '' }
    ]
  },
  {
    soap: 'ReadyPowerShoutOffSwitch',
    rootDevice: 'switch',
    nickname: (i) => `대기전력 ${String(i + 1).padStart(2, '0')}`,
    toSubDevices: f => [{ subUuid: f[0] ?? '', sort: 'switchBinary', value: f[5] === '1' ? 'on' : 'off' }]
  },
  {
    soap: 'EnvSensor',
    rootDevice: 'measurementSensors',
    nickname: (i) => `환경센서 ${String(i + 1).padStart(2, '0')}`,
    // EnvSensorData: [0]dev [1]proto [2]intf [3]order [4]model [5]co2 [6]pm2.5 [7]pm10 ...
    toSubDevices: f => [
      { subUuid: f[0] ?? '', sort: 'co2', value: f[5] ?? '' },
      { subUuid: f[0] ?? '', sort: 'airQuality2.5', value: f[6] ?? '' },
      { subUuid: f[0] ?? '', sort: 'airQuality10', value: f[7] ?? '' }
    ]
  }
]

function xmlEscape(s: string): string {
  return s.replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]!))
}

/** Decode an HTTP/1.1 `Transfer-Encoding: chunked` body. */
function dechunk(body: string): string {
  let out = ''
  let i = 0
  while (i < body.length) {
    const nl = body.indexOf('\r\n', i)
    if (nl < 0) break
    const size = parseInt(body.slice(i, nl).trim().split(';')[0], 16)
    if (!Number.isFinite(size) || size <= 0) break
    const start = nl + 2
    out += body.slice(start, start + size)
    i = start + size + 2 // skip chunk data + trailing CRLF
  }
  return out
}

export class LocalProvider implements SmartHomeProvider {
  readonly kind = 'local' as const
  readonly gatewayNo = null
  session: LocalSession | null = null

  private readonly transport: LocalTransport
  private readonly homeHostOverride?: string

  constructor(
    private readonly username: string,
    private readonly password: string,
    opts: LocalProviderOptions = {}
  ) {
    this.transport = opts.transport ?? 'direct'
    this.homeHostOverride = opts.homeHost
  }

  // ---- auth -------------------------------------------------------------

  private authHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept-Language': 'ko|en',
      Date: Buffer.from(new Date().toUTCString()).toString('base64'),
      'User-Agent': USER_AGENT
    }
  }

  async authenticate(): Promise<void> {
    const form = new URLSearchParams({
      user_id: this.username,
      password: this.password,
      device_token: '',
      device_id: `commax-mcp-${Buffer.from(this.username).toString('hex').slice(0, 8)}`,
      lang_code: 'ko',
      os_code: '1'
    })

    const res = await fetch(RUVIE_AUTH, { method: 'POST', headers: this.authHeaders(), body: form.toString() })
    if (!res.ok) throw new Error(`Auth failed: ${res.status}`)
    const body = (await res.text()).trim()

    // Response is `&`-delimited key=value pairs.
    if (!body.includes('=') || body.length <= 1) {
      throw new Error('Auth failed: invalid credentials or empty response')
    }
    const raw: Record<string, string> = {}
    for (const pair of body.replace(/&amp;/g, '&').split('&')) {
      const eq = pair.indexOf('=')
      if (eq > 0) raw[pair.slice(0, eq)] = pair.slice(eq + 1)
    }
    if (!raw.ls || !raw.code) {
      throw new Error(`Auth failed: unexpected response (${body.slice(0, 120)})`)
    }

    this.session = {
      code: raw.code,
      ls: raw.ls,
      home: raw.home || raw.device || raw.ls,
      dong: raw.dong ?? '',
      ho: raw.ho ?? '',
      mac: raw.mac ?? '',
      ssl: (raw.ssl ?? 'N').toUpperCase() === 'Y',
      raw
    }
  }

  private async ensureAuth(): Promise<LocalSession> {
    if (!this.session) await this.authenticate()
    return this.session!
  }

  /** Returns the account's login type ('ruvie' for this backend). */
  async loginType(): Promise<string> {
    const res = await fetch(RUVIE_TYPE, {
      method: 'POST',
      headers: this.authHeaders(),
      body: new URLSearchParams({ user_id: this.username }).toString()
    })
    return (await res.text()).trim()
  }

  // ---- SOAP -------------------------------------------------------------

  /**
   * Issue one gSOAP 1.1 call to the device service and return the raw response
   * body. `params` are serialized as typed int/string child elements in order.
   */
  private async soapCall(
    method: string,
    params: Array<{ name: string; value: string | number }>
  ): Promise<string> {
    const session = await this.ensureAuth()

    const body = params
      .map(p => {
        const isInt = typeof p.value === 'number'
        const type = isInt ? 'int' : 'string'
        return `<${p.name} i:type="${type}">${xmlEscape(String(p.value))}</${p.name}>`
      })
      .join('')

    const envelope =
      '<v:Envelope xmlns:i="http://www.w3.org/2001/XMLSchema-instance" ' +
      'xmlns:d="http://www.w3.org/2001/XMLSchema" ' +
      'xmlns:c="http://schemas.xmlsoap.org/soap/encoding/" ' +
      'xmlns:v="http://schemas.xmlsoap.org/soap/envelope/">' +
      `<v:Header /><v:Body><n0:${method} id="o0" c:root="1" xmlns:n0="${NS_DEVICE}">` +
      `${body}</n0:${method}></v:Body></v:Envelope>`

    const host = this.homeHostOverride ?? session.home

    if (this.transport === 'relay') {
      // Off-site: {ls} is a forward proxy that reaches the in-home server.
      return this.relaySoapPost(session.ls, host, DEVICE_PORT, envelope, method)
    }

    // On the home LAN: talk straight to the in-home device server.
    const res = await fetch(`http://${host}:${DEVICE_PORT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8' },
      body: envelope
    })
    const text = await res.text()
    if (!res.ok) {
      const fault = /<faultstring>(.*?)<\/faultstring>/.exec(text)?.[1]
      throw new Error(`SOAP ${method} failed (${res.status})${fault ? `: ${fault}` : ''}`)
    }
    return text
  }

  /**
   * POST a SOAP envelope through the complex forward proxy ({ls}:30128) to the
   * in-home device server ({targetHost}:{targetPort}), the way libsmartHomeDS.so
   * does: an absolute-URI request line plus Proxy-Authorization. fetch() cannot
   * speak this (no CONNECT, absolute-form), so we drive a raw socket.
   */
  private relaySoapPost(
    proxyHost: string,
    targetHost: string,
    targetPort: number,
    envelope: string,
    method: string
  ): Promise<string> {
    const auth = Buffer.from(`${DEVICE_RELAY_PROXY_USER}:${DEVICE_RELAY_PROXY_PASS}`).toString('base64')
    const bodyBuf = Buffer.from(envelope, 'utf8')
    const absoluteUri = `http://${targetHost}:${targetPort}`
    const request =
      `POST ${absoluteUri} HTTP/1.1\r\n` +
      `Host: ${targetHost}:${targetPort}\r\n` +
      `Proxy-Authorization: Basic ${auth}\r\n` +
      `User-Agent: ${USER_AGENT}\r\n` +
      `Content-Type: text/xml; charset=utf-8\r\n` +
      `Content-Length: ${bodyBuf.length}\r\n` +
      `Connection: close\r\n\r\n`

    return new Promise<string>((resolve, reject) => {
      const socket = net.connect({ host: proxyHost, port: DEVICE_RELAY_PROXY_PORT })
      const chunks: Buffer[] = []
      let settled = false
      const fail = (e: Error) => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(e)
      }

      socket.setTimeout(20_000, () => fail(new Error(`SOAP ${method} relay timed out`)))
      socket.on('error', fail)
      socket.on('connect', () => {
        socket.write(request)
        socket.write(bodyBuf)
      })
      socket.on('data', c => chunks.push(c))
      socket.on('close', () => {
        if (settled) return
        settled = true
        const raw = Buffer.concat(chunks).toString('utf8')
        const sep = raw.indexOf('\r\n\r\n')
        const headerBlock = sep >= 0 ? raw.slice(0, sep) : raw
        let body = sep >= 0 ? raw.slice(sep + 4) : ''
        const statusLine = headerBlock.split('\r\n')[0] ?? ''
        const status = parseInt(statusLine.split(/\s+/)[1] ?? '0', 10)

        if (/\btransfer-encoding:\s*chunked/i.test(headerBlock)) {
          body = dechunk(body)
        }
        if (status === 407) {
          return reject(new Error(`SOAP ${method} relay rejected proxy auth (407)`))
        }
        if (status && (status < 200 || status >= 300)) {
          const fault = /<faultstring>(.*?)<\/faultstring>/.exec(body)?.[1]
          return reject(new Error(`SOAP ${method} failed (${status})${fault ? `: ${fault}` : ''}`))
        }
        resolve(body)
      })
    })
  }

  /** Extract the text of the first `<out>` element (item payloads live there). */
  private parseOut(xml: string): string {
    return /<out[^>]*>([\s\S]*?)<\/out>/.exec(xml)?.[1]?.trim() ?? ''
  }

  /** Extract an integer-ish named field, e.g. <Count>5</Count>. */
  private parseField(xml: string, field: string): string {
    return new RegExp(`<${field}[^>]*>([\\s\\S]*?)</${field}>`).exec(xml)?.[1]?.trim() ?? ''
  }

  private async getCount(soap: string): Promise<number> {
    const xml = await this.soapCall(`get${soap}Count`, [{ name: 'in', value: 0 }])
    const n = this.parseField(xml, 'Count') || this.parseOut(xml)
    const parsed = parseInt(n, 10)
    return Number.isFinite(parsed) ? parsed : 0
  }

  private async getItem(soap: string, index: number): Promise<string[]> {
    const xml = await this.soapCall(`get${soap}Item`, [
      { name: 'in', value: 0 },
      { name: 'dev', value: index }
    ])
    const payload = this.parseOut(xml)
    return payload ? payload.split('&') : []
  }

  // ---- provider API -----------------------------------------------------

  async listDevices(): Promise<Device[]> {
    const devices: Device[] = []
    for (const spec of DEVICE_TYPES) {
      let count = 0
      try {
        count = await this.getCount(spec.soap)
      } catch {
        continue // this complex may not expose this device type
      }
      for (let i = 0; i < count; i++) {
        let fields: string[] = []
        try {
          fields = await this.getItem(spec.soap, i)
        } catch {
          continue
        }
        if (fields.length === 0) continue
        devices.push({
          rootUuid: `${spec.soap}:${i}`,
          rootDevice: spec.rootDevice,
          nickname: spec.nickname(i, fields),
          subDevice: spec.toSubDevices(fields)
        })
      }
    }
    return devices
  }

  async sendCommand(device: Device): Promise<void> {
    const [soap, idxStr] = device.rootUuid.split(':')
    const index = parseInt(idxStr ?? '', 10)
    if (!soap || !Number.isFinite(index)) {
      throw new Error(`Unsupported device for local control: ${device.nickname}`)
    }

    const sd = device.subDevice[0]
    if (!sd) throw new Error(`No sub-device in command for ${device.nickname}`)

    // Map the common (sort, value) to a urn:cds setter. `func` encodes the action.
    const func = this.resolveFunc(soap, sd.sort, sd.value)
    await this.soapCall(`set${soap}`, [
      { name: 'in', value: 0 },
      { name: 'dev', value: index },
      { name: 'func', value: func }
    ])
  }

  /** Translate a common (sort,value) into the device service's numeric `func`. */
  private resolveFunc(soap: string, sort: string, value: string): number {
    switch (soap) {
      case 'Light':
      case 'FanSystem':
      case 'ReadyPowerShoutOffSwitch':
        return value === 'on' ? 1 : 0
      case 'GasValve':
        return 0 // close/lock only (safety: opening a gas valve remotely is not exposed)
      case 'Boiler':
        if (sort === 'thermostatMode') return value === 'off' ? 0 : 1
        if (sort === 'thermostatSetpoint') return parseInt(value, 10)
        return 0
      default:
        return value === 'on' ? 1 : 0
    }
  }

  // ---- CCTV (urn:cmds @ ls:29730) --------------------------------------

  /** Number of CCTV channels available to this unit. */
  async getCctvChannelCount(): Promise<number> {
    const session = await this.ensureAuth()
    const envelope =
      '<v:Envelope xmlns:i="http://www.w3.org/2001/XMLSchema-instance" ' +
      'xmlns:d="http://www.w3.org/2001/XMLSchema" ' +
      'xmlns:c="http://schemas.xmlsoap.org/soap/encoding/" ' +
      'xmlns:v="http://schemas.xmlsoap.org/soap/envelope/">' +
      '<v:Header /><v:Body><n0:getCHCount id="o0" c:root="1" xmlns:n0="urn:cmds">' +
      '<in i:type="int">0</in></n0:getCHCount></v:Body></v:Envelope>'
    const res = await fetch(`http://${session.ls}:${CCTV_RELAY_PORT}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8', proxy: session.ls },
      body: envelope
    })
    const text = await res.text()
    const count = /<Count[^>]*>(\d+)<\/Count>/.exec(text)?.[1]
    return count ? parseInt(count, 10) : 0
  }
}
