import { mockApi } from './mock.js'

const BASE = import.meta.env.VITE_API_URL || 'https://tphro82ot9.execute-api.us-east-1.amazonaws.com'

// The signed-in session: { token, refreshToken, refreshing }. Signing in and
// signing out replace the object. A request keeps the one it started in, and
// once that is no longer this one it may neither act nor return an answer.
// `refreshing` is the token refresh in progress, shared by the session's
// requests.
let _session = {}
let _onRefresh = null

// AuthContext listens so a refreshed token's role reaches the UI without a
// fresh sign-in (sessions saved before eco_real_role existed, role changes).
export function onTokenRefresh(fn) {
  _onRefresh = fn
}

// With a refresh token this starts a new session; without, the current one
// gets another token.
export function setTokens(token, refreshToken) {
  if (refreshToken) {
    _session = { token, refreshToken }
    localStorage.setItem('eco_rt', refreshToken)
  } else {
    _session.token = token
  }
}

export function loadRefreshToken() {
  _session.refreshToken = localStorage.getItem('eco_rt')
  return _session.refreshToken
}

export function clearTokens() {
  _session = {}
  localStorage.removeItem('eco_rt')
  localStorage.removeItem('eco_user')
}

// How long a request may take in all: its token refresh and reading the answer
// included.
export const REQUEST_LIMIT_MS = 20000

const NO_ANSWER = 'No answer from the server.'
const TOO_LONG = 'The server took too long to answer.'
const OFFLINE = "You're offline. Check your internet connection and try again."
const NOT_RENEWED = "Couldn't renew your sign-in. Check your connection and try again."
const SESSION_CHANGED = 'The sign-in changed before the server answered.'
const MAYBE_SENT = 'It may or may not have been sent. Check before trying again.'

const offline = () => navigator.onLine === false

// Runs `request(signal)` for at most the limit, then cancels it and rejects.
async function withLimit(request) {
  const ctl = new AbortController()
  let timer
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(TOO_LONG), { timedOut: true }))
      ctl.abort()
    }, REQUEST_LIMIT_MS)
  })
  try {
    return await Promise.race([request(ctl.signal), late])
  } finally {
    clearTimeout(timer)
  }
}

// Called after every wait, before acting on what it brought: throws once the
// request has been given up or its session is over.
function checkCurrent(session, signal) {
  if (signal.aborted) throw new Error('Given up')
  if (session !== _session) throw new Error(SESSION_CHANGED)
}

// Gives the session a new token. The refresh has its own limit, so a request
// that gives up doesn't end it for the others.
function renew(session) {
  if (!session.refreshing) {
    session.refreshing = withLimit((signal) => refresh(session, signal))
      .finally(() => { session.refreshing = null })
  }
  return session.refreshing
}

