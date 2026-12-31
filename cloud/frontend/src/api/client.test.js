import { describe, it, expect, vi, beforeEach } from 'vitest'
import { realApi as api, setTokens, clearTokens, loadRefreshToken, onTokenRefresh } from './client.js'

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
  const UNKNOWN = 'No answer from the server. It may or may not have been sent. Check before trying again.'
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

  it.each([200, 500])('covers an answer (%i) whose body never ends', async (code) => {
    global.fetch = vi.fn(() => Promise.resolve({ ok: code < 400, status: code, json: never }))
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
    expect(o.error.message).toBe('The server took too long to answer.')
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
    expect(second.error.message).toBe('The server took too long to answer.')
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
      .toThrow("You're offline. It may or may not have been sent. Check before trying again.")
  })

  it('a read that fails while online keeps its own message', async () => {
    global.fetch = vi.fn(failed)
    await expect(api.getLatest('A')).rejects.toThrow('Failed to fetch')
  })
})

const answer = (status, body) => ({ ok: status < 400, status, json: () => Promise.resolve(body) })
const unreadable = (status) => ({ ok: status < 400, status, json: () => Promise.reject(new SyntaxError('not json')) })
const UNSURE = 'No answer from the server. It may or may not have been sent. Check before trying again.'
const RENEW = "Couldn't renew your sign-in. Check your connection and try again."
const lost = () => Promise.reject(new TypeError('Failed to fetch'))
const failure = (p) => p.then(() => { throw new Error('was answered') }, (e) => e)
const flush = () => new Promise((r) => { setTimeout(r, 0) })

describe('a write whose outcome is unknown', () => {
  beforeEach(() => { clearTokens(); return () => { vi.restoreAllMocks(); clearTokens() } })

  it('says so when the connection is lost, though the browser is online', async () => {
    global.fetch = vi.fn(lost)
    expect(await failure(api.sendCommand('A', {}))).toMatchObject({ message: UNSURE, unsure: true })
  })

  it.each([500, 501, 502, 503, 504, 599])("says so on %i, with the server's text when there is any, and keeps the status", async (status) => {
    const MAYBE = 'It may or may not have been sent. Check before trying again.'
    for (const [res, message] of [
      [answer(status, { error: 'boom' }), `boom. ${MAYBE}`],
      [answer(status, { error: 'It broke.' }), `It broke. ${MAYBE}`],
      [answer(status, { message: 'Internal Server Error' }), UNSURE],
      [unreadable(status), UNSURE],
    ]) {
      global.fetch = vi.fn(async () => res)
      expect(await failure(api.sendCommand('A', {}))).toMatchObject({ message, status, unsure: true })
    }
  })

  it('keeps the status when the body never ends', async () => {
    vi.useFakeTimers()
    global.fetch = vi.fn(async () => ({ ok: false, status: 503, json: () => new Promise(() => {}) }))
    const error = failure(api.sendCommand('A', {}))
    await vi.advanceTimersByTimeAsync(20000)
    vi.useRealTimers()
    expect(await error).toMatchObject({ message: UNSURE, status: 503, unsure: true })
  })

  it('says so when a success cannot be read', async () => {
    global.fetch = vi.fn(async () => unreadable(200))
    expect((await failure(api.sendCommand('A', {}))).message).toBe(UNSURE)
  })

  it.each([400, 404, 409])('is not one the server refused with %i', async (status) => {
    global.fetch = vi.fn(async () => answer(status, { error: 'boom' }))
    expect(await failure(api.sendCommand('A', {}))).toMatchObject({ message: 'boom', status })
    expect((await failure(api.sendCommand('A', {}))).unsure).toBeFalsy()
  })

  it('is not one that began offline, even if the browser is back when it fails', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    global.fetch = vi.fn(() => { online.mockReturnValue(true); return lost() })
    const e = await failure(api.sendCommand('A', {}))
    expect(e.message).toBe("You're offline. Check your internet connection and try again.")
    expect(e.unsure).toBeFalsy()
  })

  it('is not a read or an /auth/ call', async () => {
    global.fetch = vi.fn(async () => answer(503, { error: 'busy' }))
    for (const e of [await failure(api.getLatest('A')), await failure(api.login('a@b.co', 'p'))]) {
      expect(e).toMatchObject({ message: 'busy', status: 503 })
      expect(e.unsure).toBeFalsy()
    }
    global.fetch = vi.fn(lost)
    expect((await failure(api.login('a@b.co', 'p'))).message).toBe('Failed to fetch')
  })
})

