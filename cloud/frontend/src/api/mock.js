// Dev-only mock API — lets the full UI render locally without a backend.
// Enabled by VITE_MOCK=on (see .env.local). Never used in production builds
// (VITE_MOCK is undefined there, so client.js selects the real api).
// Fleets, unit assignment and users answer as cloud/CONTRACT.md section 5 says,
// for an admin; changes last until the page reloads.

import { passwordProblem } from './password.js'

const REAL_UNIT = 'APU-000123'
const DEMO_UNITS = ['APU-DEMO-01', 'APU-DEMO-02', 'APU-DEMO-03']
const STALE_UNITS = new Set(['APU-DEMO-02'])
// Reports, but its APU controller has stopped answering (shadow apu_link down).
const APU_SILENT_UNIT = 'APU-000124'
// In a fleet but has never reported.
const NEW_UNIT = 'APU-000125'
// Reports, but is in no fleet yet.
const UNASSIGNED_UNIT = 'APU-000126'
const REPORTING = [REAL_UNIT, APU_SILENT_UNIT, UNASSIGNED_UNIT]
const hasTelemetry = (unit) => REPORTING.includes(unit) || DEMO_UNITS.includes(unit)

function baseSnapshot(unit, over = {}) {
  return {
    unit, ts: Date.now(),
    cabin_temp_f: 96.1, ext_temp_f: 71.4, batt_v: 12.64, rpm: 0,
    oil_ok: true, ignition: false,
    mode: 'battery', mode_n: 2,
    engine_status: 'off', engine_status_n: 0,
    control_status: 'idle', control_status_n: 0,
    error: 'none', error_n: 0,
    oil_change: 'ok', oil_change_n: 0,
    engine_hrs: 4, oil_hrs: 4, machine_hrs: 128,
    clmt_setpoint_f: 72, batt_setpoint_v: 12.8, fan_speed: 0, fan_auto: true,
    diag_active: false, diag_outputs: 0, apu_fw_version: 10240,
    heater_present: true, heater_state: 'off',
    heater_target_level: 3, heater_active_level: 0, heater_error: 0,
    heater_supply_v: 0, heater_fan_rpm: 0, heater_pump_hz: 0, heater_exchanger: 0,
    heater_state_seconds: 0, heater_age_ms: 800, heater_flags: 16,
    heater_safe_off: false, heater_comms_ok: false,
    heater_valid_frames: 0, heater_checksum_failures: 0, heater_transport_errors: 4213,
    ...over,
  }
}

const SNAPSHOTS = {
  [REAL_UNIT]: baseSnapshot(REAL_UNIT),
  [UNASSIGNED_UNIT]: baseSnapshot(UNASSIGNED_UNIT),
  'APU-DEMO-01': baseSnapshot('APU-DEMO-01', {
    demo: true, mode: 'engine', mode_n: 1, engine_status: 'running', engine_status_n: 1,
    control_status: 'climate', control_status_n: 3, rpm: 1850, ignition: true,
    batt_v: 13.9, fan_speed: 65, cabin_temp_f: 74.2, engine_hrs: 812,
    heater_present: true, heater_state: 'running', heater_active_level: 4,
    heater_fan_rpm: 2600, heater_exchanger: 168, heater_comms_ok: true, heater_flags: 1,
    heater_type: 'vevor', heater_phase: 'running', heater_control: 'level',
    heater_setpoint_f: 72, heater_vendor_state: '3.0', heater_fault: false, heater_cmd_result: 0,
  }),
  'APU-DEMO-02': baseSnapshot('APU-DEMO-02', {
    demo: true, batt_v: 11.6, error: 'Low battery voltage', error_n: 4,
    control_status: 'battery', mode: 'battery', engine_hrs: 431,
  }),
  'APU-DEMO-03': baseSnapshot('APU-DEMO-03', {
    demo: true, oil_ok: false, error: 'Low oil pressure', error_n: 1,
    mode: 'engine', mode_n: 1, engine_status: 'fault', rpm: 0, engine_hrs: 1290,
  }),
}

