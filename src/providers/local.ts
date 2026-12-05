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

// --- item response shape -------------------------------------------------
//
// get{Type}Item returns a STRUCTURED XML struct, not a '&'-delimited string.
// (The '&' layout only existed inside libsmartHomeDS.so, which parses this XML
// and re-flattens it for the Java layer.) Example (boiler):
//
//   <return xsi:type="ns:boiler">
//     <dev>boiler</dev><proto>protoCommax</proto><intf>intfRS485</intf>
//     <order>0</order><devBoilerProperty>...</devBoilerProperty>
//     <boilerZoneName>거실</boilerZoneName>
//     <boilerRequestedTemperature>22</boilerRequestedTemperature>
//     <boilerCurrentTemperature>21</boilerCurrentTemperature>
//     <model>model-boiler-Rinnai</model>
//     <boilerPower>boilerPower-On</boilerPower>
//     <boilerHeatingPower>boilerHeatingPower-Off</boilerHeatingPower>
//     <boilerDevError>devError-no</boilerDevError><func>f-boilerPower</func>
//   </return>
//
// So items are parsed from NAMED elements, and the index parameter is `order`.

/** A flat element map of one item's <return> children. */
type ItemMap = Record<string, string>

/** Boolean enum convention: values end in `-On` / `-Off` (e.g. boilerPower-On). */
function enumOn(v: string | undefined): boolean {
  return /-On$/i.test((v ?? '').trim())
}

/** First element whose name ends with `suffix` (case-insensitive). */
function pick(m: ItemMap, suffix: string): string | undefined {
  const k = Object.keys(m).find(k => k.toLowerCase().endsWith(suffix.toLowerCase()))
  return k ? m[k] : undefined
}

/** Device types exposed by the urn:cds service, with how they map to the common model. */
interface DeviceTypeSpec {
  /** SOAP base name, e.g. 'Light' -> getLightCount / getLightItem / setLight. */
  soap: string
  rootDevice: string
  /**
   * Live-confirmed against a real complex. Only `Boiler` is confirmed so far;
   * other types use name-suffix heuristics until a real item dump is captured.
   */
  confirmed: boolean
  /**
   * First valid `order` index. Boiler items are 1-based (order=0 is an empty
   * placeholder slot); GasValve and the others are 0-based (order=0 is real).
   * Live-confirmed: Boiler Count=4 -> real at order 1..4; GasValve Count=1 ->
   * real at order 0.
   */
  indexBase: number
  /** Build a common nickname from the item's element map. */
  nickname: (index: number, m: ItemMap) => string
  /** Map one item's element map to common subDevices. */
  toSubDevices: (m: ItemMap, index: number) => Device['subDevice']
  /** Treat a fetched item as an empty/placeholder slot to skip (optional guard). */
  isEmpty?: (m: ItemMap) => boolean
}

