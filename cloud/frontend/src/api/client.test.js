import { describe, it, expect, vi, beforeEach } from 'vitest'
import { realApi as api } from './client.js'

beforeEach(() => {
  global.fetch = vi.fn(() =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) }))
})

describe('api.getLatest', () => {
  it('GETs the latest path', async () => {
    await api.getLatest('APU-1')
    expect(global.fetch).toHaveBeenCalled()
    const url = global.fetch.mock.calls[0][0]
    expect(url).toContain('/fleet/units/APU-1/latest')
  })
})

describe('api.sendCommand', () => {
  it('POSTs the command with body', async () => {
    await api.sendCommand('APU-1', { heater: { on: 1 } })
    const [url, opts] = global.fetch.mock.calls[0]
    expect(url).toContain('/fleet/units/APU-1/command')
    expect(opts.method).toBe('POST')
    expect(JSON.parse(opts.body)).toEqual({ heater: { on: 1 } })
  })
})

describe('password reset calls', () => {
  it('forgotPassword POSTs the email', async () => {
    await api.forgotPassword('a@b.co')
    const [url, opts] = global.fetch.mock.calls[0]
    expect(url).toMatch(/\/auth\/forgot-password$/)
    expect(opts.method).toBe('POST')
    expect(JSON.parse(opts.body)).toEqual({ email: 'a@b.co' })
  })

  it('resetPassword POSTs email, code and new password', async () => {
    await api.resetPassword({ email: 'a@b.co', code: '123456', password: 'Abcdefgh123!' })
    const [url, opts] = global.fetch.mock.calls[0]
    expect(url).toMatch(/\/auth\/reset-password$/)
    expect(JSON.parse(opts.body)).toEqual({ email: 'a@b.co', code: '123456', password: 'Abcdefgh123!' })
  })

  it('setUserPassword POSTs to the user, email encoded in the path', async () => {
    await api.setUserPassword('a+x@b.co', 'Abcdefgh123!')
    const [url, opts] = global.fetch.mock.calls[0]
    expect(url).toMatch(/\/fleet\/users\/a%2Bx%40b\.co\/password$/)
    expect(opts.method).toBe('POST')
    expect(JSON.parse(opts.body)).toEqual({ password: 'Abcdefgh123!' })
  })
})

describe('fleet calls', () => {
  const sent = () => {
    const [url, opts] = global.fetch.mock.calls[0]
    return { url, method: opts.method || 'GET', body: opts.body }
  }

  it('listFleets GETs the fleets', async () => {
    await api.listFleets()
    expect(sent().url).toMatch(/\/fleet\/fleets$/)
    expect(sent().method).toBe('GET')
  })

  it('createFleet POSTs the id and name', async () => {
    await api.createFleet({ fleet_id: 'FLEET-003', name: 'Third' })
    expect(sent().url).toMatch(/\/fleet\/fleets$/)
    expect(sent().method).toBe('POST')
    expect(JSON.parse(sent().body)).toEqual({ fleet_id: 'FLEET-003', name: 'Third' })
  })

  it('setUnitFleet PUTs the fleet, unit encoded in the path', async () => {
    await api.setUnitFleet('A/1', 'FLEET-001')
    expect(sent().url).toMatch(/\/fleet\/units\/A%2F1\/fleet$/)
    expect(sent().method).toBe('PUT')
    expect(JSON.parse(sent().body)).toEqual({ fleet_id: 'FLEET-001' })
  })

  it('setUnitFleet with null sends an explicit null', async () => {
    await api.setUnitFleet('A1', null)
    expect(sent().body).toBe('{"fleet_id":null}')
  })

  it('createUser sends the access fields and leaves out undefined ones', async () => {
    await api.createUser({ email: 'a@b.co', password: 'p', role: 'eu', fleet_id: 'F-1', units: ['A1'] })
    expect(JSON.parse(sent().body)).toEqual({ email: 'a@b.co', password: 'p', role: 'eu', fleet_id: 'F-1', units: ['A1'] })
    global.fetch.mockClear()
    await api.createUser({ email: 'a@b.co', password: 'p', role: 'admin', fleet_id: undefined, units: undefined })
    expect(JSON.parse(sent().body)).toEqual({ email: 'a@b.co', password: 'p', role: 'admin' })
  })

  it('updateUser leaves out undefined fields and keeps null', async () => {
    await api.updateUser('a@b.co', { role: undefined, fleet_id: null, units: [] })
    expect(sent().method).toBe('PATCH')
    expect(JSON.parse(sent().body)).toEqual({ fleet_id: null, units: [] })
  })
})

describe('API errors', () => {
  it("carry the server's message and status", async () => {
    global.fetch = vi.fn(() => Promise.resolve(
      { ok: false, status: 409, json: () => Promise.resolve({ error: 'Fleet already exists' }) }))
    await expect(api.createFleet({ fleet_id: 'F-1', name: 'x' }))
      .rejects.toMatchObject({ message: 'Fleet already exists', status: 409 })
  })

  it('without a JSON body name the status', async () => {
    global.fetch = vi.fn(() => Promise.resolve(
      { ok: false, status: 502, json: () => Promise.reject(new Error('not json')) }))
    await expect(api.listFleets()).rejects.toMatchObject({ message: 'HTTP 502', status: 502 })
  })
})
