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
  localStorage.removeItem('eco_rt')
  localStorage.removeItem('eco_user')
}

async function tryRefresh() {
  if (!_refreshToken) throw new Error('no refresh token')
  const res = await fetch(`${BASE}/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: _refreshToken }),
  })
  if (!res.ok) throw new Error('refresh failed')
  const data = await res.json()
  _token = data.token
  if (_onRefresh) _onRefresh(data.token)
}

export async function apiFetch(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...options.headers }
  if (_token) headers['Authorization'] = `Bearer ${_token}`

  let res = await fetch(`${BASE}${path}`, { ...options, headers })

  if (res.status === 401 && _refreshToken) {
    try {
      await tryRefresh()
      headers['Authorization'] = `Bearer ${_token}`
      res = await fetch(`${BASE}${path}`, { ...options, headers })
    } catch {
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