// Only the endpoint's 401, or having no refresh token, ends the session.
async function refresh(session, signal) {
  if (!session.refreshToken) expire()
  const res = await fetch(`${BASE}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: session.refreshToken }),
    signal,
  })
  checkCurrent(session, signal)
  if (res.status === 401) expire()
  if (!res.ok) throw new Error(NOT_RENEWED)
  const { token } = await res.json()
  checkCurrent(session, signal)
  if (!token) throw new Error(NOT_RENEWED)
  session.token = token
  if (_onRefresh) _onRefresh(token)
}

function expire() {
  clearTokens()
  window.location.replace('/login')
  throw Object.assign(new Error('Session expired'), { expired: true })
}

// Sends `call` once. `call.unsure` is whether the change may have been made
// without an answer to say so.
async function send(call, signal) {
  const { path, options, session } = call
  const headers = { 'Content-Type': 'application/json', ...options.headers }
  if (session.token) headers['Authorization'] = `Bearer ${session.token}`

  const wasOffline = offline()
  call.unsure = call.write
  let res
  try {
    res = await fetch(`${BASE}${path}`, { ...options, headers, signal })
  } catch (e) {
    if (!wasOffline) throw e
    call.unsure = false
    throw new Error(OFFLINE)
  }
  if (res.status >= 400 && res.status < 500) call.unsure = false   // refused
  checkCurrent(session, signal)
  return res
}

async function request(call, signal) {
  let res = await send(call, signal)

  // A 401 from /auth/ is about what was typed, not about the session.
  if (res.status === 401 && !call.auth) {
    try {
      await renew(call.session)
    } catch (e) {
      throw e.expired || e.timedOut ? e : new Error(NOT_RENEWED)
    }
    checkCurrent(call.session, signal)
    res = await send(call, signal)
  }

  // The server's message and status, so a page can show them. A write that
  // failed with 500 or more may have been made before it failed.
  if (!res.ok) {
    call.status = res.status
    const data = await res.json().catch(() => null)
    throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { serverText: data?.error })
  }

  return res.json()
}

const asSentence = (text) => (/[.!?]$/.test(text) ? text : `${text}.`)

// The error to show for `e`, which ended `call`: with the `status` of a failed
// answer, and `unsure` if a change was sent and may have been made.
function explain(e, call) {
  if (e.expired) return e
  const { status, unsure } = call
  let message = e.message
  if (e.timedOut) message = unsure ? NO_ANSWER : TOO_LONG
  else if (call.session !== _session) message = SESSION_CHANGED
  else if (unsure && e.serverText) message = asSentence(e.serverText)
  else if (unsure) message = offline() && !status ? "You're offline." : NO_ANSWER
  else if (offline() && !status) message = OFFLINE
  if (unsure) message += ` ${MAYBE_SENT}`
  return Object.assign(new Error(message, { cause: e }), status && { status }, unsure && { unsure })
}

export async function apiFetch(path, options = {}) {
  // Signing in and password resets (/auth/) change no unit, so they don't count
  // as writes.
  const auth = path.startsWith('/auth/')
  const write = (options.method || 'GET') !== 'GET' && !auth
  const call = { path, options, auth, write, session: _session, unsure: false }
  try {
    const data = await withLimit((signal) => request(call, signal))
    if (call.session !== _session) throw new Error(SESSION_CHANGED)
    return data
  } catch (e) {
    throw explain(e, call)
  }
}

export const realApi = {
  login: (email, password) =>
    apiFetch('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),

  // Forgot password: Cognito emails a code, then the code sets a new password.
  forgotPassword: (email) =>
    apiFetch('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),
  resetPassword: ({ email, code, password }) =>
    apiFetch('/auth/reset-password', { method: 'POST', body: JSON.stringify({ email, code, password }) }),

  listUnits: () => apiFetch('/fleet/units'),

  getTelemetry: (unit, params = {}) => {
    const qs = new URLSearchParams(params).toString()
    return apiFetch(`/fleet/units/${encodeURIComponent(unit)}/telemetry${qs ? '?' + qs : ''}`)
  },

  getLatest: (unit) => apiFetch(`/fleet/units/${encodeURIComponent(unit)}/latest`),

  getReleases: () => apiFetch('/fleet/releases'),

  sendCommand: (unit, body) =>
    apiFetch(`/fleet/units/${encodeURIComponent(unit)}/command`, {
      method: 'POST', body: JSON.stringify(body),
    }),

  getFaults: (unit, params = {}) => {
    const qs = new URLSearchParams(params).toString()
    return apiFetch(`/fleet/units/${encodeURIComponent(unit)}/faults${qs ? '?' + qs : ''}`)
  },

  getShadow: (unit) => apiFetch(`/fleet/shadow?unit=${encodeURIComponent(unit)}`),

  setConfig: (unit, config) =>
    apiFetch('/fleet/config', { method: 'POST', body: JSON.stringify({ unit, config }) }),

  getMaintenance: (unit, params = {}) => {
    const qs = new URLSearchParams(params).toString()
    return apiFetch(`/fleet/units/${encodeURIComponent(unit)}/maintenance${qs ? '?' + qs : ''}`)
  },

  addMaintenance: (record) =>
    apiFetch('/fleet/maintenance', { method: 'POST', body: JSON.stringify(record) }),

  listFleets: () => apiFetch('/fleet/fleets'),

  createFleet: ({ fleet_id, name }) =>
    apiFetch('/fleet/fleets', { method: 'POST', body: JSON.stringify({ fleet_id, name }) }),

  // fleetId null unassigns the unit.
  setUnitFleet: (unit, fleetId) =>
    apiFetch(`/fleet/units/${encodeURIComponent(unit)}/fleet`, {
      method: 'PUT', body: JSON.stringify({ fleet_id: fleetId }),
    }),

  listUsers: () => apiFetch('/fleet/users'),

  createUser: (user) =>
    apiFetch('/fleet/users', { method: 'POST', body: JSON.stringify(user) }),

  deleteUser: (email) =>
    apiFetch(`/fleet/users/${encodeURIComponent(email)}`, { method: 'DELETE' }),

  updateUser: (email, patch) =>
    apiFetch(`/fleet/users/${encodeURIComponent(email)}`, { method: 'PATCH', body: JSON.stringify(patch) }),

  setUserPassword: (email, password) =>
    apiFetch(`/fleet/users/${encodeURIComponent(email)}/password`, { method: 'POST', body: JSON.stringify({ password }) }),

  getReports: (params = {}) => {
    const qs = new URLSearchParams(params).toString()
    return apiFetch(`/fleet/reports${qs ? '?' + qs : ''}`)
  },

  getLocations: () => apiFetch('/fleet/locations'),

  setLocation: (unit, { lat, lon, label }) =>
    apiFetch(`/fleet/units/${encodeURIComponent(unit)}/location`, {
      method: 'PATCH', body: JSON.stringify({ lat, lon, label }),
    }),

  clearLocation: (unit) =>
    apiFetch(`/fleet/units/${encodeURIComponent(unit)}/location`, { method: 'DELETE' }),

  // The signed-in person's own email-alerts preference.
  getMyAlerts: () => apiFetch('/fleet/me/alerts'),
  setMyAlerts: (on) =>
    apiFetch('/fleet/me/alerts', { method: 'PUT', body: JSON.stringify({ email_alerts: on }) }),
}

// Dev-only: VITE_MOCK=on selects an in-memory mock so the UI renders without a
// backend. In production VITE_MOCK is undefined, so the real API is used.
export const api = import.meta.env.VITE_MOCK === 'on' ? mockApi : realApi