function series(unit, n) {
  const snap = SNAPSHOTS[unit] || baseSnapshot(unit)
  const now = Date.now()
  const out = []
  for (let i = n - 1; i >= 0; i--) {
    const t = now - i * 60000
    const jitter = Math.sin(i / 3) * 0.15
    out.push({ ...snap, ts: t, batt_v: +(snap.batt_v + jitter).toFixed(2),
      cabin_temp_f: +(snap.cabin_temp_f + Math.sin(i / 5) * 1.5).toFixed(1) })
  }
  return out
}

function fakeJwt(email, role) {
  const payload = btoa(JSON.stringify({ email, role, sub: email }))
  return `mockheader.${payload}.mocksig`
}

const delay = (v) => new Promise((res) => setTimeout(() => res(v), 120))

// Runs a handler at once; its result or refusal arrives after the delay.
const reply = (handler) => {
  try { return delay(handler()) }
  catch (e) { return new Promise((_res, rej) => setTimeout(() => rej(e), 120)) }
}

// Per-unit heater ack counter — bumped when a heater command is applied, so the
// dashboard's pending→applied badge resolves in the local demo (mirrors the
// device shadow's reported.heater_desired_seq).
const HEATER_SEQ = {}

let MY_ALERTS = false

// Who is signed in; login() replaces it.
let SELF = 'admin@ecofleet.io'

const CREATED = '2026-05-01T12:00:00.000Z'
let FLEETS = [
  { fleet_id: 'FLEET-001', name: 'Northbound Freight', created_at: Date.parse(CREATED) },
  { fleet_id: 'FLEET-002', name: 'Lone Star Haulers', created_at: Date.parse(CREATED) },
]
// The units table: unit -> fleet_id. A unit in no fleet has no entry.
const UNIT_FLEET = new Map([
  [REAL_UNIT, 'FLEET-001'],
  [APU_SILENT_UNIT, 'FLEET-002'],
  [NEW_UNIT, 'FLEET-001'],
])
const person = (email, role, fleet_id = null, units = [], status = 'CONFIRMED') =>
  ({ email, status, created: CREATED, role, fleet_id, units })
let USERS = [
  person('admin@ecofleet.io', 'admin'),
  person('mgr@fleet1.com', 'fm', 'FLEET-001'),
  person('tech@fleet1.com', 'maint', 'FLEET-001'),
  person('driver@fleet1.com', 'eu', 'FLEET-001', [REAL_UNIT, NEW_UNIT]),
  person('newdriver@fleet1.com', 'eu', 'FLEET-001'),
  // A sign-in an admin has not given any access yet.
  person('pending@fleet2.com', 'eu', null, [], 'FORCE_CHANGE_PASSWORD'),
]

const getFleet = (fleetId) => FLEETS.find((f) => f.fleet_id === fleetId)
const fleetName = (fleetId) => getFleet(fleetId)?.name ?? null
const findUser = (email) => USERS.find((u) => u.email === email)

// A refusal in the shape client.js throws.
const refuse = (status, message) => Object.assign(new Error(message), { status })

// The API's checks (lambda/api/user-access.js and api.js), in its order.
const ROLES = ['admin', 'fm', 'maint', 'eu']
const UNIT_NAME = /^[A-Z][A-Z0-9-]{0,23}$/
const FLEET_ID = /^[A-Z0-9][A-Z0-9-]{1,63}$/
const PASSWORD_RULES =
  'Use at least 12 characters, with an uppercase letter, a lowercase letter, a number and a symbol.'

function checkPassword(password) {
  if (typeof password !== 'string' || !password) throw refuse(400, 'password required')
  if (passwordProblem(password)) throw refuse(400, PASSWORD_RULES)
}

