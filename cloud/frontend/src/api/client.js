import { mockApi } from './mock.js'

const BASE = import.meta.env.VITE_API_URL || 'https://tphro82ot9.execute-api.us-east-1.amazonaws.com'

let _token = null
let _refreshToken = null
let _onRefresh = null

// AuthContext listens so a refreshed token's role reaches the UI without a
// fresh sign-in (sessions saved before eco_real_role existed, role changes).
export function onTokenRefresh(fn) {
  _onRefresh = fn
}

export function setTokens(token, refreshToken) {
  _token = token
  if (refreshToken) {
    _refreshToken = refreshToken
    _refreshing = null   // the last session's
    localStorage.setItem('eco_rt', refreshToken)
  }
}

export function loadRefreshToken() {
  _refreshToken = localStorage.getItem('eco_rt')
  return _refreshToken
}

export function clearTokens() {
  _token = null
  _refreshToken = null
  _refreshing = null
  localStorage.removeItem('eco_rt')
  localStorage.removeItem('eco_user')
}

// How long a request may take in all: its token refresh and reading the answer
// included.
export const REQUEST_LIMIT_MS = 20000

const TOO_LONG = 'The server took too long to answer.'
const MAYBE_SENT = 'It may or may not have been sent. Check the unit before trying again.'

const timeout = (message) => Object.assign(new Error(message), { timedOut: true })

// Runs `request(signal)` for at most the limit, then cancels it and rejects
// with `message`.
async function withLimit(message, request) {
  const ctl = new AbortController()
  let timer
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(timeout(message))
      ctl.abort()
    }, REQUEST_LIMIT_MS)
  })
  try {
    return await Promise.race([request(ctl.signal), late])
  } finally {
    clearTimeout(timer)
  }
}

// The refresh in progress, shared by every request that needs one. It has its
// own limit, so a request that gives up doesn't end it for the others.
let _refreshing = null

function tryRefresh() {
  if (!_refreshing) {
    const mine = withLimit(TOO_LONG, refresh).finally(() => {
      if (_refreshing === mine) _refreshing = null
    })
    _refreshing = mine
  }
  return _refreshing
}

async function refresh(signal) {
  if (!_refreshToken) throw new Error('no refresh token')
  const res = await fetch(`${BASE}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: _refreshToken }),
    signal,
  })
  if (!res.ok) throw new Error('refresh failed')
  const data = await res.json()
  _token = data.token
  if (_onRefresh) _onRefresh(data.token)
}

async function request(path, options, signal) {
  const headers = { 'Content-Type': 'application/json', ...options.headers }
  if (_token) headers['Authorization'] = `Bearer ${_token}`

  let res = await fetch(`${BASE}${path}`, { ...options, headers, signal })

  if (res.status === 401 && _refreshToken) {
    try {
      await tryRefresh()
      if (signal.aborted) throw new Error('Given up')   // while it waited: don't send it now
      headers['Authorization'] = `Bearer ${_token}`
      res = await fetch(`${BASE}${path}`, { ...options, headers, signal })
    } catch (e) {
      // Too slow is no verdict on the session.
      if (signal.aborted || e.timedOut) throw e
      clearTokens()
      window.location.replace('/login')
      throw new Error('Session expired')
    }
  }

  // The server's message and status, so a page can show them.
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status })
  }

  return res.json()
}

const offline = () => navigator.onLine === false

export async function apiFetch(path, options = {}) {
  // A change that gets no answer may still have been made. Signing in and
  // password resets (/auth) change no unit.
  const write = (options.method || 'GET') !== 'GET' && !path.startsWith('/auth/')
  const tooLong = write ? `No answer from the server. ${MAYBE_SENT}` : TOO_LONG
  const wasOffline = offline()
  try {
    return await withLimit(tooLong, (signal) => request(path, options, signal))
  } catch (e) {
    if (e.timedOut) throw timeout(tooLong)   // a shared refresh's error has its own text
    if (e.status || !offline()) throw e
    throw new Error(write && !wasOffline
      ? `You're offline. ${MAYBE_SENT}`
      : "You're offline. Check your internet connection and try again.")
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
