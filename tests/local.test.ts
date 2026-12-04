import { describe, it, expect, vi, beforeEach } from 'vitest'
import net from 'node:net'
import { LocalProvider } from '../src/providers/local.js'

const mockFetch = vi.fn()
vi.stubGlobal('fetch', mockFetch)

function soapResponse(inner: string) {
  return {
    ok: true,
    status: 200,
    text: async () =>
      '<SOAP-ENV:Envelope xmlns:ns="urn:cds"><SOAP-ENV:Body>' + inner + '</SOAP-ENV:Body></SOAP-ENV:Envelope>'
  }
}

const RUVIE_OK = {
  ok: true,
  status: 200,
  text: async () => 'code=ND75&ls=1.2.3.4&home=10.0.0.9&device=10.0.0.9&dong=101&ho=202&mac=AABB&ssl=N'
}

describe('LocalProvider.authenticate', () => {
  beforeEach(() => mockFetch.mockReset())

  it('parses the ruvie &-delimited login response', async () => {
    mockFetch.mockResolvedValueOnce(RUVIE_OK)
    const p = new LocalProvider('user', 'pass')
    await p.authenticate()
    expect(p.session).toMatchObject({
      code: 'ND75', ls: '1.2.3.4', home: '10.0.0.9', dong: '101', ho: '202', ssl: false
    })
  })

  it('throws on an empty / invalid-credential response', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '0' })
    const p = new LocalProvider('bad', 'creds')
    await expect(p.authenticate()).rejects.toThrow(/invalid credentials|unexpected/)
  })
})

describe('LocalProvider.listDevices', () => {
  beforeEach(() => mockFetch.mockReset())

  it('maps boiler count + structured-XML item into the common device model', async () => {
    mockFetch.mockImplementation(async (_url: string, init: any) => {
      const body: string = init?.body ?? ''
      const method = /<n0:(\w+)/.exec(body)?.[1] ?? ''
      if (method.endsWith('Count')) {
        if (method === 'getBoilerCount') return soapResponse('<ns:getBoilerCountResponse><out>1</out></ns:getBoilerCountResponse>')
        return soapResponse('<out>0</out>')
      }
      if (method === 'getBoilerItem') {
        return soapResponse(
          '<ns:getBoilerItemResponse><return xsi:type="ns:boiler">' +
          '<dev>boiler</dev><proto>protoCommax</proto><intf>intfRS485</intf><order>0</order>' +
          '<boilerZoneName>거실</boilerZoneName>' +
          '<boilerRequestedTemperature>22</boilerRequestedTemperature>' +
          '<boilerCurrentTemperature>21</boilerCurrentTemperature>' +
          '<model>model-boiler-Rinnai</model>' +
          '<boilerPower>boilerPower-On</boilerPower>' +
          '<func>f-boilerPower</func></return></ns:getBoilerItemResponse>'
        )
      }
      return soapResponse('<out>0</out>')
    })

    const p = new LocalProvider('user', 'pass')
    p.session = { code: 'c', ls: '1.2.3.4', home: '10.0.0.9', dong: '1', ho: '2', mac: '', ssl: false, raw: {} }

    const devices = await p.listDevices()
    expect(devices).toHaveLength(1)
    expect(devices[0]).toMatchObject({ rootUuid: 'Boiler:0', rootDevice: 'thermostat', nickname: '거실' })
    expect(devices[0].subDevice).toEqual([
      { subUuid: 'Boiler:0', sort: 'thermostatMode', value: 'heat' },
      { subUuid: 'Boiler:0', sort: 'thermostatSetpoint', value: '22' },
      { subUuid: 'Boiler:0', sort: 'thermostatCurrent', value: '21' }
    ])
  })

  it('getBoilerItem request carries a single <order> int (not in+dev)', async () => {
    let itemBody = ''
    mockFetch.mockImplementation(async (_url: string, init: any) => {
      const body: string = init?.body ?? ''
      const method = /<n0:(\w+)/.exec(body)?.[1] ?? ''
      if (method === 'getBoilerCount') return soapResponse('<out>1</out>')
      if (method.endsWith('Count')) return soapResponse('<out>0</out>')
      if (method === 'getBoilerItem') { itemBody = body; return soapResponse('<return><order>0</order></return>') }
      return soapResponse('<out>0</out>')
    })
    const p = new LocalProvider('user', 'pass')
    p.session = { code: 'c', ls: '1.2.3.4', home: '10.0.0.9', dong: '1', ho: '2', mac: '', ssl: false, raw: {} }
    await p.listDevices()
    expect(itemBody).toContain('<order i:type="int">0</order>')
    expect(itemBody).not.toContain('<dev ')
    expect(itemBody).not.toContain('<in ')
  })
})