// A person's { role, fleet_id, units } once `patch` is applied to `current`.
function planAccess(current, patch) {
  const valueOf = (field) => (patch[field] !== undefined ? patch[field] : current?.[field])
  const role = valueOf('role')
  if (!ROLES.includes(role)) throw refuse(400, `role must be one of: ${ROLES.join(', ')}`)
  if (patch.units !== undefined && role !== 'eu') throw refuse(400, 'units can only be set for role eu')
  if (role === 'admin') return { role, fleet_id: null, units: [] }

  const fleetId = valueOf('fleet_id')
  if (!fleetId) throw refuse(400, `role ${role} needs a fleet`)
  if (!getFleet(fleetId)) throw refuse(400, 'Unknown fleet')
  if (role !== 'eu') return { role, fleet_id: fleetId, units: [] }

  const sent = valueOf('units')
  if (sent !== undefined && !Array.isArray(sent)) throw refuse(400, 'units must be a list')
  const units = [...new Set(sent)]
  const misnamed = units.find((u) => typeof u !== 'string' || !UNIT_NAME.test(u))
  if (misnamed !== undefined) throw refuse(400, `Not a unit name: ${JSON.stringify(misnamed)}`)
  const outside = units.filter((u) => UNIT_FLEET.get(u) !== fleetId)
  if (outside.length) throw refuse(400, `Not in fleet ${fleetId}: ${outside.join(', ')}`)
  return { role, fleet_id: fleetId, units }
}

// Assigned map locations (mock). The real unit starts unplaced; demo units
// have fixed spots, mirroring the API's demo behaviour.
const LOCATIONS = {}
const DEMO_LOCATIONS = {
  'APU-DEMO-01': { lat: 32.7767, lon: -96.7970, label: 'Dallas, TX (demo)' },
  'APU-DEMO-02': { lat: 35.4676, lon: -97.5164, label: 'Oklahoma City, OK (demo)' },
  'APU-DEMO-03': { lat: 29.7604, lon: -95.3698, label: 'Houston, TX (demo)' },
}
// Reporting interval per unit; a change "confirms" ~8s later, like a real
// unit picking up its shadow delta on the next cycle.
const INTERVALS = {}
function reportedInterval(unit) {
  const c = INTERVALS[unit]
  if (!c) return 10
  return Date.now() >= c.at ? c.next : c.prev
}