const DEVICE_TYPES: DeviceTypeSpec[] = [
  {
    soap: 'Boiler',
    rootDevice: 'thermostat',
    confirmed: true,
    indexBase: 1,
    isEmpty: m => !m.boilerZoneName?.trim(),
    nickname: (i, m) => m.boilerZoneName?.trim() || `보일러 ${String(i).padStart(2, '0')}`,
    toSubDevices: (m, i) => [
      { subUuid: `Boiler:${i}`, sort: 'thermostatMode', value: enumOn(m.boilerPower) ? 'heat' : 'off' },
      { subUuid: `Boiler:${i}`, sort: 'thermostatSetpoint', value: m.boilerRequestedTemperature ?? '' },
      { subUuid: `Boiler:${i}`, sort: 'thermostatCurrent', value: m.boilerCurrentTemperature ?? '' }
    ]
  },
  {
    soap: 'Light',
    rootDevice: 'switch',
    confirmed: false,
    indexBase: 0,
    nickname: (i, m) => pick(m, 'ZoneName')?.trim() || `조명 ${String(i + 1).padStart(2, '0')}`,
    toSubDevices: (m, i) => [{ subUuid: `Light:${i}`, sort: 'switchBinary', value: enumOn(pick(m, 'Power')) ? 'on' : 'off' }]
  },
  {
    soap: 'GasValve',
    rootDevice: 'lock',
    confirmed: false,
    indexBase: 0,
    nickname: (i) => `가스밸브 ${String(i + 1).padStart(2, '0')}`,
    // Live sample: control element is `gvDo` with values gvDo-Open / gvDo-Close.
    toSubDevices: (m, i) => [{ subUuid: `GasValve:${i}`, sort: 'gasLock', value: /-Open$/i.test(pick(m, 'gvDo') ?? pick(m, 'Do') ?? '') ? 'open' : 'lock' }]
  },
  {
    soap: 'FanSystem',
    rootDevice: 'switch',
    confirmed: false,
    indexBase: 0,
    nickname: (i) => `환기 ${String(i + 1).padStart(2, '0')}`,
    toSubDevices: (m, i) => [{ subUuid: `FanSystem:${i}`, sort: 'switchBinary', value: enumOn(pick(m, 'Power')) ? 'on' : 'off' }]
  },
  {
    soap: 'ReadyPowerShoutOffSwitch',
    rootDevice: 'switch',
    confirmed: false,
    indexBase: 0,
    nickname: (i) => `대기전력 ${String(i + 1).padStart(2, '0')}`,
    toSubDevices: (m, i) => [{ subUuid: `ReadyPowerShoutOffSwitch:${i}`, sort: 'switchBinary', value: enumOn(pick(m, 'Power')) ? 'on' : 'off' }]
  },
  {
    soap: 'EnvSensor',
    rootDevice: 'measurementSensors',
    confirmed: false,
    indexBase: 0,
    nickname: (i) => `환경센서 ${String(i + 1).padStart(2, '0')}`,
    toSubDevices: (m, i) => [
      { subUuid: `EnvSensor:${i}`, sort: 'co2', value: pick(m, 'co2') ?? '' },
      { subUuid: `EnvSensor:${i}`, sort: 'airQuality2.5', value: pick(m, 'dust') ?? '' },
      { subUuid: `EnvSensor:${i}`, sort: 'airQuality10', value: pick(m, 'dust10') ?? '' }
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
   * Build the gSOAP 1.1 envelope for `method` around an already-serialized inner
   * body and send it to the device service (urn:cds) — via the home LAN (direct)
   * or the complex forward proxy (relay). Returns the raw response body.
   */
  private async sendEnvelope(method: string, innerBody: string): Promise<string> {
    const session = await this.ensureAuth()

    const envelope =
      '<v:Envelope xmlns:i="http://www.w3.org/2001/XMLSchema-instance" ' +
      'xmlns:d="http://www.w3.org/2001/XMLSchema" ' +
      'xmlns:c="http://schemas.xmlsoap.org/soap/encoding/" ' +
      'xmlns:v="http://schemas.xmlsoap.org/soap/envelope/">' +
      `<v:Header /><v:Body><n0:${method} id="o0" c:root="1" xmlns:n0="${NS_DEVICE}">` +
      `${innerBody}</n0:${method}></v:Body></v:Envelope>`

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
   * Issue one gSOAP 1.1 call whose params are serialized as typed int/string
   * child elements in order. Used by get*Count / get*Item. set* uses a different
   * wire format (a bare <in> struct, no type attributes); see serializeStruct.
   */
  private async soapCall(
    method: string,
    params: Array<{ name: string; value: string | number }>
  ): Promise<string> {
    const body = params
      .map(p => {
        const isInt = typeof p.value === 'number'
        const type = isInt ? 'int' : 'string'
        return `<${p.name} i:type="${type}">${xmlEscape(String(p.value))}</${p.name}>`
      })
      .join('')
    return this.sendEnvelope(method, body)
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

  /** Extract an integer-ish named field, e.g. <Count>5</Count> or <out>4</out>. */
  private parseField(xml: string, field: string): string {
    return new RegExp(`<${field}[^>]*>([\\s\\S]*?)</${field}>`).exec(xml)?.[1]?.trim() ?? ''
  }

  /** Inner XML of the item struct: the first <return>...</return> (gSOAP RPC result). */
  private parseReturn(xml: string): string {
    return /<return[^>]*>([\s\S]*?)<\/return>/.exec(xml)?.[1]?.trim() ?? ''
  }

  /** Flatten the direct child elements of the item struct into a name->text map. */
  private parseItemMap(xml: string): ItemMap {
    const scope = this.parseReturn(xml) || xml
    const map: ItemMap = {}
    const re = /<([A-Za-z_][\w.-]*)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g
    let m: RegExpExecArray | null
    while ((m = re.exec(scope))) {
      // Keep the first occurrence (outermost); nested children may repeat names.
      if (!(m[1] in map)) map[m[1]] = m[2].trim()
    }
    return map
  }

  private async getCount(soap: string): Promise<number> {
    // Count takes a single `in` int (verified live: getBoilerCount -> <out>4</out>).
    const xml = await this.soapCall(`get${soap}Count`, [{ name: 'in', value: 0 }])
    const n = this.parseField(xml, 'Count') || this.parseField(xml, 'out')
    const parsed = parseInt(n, 10)
    return Number.isFinite(parsed) ? parsed : 0
  }

  /**
   * Fetch one item. The request takes a SINGLE int element named `order` (the
   * index) — NOT `in`+`dev`. Verified in libsmartHomeDS.so: every get*Item stub
   * serializes the index into an `<order>` element.
   */
  private async getItemXml(soap: string, index: number): Promise<string> {
    return this.soapCall(`get${soap}Item`, [{ name: 'order', value: index }])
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
      for (let n = 0; n < count; n++) {
        const i = spec.indexBase + n
        let map: ItemMap = {}
        try {
          map = this.parseItemMap(await this.getItemXml(spec.soap, i))
        } catch {
          continue
        }
        if (Object.keys(map).length === 0) continue
        if (spec.isEmpty?.(map)) continue
        devices.push({
          rootUuid: `${spec.soap}:${i}`,
          rootDevice: spec.rootDevice,
          nickname: spec.nickname(i, map),
          subDevice: spec.toSubDevices(map, i)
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

    if (soap === 'Boiler') return this.setBoiler(index, sd.sort, sd.value)
    if (soap === 'GasValve') {
      // Safety: opening a gas valve remotely is never exposed. Lock (close) only.
      if (sd.value === 'open') throw new Error('가스밸브 원격 열기는 지원하지 않습니다(안전).')
      return this.setSwitch(soap, index, 'Close')
    }
    // Light / FanSystem / ReadyPower: a single on/off control enum.
    return this.setSwitch(soap, index, sd.value === 'on' ? 'On' : 'Off')
  }

  /**
   * set{Type} is a read-modify-write of the WHOLE item struct wrapped in <in>,
   * NOT a single func int. Wire format proven live for Boiler:
   *   - the struct is wrapped in a bare <in> element (no i:type),
   *   - child elements carry NO type attribute (an i:type on them -> 500
   *     "data type mismatch"),
   *   - a property field (devBoilerProperty, ...) holds nested XML and must be
   *     sent verbatim, not entity-escaped.
   * We echo the exact elements and order the GET returned and override only the
   * target field + func. Boiler is live-verified; other types reuse this same
   * proven wire format with the control field read live (see setSwitch).
   */
  private async setBoiler(index: number, sort: string, value: string): Promise<void> {
    const m = this.parseItemMap(await this.getItemXml('Boiler', index))
    if (Object.keys(m).length === 0) throw new Error(`보일러 ${index} 조회 실패`)

    if (sort === 'thermostatMode') {
      m.boilerPower = value === 'off' ? 'boilerPower-Off' : 'boilerPower-On'
      m.func = 'f-boilerPower'
    } else if (sort === 'thermostatSetpoint') {
      m.boilerRequestedTemperature = String(parseInt(value, 10))
      m.func = 'f-boilerRequestedTemperature'
    } else {
      throw new Error(`보일러 미지원 명령: ${sort}`)
    }
    await this.sendEnvelope('setBoiler', this.serializeStruct(m))
  }

  /**
   * Toggle a single-control device (gas valve, light, fan, ready-power) by
   * read-modify-write using the proven <in> wire format. The control element is
   * detected from the live struct: it is the one whose value is self-prefixed
   * (`<name>-<State>`, e.g. gvDo-Close, ...Power-On). If it can't be identified
   * unambiguously we refuse rather than flip the wrong field. Boiler aside, this
   * path is NOT yet live-verified.
   */
  private async setSwitch(soap: string, index: number, action: string): Promise<void> {
    const m = this.parseItemMap(await this.getItemXml(soap, index))
    if (Object.keys(m).length === 0) throw new Error(`${soap} ${index} 조회 실패`)
    const key = this.controlKey(m)
    if (!key) throw new Error(`${soap} 제어 필드를 자동 판별하지 못했습니다(실기기 미검증).`)
    m[key] = `${key}-${action}`
    m.func = `f-${key}`
    await this.sendEnvelope(`set${soap}`, this.serializeStruct(m))
  }

  /**
   * The control element of a single-control struct: a non-structural field whose
   * value is self-prefixed with its own name (`${key}-...`, e.g. gvDo-Close).
   * Structural/status fields (dev, model, func, *Property, *DevError, *Name) are
   * excluded. Returns undefined unless exactly one candidate exists.
   */
  private controlKey(m: ItemMap): string | undefined {
    const structural = /^(order|dev|proto|intf|model|func)$|(Property|DevError|Error|ZoneName|Name)$/i
    const cands = Object.keys(m).filter(k => !structural.test(k) && m[k].startsWith(`${k}-`))
    return cands.length === 1 ? cands[0] : undefined
  }

  /**
   * Serialize an item struct as the proven set wire format: a bare <in> wrapper,
   * child elements in the map's (response) order, no type attributes, and any
   * value that already contains markup (a nested property struct) sent verbatim.
   */
  private serializeStruct(m: ItemMap): string {
    const body = Object.keys(m)
      .map(name => {
        const v = m[name]
        return `<${name}>${v.includes('<') ? v : xmlEscape(v)}</${name}>`
      })
      .join('')
    return `<in>${body}</in>`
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