describe('LocalProvider.sendCommand', () => {
  beforeEach(() => mockFetch.mockReset())

  it('setLight does a read-modify-write with string enums (order + func + power)', async () => {
    mockFetch.mockImplementation(async (_url: string, init: any) => {
      const body: string = init?.body ?? ''
      const method = /<n0:(\w+)/.exec(body)?.[1] ?? ''
      if (method === 'getLightItem') {
        return soapResponse(
          '<return xsi:type="ns:light"><dev>light</dev><order>3</order>' +
          '<lightZoneName>거실</lightZoneName><lightPower>lightPower-Off</lightPower>' +
          '<func>f-lightPower</func></return>'
        )
      }
      return soapResponse('<out>1</out>')
    })
    const p = new LocalProvider('user', 'pass')
    p.session = { code: 'c', ls: '1.2.3.4', home: '10.0.0.9', dong: '1', ho: '2', mac: '', ssl: false, raw: {} }

    await p.sendCommand({
      rootUuid: 'Light:3',
      rootDevice: 'switch',
      nickname: '거실 조명',
      subDevice: [{ subUuid: '7', sort: 'switchBinary', value: 'on' }]
    })

    const setBody: string = mockFetch.mock.calls.at(-1)![1].body
    expect(setBody).toContain('<n0:setLight')
    expect(setBody).toContain('<order i:type="int">3</order>')
    expect(setBody).toContain('<func i:type="string">f-lightPower</func>')
    expect(setBody).toContain('lightPower-On')
  })

  it('refuses to open a gas valve (safety) without any SOAP call', async () => {
    mockFetch.mockResolvedValue(soapResponse('<out>1</out>'))
    const p = new LocalProvider('user', 'pass')
    p.session = { code: 'c', ls: '1.2.3.4', home: '10.0.0.9', dong: '1', ho: '2', mac: '', ssl: false, raw: {} }

    await expect(
      p.sendCommand({
        rootUuid: 'GasValve:0',
        rootDevice: 'lock',
        nickname: '가스밸브 01',
        subDevice: [{ subUuid: '0', sort: 'gasLock', value: 'open' }]
      })
    ).rejects.toThrow(/안전|열기/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('setBoiler round-trips the full struct, overriding power + func', async () => {
    mockFetch.mockImplementation(async (_url: string, init: any) => {
      const body: string = init?.body ?? ''
      const method = /<n0:(\w+)/.exec(body)?.[1] ?? ''
      if (method === 'getBoilerItem') {
        return soapResponse(
          '<return xsi:type="ns:boiler"><dev>boiler</dev><proto>protoCommax</proto>' +
          '<intf>intfRS485</intf><order>0</order><boilerZoneName>거실</boilerZoneName>' +
          '<boilerRequestedTemperature>22</boilerRequestedTemperature>' +
          '<boilerCurrentTemperature>21</boilerCurrentTemperature><model>model-boiler-Rinnai</model>' +
          '<boilerPower>boilerPower-Off</boilerPower><func>f-boilerPower</func></return>'
        )
      }
      return soapResponse('<out>1</out>')
    })
    const p = new LocalProvider('user', 'pass')
    p.session = { code: 'c', ls: '1.2.3.4', home: '10.0.0.9', dong: '1', ho: '2', mac: '', ssl: false, raw: {} }

    await p.sendCommand({
      rootUuid: 'Boiler:0',
      rootDevice: 'thermostat',
      nickname: '보일러',
      subDevice: [{ subUuid: 'Boiler:0', sort: 'thermostatSetpoint', value: '24' }]
    })

    const setBody: string = mockFetch.mock.calls.at(-1)![1].body
    expect(setBody).toContain('<n0:setBoiler')
    expect(setBody).toContain('<order i:type="int">0</order>')
    expect(setBody).toContain('<boilerRequestedTemperature i:type="int">24</boilerRequestedTemperature>')
    expect(setBody).toContain('<func i:type="string">f-boilerRequestedTemperature</func>')
    expect(setBody).toContain('<boilerZoneName i:type="string">거실</boilerZoneName>')
  })
})

describe('LocalProvider relay transport (urn:cds forward proxy)', () => {
  beforeEach(() => mockFetch.mockReset())

  function chunked(payload: string) {
    const hex = Buffer.byteLength(payload, 'utf8').toString(16)
    return (
      'HTTP/1.1 200 OK\r\nContent-Type: text/xml\r\nTransfer-Encoding: chunked\r\n' +
      `Connection: close\r\n\r\n${hex}\r\n${payload}\r\n0\r\n\r\n`
    )
  }

  it('sends an absolute-URI request through ls:30128 with proxy auth, and dechunks the reply', async () => {
    const firstLines: string[] = []

    const server = net.createServer(sock => {
      const bufs: Buffer[] = []
      sock.on('data', d => {
        bufs.push(d)
        const raw = Buffer.concat(bufs).toString('utf8')
        const sep = raw.indexOf('\r\n\r\n')
        if (sep < 0) return
        firstLines.push(raw.split('\r\n')[0])
        const method = /<n0:(\w+)/.exec(raw.slice(sep + 4))?.[1] ?? ''
        const inner =
          method === 'getLightCount'
            ? '<ns:getLightCountResponse><out>1</out></ns:getLightCountResponse>'
            : method === 'getLightItem'
              ? '<ns:getLightItemResponse><return xsi:type="ns:light"><dev>light</dev>' +
                '<order>0</order><lightZoneName>거실</lightZoneName>' +
                '<lightPower>lightPower-On</lightPower></return></ns:getLightItemResponse>'
              : '<out>0</out>'
        const body =
          '<SOAP-ENV:Envelope xmlns:ns="urn:cds"><SOAP-ENV:Body>' + inner + '</SOAP-ENV:Body></SOAP-ENV:Envelope>'
        sock.end(chunked(body))
        bufs.length = 0
      })
    })

    await new Promise<void>((res, rej) => {
      server.once('error', rej)
      // The relay proxy port is fixed (30128) in the provider; bind it on loopback.
      server.listen(30128, '127.0.0.1', res)
    })

    try {
      const p = new LocalProvider('user', 'pass', { transport: 'relay' })
      // ls points at our loopback proxy; home is the (would-be) in-home target.
      p.session = { code: 'c', ls: '127.0.0.1', home: '10.0.0.9', dong: '1', ho: '2', mac: '', ssl: false, raw: {} }

      const devices = await p.listDevices()

      expect(firstLines[0]).toBe('POST http://10.0.0.9:29700 HTTP/1.1')
      expect(devices).toHaveLength(1)
      expect(devices[0]).toMatchObject({ rootUuid: 'Light:0', nickname: '거실' })
    } finally {
      await new Promise<void>(res => server.close(() => res()))
    }
  })

  it('rejects when the proxy returns 407', async () => {
    const server = net.createServer(sock => {
      sock.on('data', () => sock.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n'))
    })
    await new Promise<void>((res, rej) => {
      server.once('error', rej)
      server.listen(30128, '127.0.0.1', res)
    })
    try {
      const p = new LocalProvider('user', 'pass', { transport: 'relay' })
      p.session = { code: 'c', ls: '127.0.0.1', home: '10.0.0.9', dong: '1', ho: '2', mac: '', ssl: false, raw: {} }
      // sendCommand surfaces soapCall errors directly (listDevices swallows them per type).
      await expect(
        p.sendCommand({
          rootUuid: 'Light:0',
          rootDevice: 'switch',
          nickname: '거실 조명',
          subDevice: [{ subUuid: '7', sort: 'switchBinary', value: 'on' }]
        })
      ).rejects.toThrow(/407/)
    } finally {
      await new Promise<void>(res => server.close(() => res()))
    }
  })
})