describe('sessions', () => {
  let replace, listener, held
  const calls = (end) => global.fetch.mock.calls.filter(([url]) => url.endsWith(end))
  const bearer = ([, opts]) => opts.headers.Authorization
  // Answers what `routes` names; a route may hold its answer in `held`.
  const serve = (routes) => {
    global.fetch = vi.fn((url, opts) => {
      const key = Object.keys(routes).find((end) => url.endsWith(end))
      return Promise.resolve(routes[key](opts))
    })
  }
  const hold = (name) => () => new Promise((r) => { held[name] = r })
  const byToken = (token) => (opts) => (bearer([0, opts]) === `Bearer ${token}` ? answer(200, { ok: 1 }) : answer(401, { error: 'Invalid or expired token' }))

  beforeEach(() => {
    clearTokens()
    held = {}
    replace = vi.fn()
    listener = vi.fn()
    vi.stubGlobal('location', { replace })
    onTokenRefresh(listener)
    return () => { onTokenRefresh(null); vi.unstubAllGlobals(); vi.restoreAllMocks(); clearTokens() }
  })

  const signInB = () => {
    clearTokens()
    setTokens('B1', 'rtB')
    localStorage.setItem('eco_user', 'B')
  }
  const expectB = async () => {
    expect(listener).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    expect(localStorage.getItem('eco_rt')).toBe('rtB')
    expect(localStorage.getItem('eco_user')).toBe('B')
    serve({ '/latest': byToken('B1') })
    await api.getLatest('A')
    expect(bearer(global.fetch.mock.calls[0])).toBe('Bearer B1')
    expect(global.fetch).toHaveBeenCalledTimes(1)
  }

  // A's command, waiting for A's refresh. `ready` resolves once it has failed,
  // with its `error`.
  const started = async () => {
    setTokens('A1', 'rtA')
    serve({ '/auth/refresh': hold('refresh'), '/command': () => answer(401, {}) })
    const a = {}
    a.ready = failure(api.sendCommand('A', { apu_command: 'climate' })).then((e) => { a.error = e })
    await flush()
    expect(calls('/auth/refresh')).toHaveLength(1)
    return a
  }

  it.each([
    ['a logout and a sign-in', signInB],
    ['a sign-in over the open session', () => { setTokens('B1', 'rtB'); localStorage.setItem('eco_user', 'B') }],
  ])("a refresh that ends after %s changes nothing, and the waiting command isn't sent", async (_name, change) => {
    const a = await started()
    change()
    held.refresh(answer(200, { token: 'A2' }))
    await a.ready
    expect(a.error).toBeInstanceOf(Error)
    expect(a.error.message).not.toMatch(/may or may not/)
    expect(calls('/command')).toHaveLength(1)
    await expectB()
  })

  it('a refresh whose body is read after the next sign-in changes nothing', async () => {
    const a = await started()
    let body
    held.refresh({ ok: true, status: 200, json: () => new Promise((r) => { body = r }) })
    await flush()
    signInB()
    body({ token: 'A2' })
    await a.ready
    expect(calls('/command')).toHaveLength(1)
    await expectB()
  })

  it.each([401, 500])('a refresh answered %i after the next sign-in leaves it alone', async (status) => {
    const a = await started()
    signInB()
    held.refresh(answer(status, {}))
    await a.ready
    expect(calls('/command')).toHaveLength(1)
    await expectB()
  })

  it("a command's 401 after the next sign-in is not refreshed or sent again", async () => {
    setTokens('A1', 'rtA')
    serve({ '/command': hold('command'), '/auth/refresh': () => answer(200, { token: 'B2' }) })
    const error = failure(api.sendCommand('A', { apu_command: 'climate' }))
    signInB()
    held.command(answer(401, {}))
    expect((await error).message).not.toMatch(/may or may not/)
    expect(global.fetch).toHaveBeenCalledTimes(1)
    await expectB()
  })

  it('an answer after the next sign-in is rejected', async () => {
    setTokens('A1', 'rtA')
    serve({ '/latest': hold('read'), '/command': hold('command') })
    const read = failure(api.getLatest('A'))
    const write = failure(api.sendCommand('A', {}))
    signInB()
    held.read(answer(200, { secret: 'A' }))
    held.command(answer(200, {}))
    expect((await read).message).toBe('The sign-in changed before the server answered.')
    expect((await write).message).toBe('The sign-in changed before the server answered. It may or may not have been sent. Check before trying again.')
    await expectB()
  })

  it('an answer whose body is read after the next sign-in is rejected', async () => {
    setTokens('A1', 'rtA')
    let body
    serve({ '/latest': () => ({ ok: true, status: 200, json: () => new Promise((r) => { body = r }) }) })
    const read = failure(api.getLatest('A'))
    await flush()
    signInB()
    body({ secret: 'A' })
    expect((await read).message).toBe('The sign-in changed before the server answered.')
  })

  it("the second try's answer after the next sign-in is rejected", async () => {
    setTokens('A1', 'rtA')
    serve({
      '/auth/refresh': () => answer(200, { token: 'A2' }),
      '/latest': (opts) => (bearer([0, opts]) === 'Bearer A2' ? hold('second')() : answer(401, {})),
    })
    const read = failure(api.getLatest('A'))
    await flush()
    signInB()
    listener.mockClear()   // A's refresh was in A's session
    held.second(answer(401, {}))
    expect((await read).message).toBe('The sign-in changed before the server answered.')
    expect(calls('/auth/refresh')).toHaveLength(1)
    await expectB()
  })

  it("the next session's refresh is its own while the last one's still runs", async () => {
    const a = await started()
    const endA = held.refresh
    signInB()
    serve({ '/auth/refresh': hold('refresh'), '/latest': byToken('B2') })
    const b = api.getLatest('A')
    await flush()
    endA(answer(200, { token: 'A2' }))
    await a.ready
    held.refresh(answer(200, { token: 'B2' }))
    expect(await b).toEqual({ ok: 1 })
    expect(JSON.parse(calls('/auth/refresh')[0][1].body)).toEqual({ refresh_token: 'rtB' })
    expect(listener.mock.calls).toEqual([['B2']])
  })

  it.each([[200, { token: 'A2' }], [401, {}]])('after a logout, a refresh answered %i does nothing', async (status, body) => {
    const a = await started()
    clearTokens()
    localStorage.setItem('eco_user', 'kept')
    held.refresh(answer(status, body))
    await a.ready
    expect(a.error).toBeInstanceOf(Error)
    expect(calls('/command')).toHaveLength(1)
    expect(listener).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    expect(localStorage.getItem('eco_rt')).toBeNull()
    expect(localStorage.getItem('eco_user')).toBe('kept')
    serve({ '/latest': () => answer(200, {}) })
    await api.getLatest('A')
    expect(bearer(global.fetch.mock.calls[0])).toBeUndefined()
  })

  it("after a logout, a command's 401 does nothing", async () => {
    setTokens('A1', 'rtA')
    serve({ '/command': hold('command') })
    const error = failure(api.sendCommand('A', {}))
    clearTokens()
    held.command(answer(401, {}))
    await error
    expect(global.fetch).toHaveBeenCalledTimes(1)
    expect(replace).not.toHaveBeenCalled()
  })

  it('a stored refresh token starts the app: one refresh, then every request goes out', async () => {
    localStorage.setItem('eco_rt', 'stored')
    expect(loadRefreshToken()).toBe('stored')
    serve({ '/auth/refresh': () => answer(200, { token: 'T' }), '/latest': byToken('T'), '/units': byToken('T') })
    const both = [api.getLatest('A'), api.listUnits()]
    loadRefreshToken()   // the provider's effect may run again
    expect(await Promise.all(both)).toEqual([{ ok: 1 }, { ok: 1 }])
    expect(calls('/auth/refresh')).toHaveLength(1)
    expect(JSON.parse(calls('/auth/refresh')[0][1].body)).toEqual({ refresh_token: 'stored' })
    expect(listener.mock.calls).toEqual([['T']])
  })

  describe('signing out', () => {
    const kept = () => {
      expect(replace).not.toHaveBeenCalled()
      expect(localStorage.getItem('eco_rt')).toBe('rtA')
    }

    it.each([
      ['a lost connection', lost],
      ['a 500', () => answer(500, { error: 'Internal server error' })],
      ['a 503', () => answer(503, {})],
      ['a success that cannot be read', () => unreadable(200)],
      ['a success without a token', () => answer(200, {})],
    ])('is not caused by a refresh with %s, and the write was not sent', async (_name, refresh) => {
      setTokens('A1', 'rtA')
      serve({ '/auth/refresh': refresh, '/command': () => answer(401, {}) })
      const errors = await Promise.all([failure(api.sendCommand('A', {})), failure(api.sendCommand('A', {}))])
      expect(errors.map((e) => e.message)).toEqual([RENEW, RENEW])
      expect(errors.some((e) => e.unsure)).toBe(false)
      expect(calls('/command')).toHaveLength(2)
      expect(listener).not.toHaveBeenCalled()
      kept()
      serve({ '/auth/refresh': () => answer(200, { token: 'A2' }), '/latest': byToken('A2') })
      expect(await api.getLatest('A')).toEqual({ ok: 1 })
    })

    it('is not caused by going offline during the refresh', async () => {
      setTokens('A1', 'rtA')
      const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
      serve({ '/auth/refresh': () => { online.mockReturnValue(false); return lost() }, '/command': () => answer(401, {}) })
      expect((await failure(api.sendCommand('A', {}))).message)
        .toBe("You're offline. Check your internet connection and try again.")
      kept()
    })

    it.each([
      ['a lost connection', lost, { message: UNSURE }],
      ['a 503', () => answer(503, {}), { message: UNSURE, status: 503 }],
      ['a 409', () => answer(409, { error: 'taken' }), { message: 'taken', status: 409 }],
      ['a 401', () => answer(401, { error: 'Invalid or expired token' }), { message: 'Invalid or expired token', status: 401 }],
    ])('is not caused by a second try with %s', async (_name, second, expected) => {
      setTokens('A1', 'rtA')
      serve({
        '/auth/refresh': () => answer(200, { token: 'A2' }),
        '/command': (opts) => (bearer([0, opts]) === 'Bearer A2' ? second() : answer(401, {})),
      })
      expect(await failure(api.sendCommand('A', {}))).toMatchObject(expected)
      expect(calls('/auth/refresh')).toHaveLength(1)
      expect(calls('/command')).toHaveLength(2)
      kept()
    })

    it('happens once for requests that share a refused refresh', async () => {
      setTokens('A1', 'rtA')
      serve({ '/auth/refresh': () => answer(401, {}), '/latest': () => answer(401, {}), '/command': () => answer(401, {}) })
      const errors = await Promise.all([failure(api.getLatest('A')), failure(api.sendCommand('A', {}))])
      expect(errors.map((e) => e.message)).toEqual(['Session expired', 'Session expired'])
      expect(replace.mock.calls).toEqual([['/login']])
      expect(localStorage.getItem('eco_rt')).toBeNull()
    })

    it('happens on a 401 without a refresh token', async () => {
      setTokens('A1')
      localStorage.setItem('eco_user', 'A')
      serve({ '/latest': () => answer(401, {}) })
      expect((await failure(api.getLatest('A'))).message).toBe('Session expired')
      expect(replace.mock.calls).toEqual([['/login']])
      expect(localStorage.getItem('eco_user')).toBeNull()
      expect(global.fetch).toHaveBeenCalledTimes(1)
    })

    it.each([['signed in', 'rtA'], ['signed out', undefined]])('is not caused by a wrong password (%s)', async (_name, rt) => {
      if (rt) setTokens('A1', rt)
      serve({ '/auth/login': () => answer(401, { error: 'Invalid credentials' }) })
      expect(await failure(api.login('a@b.co', 'p'))).toMatchObject({ message: 'Invalid credentials', status: 401 })
      expect(global.fetch).toHaveBeenCalledTimes(1)
      expect(replace).not.toHaveBeenCalled()
      expect(localStorage.getItem('eco_rt')).toBe(rt ?? null)
    })
  })
})