export const mockApi = {
  getLocations: () => delay({ locations: [
    ...Object.entries(LOCATIONS).map(([unit, l]) => ({ unit, ...l, source: 'assigned' })),
    ...DEMO_UNITS.map((unit) => ({ unit, ...DEMO_LOCATIONS[unit], source: 'demo' })),
  ] }),
  setLocation: (unit, { lat, lon, label }) => {
    LOCATIONS[unit] = { lat, lon, label: label || null, updated_by: 'demo@ecofleet.io', updated_at: Date.now() }
    return delay({ location: { unit, ...LOCATIONS[unit], source: 'assigned' } })
  },
  clearLocation: (unit) => { delete LOCATIONS[unit]; return delay({ unit, cleared: true }) },
  login: (email) => {
    SELF = (email || SELF).trim().toLowerCase()
    return delay({ token: fakeJwt(SELF, 'admin'), refresh_token: 'mock-rt', expires_in: 3600 })
  },
  forgotPassword: () => delay({ message: 'If that email has an account, a reset code is on its way.' }),
  resetPassword: () => delay({ message: 'Password changed.' }),

  // Units in the units table, any that reported, then the demo units.
  listUnits: () => {
    const row = (unit, demo) => {
      const fleetId = UNIT_FLEET.get(unit) ?? null
      return { unit, demo, fleet_id: fleetId, fleet_name: fleetName(fleetId) }
    }
    return delay({ units: [
      ...[...new Set([...UNIT_FLEET.keys(), ...REPORTING])].sort().map((u) => row(u, false)),
      ...DEMO_UNITS.map((u) => row(u, true)),
    ] })
  },

  // Fresh ts on every poll (a load-time ts goes stale after 60s and every
  // unit would read Offline); STALE_UNITS keep an old one to demo that state.
  getLatest: (unit) => {
    if (!hasTelemetry(unit)) return delay({ unit, latest: null, link: null })
    const snap = SNAPSHOTS[unit] || baseSnapshot(unit)
    const old = Date.now() - (2 * 60 + 14) * 60000
    if (unit === APU_SILENT_UNIT) {
      return delay({ unit, latest: { ...snap, ts: old },
        link: { apu: 'down', since: old + 20000, heartbeat_ts: Date.now() } })
    }
    const ts = STALE_UNITS.has(unit) ? old : Date.now()
    return delay({ unit, latest: { ...snap, ts }, link: null })
  },

  getTelemetry: (unit, params = {}) => {
    const n = hasTelemetry(unit) ? Math.min(parseInt(params.limit || '60', 10), 240) : 0
    return delay({ unit, count: n, telemetry: series(unit, n) })
  },

  getFaults: (unit) => {
    const faults = hasTelemetry(unit) ? [
      { ts: Date.now() - 4 * 60000, fault: '0x0003', description: 'Low battery', state: 'active' },
      { ts: Date.now() - 3 * 3600000, fault: '0x0000', description: 'No fault', state: 'cleared' },
    ] : []
    return delay({ unit, count: faults.length, faults })
  },

  getShadow: (unit) => delay(!hasTelemetry(unit)
    ? { unit, shadow_exists: false,
        message: 'Shadow not yet created — device has not connected since provisioning.' }
    : { unit, shadow_exists: true, version: 12,
        reported: { report_mode: 'normal', poll_interval_s: reportedInterval(unit), online: true, stale_seconds: 4,
          apu_fw_version: SNAPSHOTS[unit]?.apu_fw_version ?? 10240,
          firmware_version: '1.2.39',  // one behind the channel latest (1.2.40) -> demo shows "update available"
          network: { wifi: { ip: '192.168.0.211', ssid: 'Yard WiFi', signal_dbm: -61 }, eth: null, primary: 'wifi' },
          board: { model: 'EcoFleet EF-MX8MM Cortex Controller', board: 'r1', soc_serial: '092FAA09DAC286A5', name_source: 'eeprom' },
          heater_desired_seq: HEATER_SEQ[unit] || 0 },
        desired: {}, delta: {}, last_updated: Date.now() }),

  setConfig: (unit, config) => {
    if (config.poll_interval_s !== undefined) {
      INTERVALS[unit] = { prev: reportedInterval(unit), next: config.poll_interval_s, at: Date.now() + 8000 }
    }
    return delay({ unit, shadow_version: 13, desired: config, message: 'Config queued (mock).' })
  },

  sendCommand: (unit, body) => {
    // Reflect heater/APU/OTA commands into the snapshot so the demo updates live.
    const snap = SNAPSHOTS[unit]
    if (snap && body.heater) {
      HEATER_SEQ[unit] = (HEATER_SEQ[unit] || 0) + 1
      if (body.heater.on !== undefined) {
        snap.heater_state = body.heater.on ? 'running' : 'off'
        snap.heater_active_level = body.heater.on ? (snap.heater_target_level || 3) : 0
        snap.heater_comms_ok = true
        snap.heater_flags = body.heater.on ? 1 : 16
      }
      if (body.heater.level !== undefined) {
        snap.heater_target_level = body.heater.level
        if (snap.heater_state === 'running') snap.heater_active_level = body.heater.level
      }
      if (body.heater.setpoint_f !== undefined) snap.heater_setpoint_f = body.heater.setpoint_f
      if (body.heater.clear_fault && snap.heater_fault) {
        snap.heater_fault = false
        snap.heater_phase = 'off'
      }
      if (snap.heater_phase != null && body.heater.on !== undefined)
        snap.heater_phase = body.heater.on ? 'running' : 'off'
    }
    if (snap && body.apu_command) {
      // apu_command is the target op-state: 'climate' | 'battery' | 'stop'.
      const running = body.apu_command !== 'stop'
      snap.mode = running ? body.apu_command : 'off'
      snap.engine_status = running ? 'running' : 'off'
      snap.control_status = running ? body.apu_command : 'idle'
      snap.rpm = running ? 1850 : 0
      snap.ignition = running
    }
    if (snap && body.firmware_target) snap.apu_fw_version = 10241
    return delay({ unit, shadow_version: 13, desired: body, message: 'Command queued (mock).' })
  },

  getReleases: () => delay({ releases: ['1.2.40', '1.2.39', '1.2.38'], latest: '1.2.40' }),

  getReports: () => delay({
    totals: { runtime_hrs: 64200, fuel_saved_usd: 18400, mtbf_hrs: 812, fault_events: 14 },
    operators: [
      { operator: 'operator@fleet1.com', fleet: 'FLEET-001', starts: 142, stops: 138, fw_updates: 3 },
      { operator: 'dispatch@fleet2.com', fleet: 'FLEET-002', starts: 89, stops: 91, fw_updates: 1 },
    ],
  }),

  listFleets: () => delay({ fleets: [...FLEETS].sort((a, b) => (a.fleet_id < b.fleet_id ? -1 : 1)) }),
  createFleet: ({ fleet_id, name }) => reply(() => {
    if (typeof fleet_id !== 'string' || !FLEET_ID.test(fleet_id))
      throw refuse(400, 'fleet_id must be 2-64 capital letters, digits and dashes, and not start with a dash')
    const trimmed = typeof name === 'string' ? name.trim() : ''
    if (!trimmed || trimmed.length > 60) throw refuse(400, 'name must be 1-60 characters')
    if (getFleet(fleet_id)) throw refuse(409, 'Fleet already exists')
    const fleet = { fleet_id, name: trimmed, created_at: Date.now() }
    FLEETS = [...FLEETS, fleet]
    return { fleet }
  }),
  setUnitFleet: (unit, fleetId) => reply(() => {
    if (DEMO_UNITS.includes(unit)) throw refuse(400, 'demo units cannot be in a fleet')
    if (!UNIT_NAME.test(unit))
      throw refuse(400, 'a unit name is 1-24 capital letters, digits and dashes, and starts with a letter')
    if (fleetId === undefined) throw refuse(400, 'fleet_id required, or null to unassign')
    if (fleetId === null) UNIT_FLEET.delete(unit)
    else if (getFleet(fleetId)) UNIT_FLEET.set(unit, fleetId)
    else throw refuse(400, 'Unknown fleet')
    return { unit, fleet_id: fleetId }
  }),

  listUsers: () => {
    const users = USERS.map(({ email, status, created, role, fleet_id, units }) =>
      ({ email, status, created, role, fleet_id, fleet_name: fleetName(fleet_id), units: [...units] }))
    return delay({ count: users.length, users })
  },
  createUser: (body) => reply(() => {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    if (!email) throw refuse(400, 'email required')
    if (!/^[^\s@%]+@[^\s@%]+$/.test(email)) throw refuse(400, 'email is not valid')
    if (typeof body.password !== 'string' || !body.password) throw refuse(400, 'password required')
    const next = planAccess(null, body)
    if (findUser(email)) throw refuse(409, 'User already exists')
    checkPassword(body.password)
    USERS = [...USERS, { email, status: 'CONFIRMED', created: new Date().toISOString(), ...next }]
    return { email, ...next, message: 'User created.' }
  }),
  updateUser: (email, patch) => reply(() => {
    if (['role', 'fleet_id', 'units'].every((field) => patch[field] === undefined))
      throw refuse(400, 'role, fleet_id or units required')
    const current = findUser(email)
    if (email.toLowerCase() === SELF && patch.role !== undefined && patch.role !== (current?.role ?? 'admin'))
      throw refuse(400, "You can't change your own role")
    if (!current) throw refuse(404, 'User not found')
    const next = planAccess(current, patch)
    USERS = USERS.map((u) => (u === current ? { ...u, ...next } : u))
    return { email, ...next, message: 'User updated.' }
  }),
  deleteUser: (email) => reply(() => {
    if (email.toLowerCase() === SELF) throw refuse(400, 'Cannot delete your own account')
    if (!findUser(email)) throw refuse(404, 'User not found')
    USERS = USERS.filter((u) => u.email !== email)
    return { email, message: 'User deleted.' }
  }),
  setUserPassword: (email, password) => reply(() => {
    checkPassword(password)
    if (!findUser(email)) throw refuse(404, 'User not found')
    return { email, message: 'Password updated.' }
  }),

  getMaintenance: (unit) => delay({ unit, records: [
    { unit, date: '2026-05-24', type: 'oil_change', tech: 'R. Holt', status: 'done' },
    { unit, date: '2026-05-10', type: 'inspection', tech: 'L. Chen', status: 'done' },
  ] }),
  addMaintenance: (rec) => delay({ ok: true, record: rec }),

  getMyAlerts: () => delay({ email: 'admin@ecofleet.io', email_alerts: MY_ALERTS }),
  setMyAlerts: (on) => { MY_ALERTS = on; return delay({ email: 'admin@ecofleet.io', email_alerts: on }) },
}
