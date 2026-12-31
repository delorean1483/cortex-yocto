import { describe, it, expect, vi, beforeEach } from 'vitest'
import { realApi as api, setTokens, clearTokens } from './client.js'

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

describe('the time limit', () => {
  const ok = (data) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) })
  const status = (code) => Promise.resolve({ ok: false, status: code, json: () => Promise.resolve({ error: 'Unauthorized' }) })
  const never = () => new Promise(() => {})
  const UNKNOWN = 'No answer from the server. It may or may not have been sent. Check the unit before trying again.'
  const outcome = (p) => { const o = {}; p.then((v) => { o.value = v }, (e) => { o.error = e }); return o }
  const urls = () => global.fetch.mock.calls.map(([url]) => url.replace(/^https?:\/\/[^/]+/, ''))
  let replace

  beforeEach(() => {
    vi.useFakeTimers()
    clearTokens()
    replace = vi.fn()
    vi.stubGlobal('location', { replace })
    return () => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); clearTokens() }
  })

  it('a read that gets no answer is an ordinary error after 20 seconds, and is cancelled', async () => {
    global.fetch = vi.fn(never)
    const o = outcome(api.getLatest('A'))
    await vi.advanceTimersByTimeAsync(19999)
    expect(o).toEqual({})
    await vi.advanceTimersByTimeAsync(1)
    expect(o.error.message).toBe('The server took too long to answer.')
    expect(o.error.status).toBeUndefined()
    expect(global.fetch.mock.calls[0][1].signal.aborted).toBe(true)
  })

  it('a write that gets no answer says it may have been sent', async () => {
    global.fetch = vi.fn(never)
    const o = outcome(api.sendCommand('A', { apu_command: 'stop' }))
    await vi.advanceTimersByTimeAsync(20000)
    expect(o.error.message).toBe(UNKNOWN)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('signing in names no unit', async () => {
    global.fetch = vi.fn(never)
    const o = outcome(api.login('a@b.co', 'p'))
    await vi.advanceTimersByTimeAsync(20000)
    expect(o.error.message).toBe('The server took too long to answer.')
  })

  it('covers an answer whose body never ends', async () => {
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, status: 200, json: never }))
    const o = outcome(api.sendCommand('A', {}))
    await vi.advanceTimersByTimeAsync(20000)
    expect(o.error.message).toBe(UNKNOWN)
  })

  it.each([
    ['answered', () => ok({})], ['refused', () => status(500)], ['failed', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('leaves no timer once %s', async (_name, answer) => {
    global.fetch = vi.fn(answer)
    await api.getLatest('A').catch(() => {})
    expect(vi.getTimerCount()).toBe(0)
  })

  it('a refresh that hangs ends the request, keeps the session, and nothing is sent afterwards', async () => {
    setTokens('old', 'rt')
    let refreshed
    global.fetch = vi.fn((url) => (url.endsWith('/auth/refresh') ? new Promise((r) => { refreshed = r }) : status(401)))
    const o = outcome(api.sendCommand('A', { apu_command: 'climate' }))
    await vi.advanceTimersByTimeAsync(20000)
    expect(o.error.message).toBe(UNKNOWN)
    refreshed({ ok: true, status: 200, json: () => Promise.resolve({ token: 'new' }) })
    await vi.advanceTimersByTimeAsync(20000)
    expect(urls()).toEqual(['/fleet/units/A/command', '/auth/refresh'])
    expect(replace).not.toHaveBeenCalled()
    expect(localStorage.getItem('eco_rt')).toBe('rt')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('is one limit for the request, its refresh and the second try', async () => {
    setTokens('old', 'rt')
    const later = (ms, answer) => new Promise((r) => { setTimeout(() => r(answer()), ms) })
    const answers = [() => later(9000, () => status(401)), () => later(9000, () => ok({ token: 'new' })), never]
    global.fetch = vi.fn(() => answers.shift()())
    const o = outcome(api.sendCommand('A', { apu_command: 'climate' }))
    await vi.advanceTimersByTimeAsync(19999)
    expect(global.fetch).toHaveBeenCalledTimes(3)
    expect(o).toEqual({})
    await vi.advanceTimersByTimeAsync(1)
    expect(o.error.message).toBe(UNKNOWN)
    await vi.advanceTimersByTimeAsync(0)
    expect(replace).not.toHaveBeenCalled()
  })

  it('a request that joins a refresh late still ends when that refresh does', async () => {
    setTokens('old', 'rt')
    global.fetch = vi.fn((url) => (url.endsWith('/auth/refresh') ? never() : status(401)))
    const first = outcome(api.getLatest('A'))
    await vi.advanceTimersByTimeAsync(15000)
    const second = outcome(api.sendCommand('A', {}))
    const third = outcome(api.getLatest('A'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(first.error.message).toBe('The server took too long to answer.')
    expect(second.error.message).toBe(UNKNOWN)
    expect(third.error.message).toBe('The server took too long to answer.')
    expect(replace).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  describe('an expired token', () => {
    const server = (refresh) => vi.fn((url, { headers }) => {
      if (url.endsWith('/auth/refresh')) return refresh()
      return headers.Authorization === 'Bearer new' ? ok({ url }) : status(401)
    })

    it('is refreshed once for requests that run together', async () => {
      setTokens('old', 'rt')
      global.fetch = server(() => ok({ token: 'new' }))
      await Promise.all([api.getLatest('A'), api.getShadow('A'), api.listUnits()])
      expect(urls().filter((u) => u === '/auth/refresh')).toHaveLength(1)
      expect(global.fetch).toHaveBeenCalledTimes(7)
    })

    it('is refreshed again the next time', async () => {
      setTokens('old', 'rt')
      global.fetch = server(() => ok({ token: 'new' }))
      await api.getLatest('A')
      setTokens('old')
      await api.getLatest('A')
      expect(urls().filter((u) => u === '/auth/refresh')).toHaveLength(2)
    })

    it('that cannot be refreshed ends the session', async () => {
      setTokens('old', 'rt')
      global.fetch = server(() => status(401))
      await expect(api.getLatest('A')).rejects.toThrow('Session expired')
      expect(replace).toHaveBeenCalledWith('/login')
      expect(localStorage.getItem('eco_rt')).toBeNull()
    })
  })
})

describe('without a network', () => {
  const failed = () => Promise.reject(new TypeError('Failed to fetch'))
  beforeEach(() => () => vi.restoreAllMocks())

  it('says the browser is offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    global.fetch = vi.fn(failed)
    await expect(api.sendCommand('A', {})).rejects.toThrow("You're offline. Check your internet connection and try again.")
    await expect(api.getLatest('A')).rejects.toThrow("You're offline. Check your internet connection and try again.")
  })

  it('a write cut off by going offline may have arrived', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    global.fetch = vi.fn(() => { online.mockReturnValue(false); return failed() })
    await expect(api.sendCommand('A', {})).rejects
      .toThrow("You're offline. It may or may not have been sent. Check the unit before trying again.")
  })

  it('a failure while online keeps its own message', async () => {
    global.fetch = vi.fn(failed)
    await expect(api.sendCommand('A', {})).rejects.toThrow('Failed to fetch')
  })
})
