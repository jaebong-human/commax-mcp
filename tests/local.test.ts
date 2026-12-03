import { describe, it, expect, vi, beforeEach } from 'vitest'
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

  it('maps light count + item into the common device model', async () => {
    mockFetch.mockImplementation(async (_url: string, init: any) => {
      const body: string = init?.body ?? ''
      const method = /<n0:(\w+)/.exec(body)?.[1] ?? ''
      if (method.endsWith('Count')) {
        // one light, everything else zero
        if (method === 'getLightCount') return soapResponse('<ns:getLightCountResponse><Count>1</Count></ns:getLightCountResponse>')
        return soapResponse('<Count>0</Count>')
      }
      if (method === 'getLightItem') {
        // dev&proto&intf&order&dimmable&model&power&switchMode&zoneMain&zoneSub
        return soapResponse('<out>7&1&0&1&-1&M&1&4&거실&메인</out>')
      }
      return soapResponse('<out></out>')
    })

    const p = new LocalProvider('user', 'pass')
    p.session = { code: 'c', ls: '1.2.3.4', home: '10.0.0.9', dong: '1', ho: '2', mac: '', ssl: false, raw: {} }

    const devices = await p.listDevices()
    expect(devices).toHaveLength(1)
    expect(devices[0]).toMatchObject({
      rootUuid: 'Light:0',
      rootDevice: 'switch',
      nickname: '거실'
    })
    expect(devices[0].subDevice[0]).toMatchObject({ sort: 'switchBinary', value: 'on' })
  })
})

describe('LocalProvider.sendCommand', () => {
  beforeEach(() => mockFetch.mockReset())

  it('builds a setLight call with func=1 when turning on', async () => {
    mockFetch.mockResolvedValue(soapResponse('<ns:setLightResponse><out>1</out></ns:setLightResponse>'))
    const p = new LocalProvider('user', 'pass')
    p.session = { code: 'c', ls: '1.2.3.4', home: '10.0.0.9', dong: '1', ho: '2', mac: '', ssl: false, raw: {} }

    await p.sendCommand({
      rootUuid: 'Light:3',
      rootDevice: 'switch',
      nickname: '거실 조명',
      subDevice: [{ subUuid: '7', sort: 'switchBinary', value: 'on' }]
    })

    const body: string = mockFetch.mock.calls[0][1].body
    expect(body).toContain('<n0:setLight')
    expect(body).toContain('<dev i:type="int">3</dev>')
    expect(body).toContain('<func i:type="int">1</func>')
  })

  it('never opens a gas valve (func stays 0 / lock)', async () => {
    mockFetch.mockResolvedValue(soapResponse('<out>1</out>'))
    const p = new LocalProvider('user', 'pass')
    p.session = { code: 'c', ls: '1.2.3.4', home: '10.0.0.9', dong: '1', ho: '2', mac: '', ssl: false, raw: {} }

    await p.sendCommand({
      rootUuid: 'GasValve:0',
      rootDevice: 'lock',
      nickname: '가스밸브 01',
      subDevice: [{ subUuid: '0', sort: 'gasLock', value: 'open' }]
    })
    const body: string = mockFetch.mock.calls[0][1].body
    expect(body).toContain('<func i:type="int">0</func>')
  })
})
