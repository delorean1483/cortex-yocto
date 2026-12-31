// Pure view-model helpers over the telemetry contract (cloud/CONTRACT.md).

export function unitStatus(tele) {
  if (!tele) return 'off'
  if (hasFault(tele)) return 'err'
  if ((tele.batt_v != null && Number(tele.batt_v) < 12.0) || tele.oil_ok === false) return 'warn'
  return 'ok'
}

export function statusDotClass(status) {
  return { ok: 's-on', warn: 's-warn', err: 's-err', off: 's-off' }[status] || 's-off'
}

export function isStale(tele, maxAgeMs = 60000) {
  if (!tele || tele.ts == null) return true
  return (Date.now() - Number(tele.ts)) > maxAgeMs
}

export function heaterStateLabel(state) {
  if (!state) return 'Unknown'
  return String(state).charAt(0).toUpperCase() + String(state).slice(1)
}

// Heater coprocessor firmware adds heater_type/phase/control/setpoint_f/fault
// (cloud/CONTRACT.md). heaterExt() is false for older units, which keep the
// legacy heater_state view.
export function heaterExt(tele) {
  return !!tele && tele.heater_phase != null
}
const HEATER_PHASE_LABELS = {
  off: 'Off', detecting: 'Detecting', starting: 'Starting', running: 'Running',
  stopping: 'Stopping', cooldown: 'Cooling down', fault: 'FAULT',
}
export function heaterPhaseLabel(phase) {
  return HEATER_PHASE_LABELS[phase] || heaterStateLabel(phase)
}
export function heaterTypeLabel(type) {
  return { vevor: 'VEVOR', autoterm: 'AUTOTERM' }[type] || null
}

const dash = (v) => v == null || Number.isNaN(Number(v))
export const fmt = {
  volts: (v) => dash(v) ? '—' : `${Number(v).toFixed(1)} V`,
  tempF: (v) => dash(v) ? '—' : `${Math.round(Number(v))}°F`,
  pct:   (v) => dash(v) ? '—' : `${Math.round(Number(v))}%`,
  int:   (v) => dash(v) ? '—' : `${Math.round(Number(v))}`,
  hours: (v) => dash(v) ? '—' : `${Math.round(Number(v))} h`,
  // uint16 firmware counters stick at 0xFFFF once saturated — show "65535+"
  // so a pegged counter doesn't read as an exact count.
  counter: (v) => dash(v) ? '—' : Number(v) >= 0xFFFF ? '65535+' : `${Math.round(Number(v))}`,
}

// The telemetry API returns newest-first; time-axis charts need oldest-first
// or the x-axis runs backwards. Copies — never mutates the query cache.
export function chronological(series) {
  return [...(series || [])].sort((a, b) => Number(a.ts) - Number(b.ts))
}

export const HEATER_FLAG_LABELS = [
  { key: 'fresh',       bit: 0x01, label: 'Fresh' },
  { key: 'cooldown',    bit: 0x02, label: 'Cooldown' },
  { key: 'safe_off',    bit: 0x04, label: 'Safe-off' },
  { key: 'comms_fault', bit: 0x08, label: 'Comms fault' },
  { key: 'xport_fault', bit: 0x10, label: 'Transport fault' },
]
export function heaterFlags(flags) {
  const f = Number(flags) || 0
  return HEATER_FLAG_LABELS.map((x) => ({ key: x.key, label: x.label, on: (f & x.bit) !== 0 }))
}

// Component-test output names by index (mirrors firmware diag_outputs bits;
// best-effort labels — correct against firmware if they differ).
export const DIAG_OUTPUTS = [
  'Run/Ignition', 'Glow Plug', 'Starter', 'Fuel Pump',
  'Evap Fan', 'Compressor', 'Condenser Fan',
]
export function diagOutputs(mask) {
  const m = Number(mask) || 0
  return DIAG_OUTPUTS.map((name, idx) => ({ idx, name, on: (m & (1 << idx)) !== 0 }))
}

export function connLabel(tele) {
  if (!tele || tele.ts == null) return { text: 'no data', cls: 'p-n' }
  return isStale(tele) ? { text: 'stale', cls: 'p-a' } : { text: 'live', cls: 'p-g' }
}

// Device-shadow heater ack helpers. The agent bumps heater_desired_seq each
// time it accepts a heater desired, and nulls desired.heater once applied.
export function heaterCmdSeq(shadow) {
  return Number(shadow?.reported?.heater_desired_seq) || 0
}
export function heaterDesiredPending(shadow) {
  return !!(shadow?.desired && shadow.desired.heater)
}

// ── APU (STM32) firmware OTA view-model helpers ──────────────────────────────
// The STM32 reg 2 (apu_fw_version) and the bundled version are encoded
// major*10000 + minor*100 + patch (e.g. 10101 -> "1.1.1"). apu_bundled_fw_version
// may instead arrive as an already-human semver string from the image manifest,
// so accept both. Returns an em dash for missing/zero/unparseable values.
export function apuVersionLabel(v) {
  if (v == null) return '—'
  if (typeof v === 'string') {
    return /^\d+\.\d+\.\d+$/.test(v.trim()) ? v.trim() : '—'
  }
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return '—'
  const major = Math.floor(n / 10000)
  const minor = Math.floor(n / 100) % 100
  const patch = n % 100
  return `${major}.${minor}.${patch}`
}

// True when system image version V ("x.y.z") is MIN or newer; false when V is
// missing or not x.y.z.
export function versionAtLeast(v, min) {
  const parse = (s) => {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(s ?? '').trim())
    return m ? m.slice(1).map(Number) : null
  }
  const a = parse(v), b = parse(min)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return true
}

// Shadow reported.network (gobi-agent): the unit's LAN addresses, for finding
// it on its network. { wifi: {ip, ssid, signal_dbm} | null, eth: {ip} | null };
// absent on firmware older than the network report. A part that is down comes
// as null, never as a stale value. `primary` ("eth" | "wifi" | "other" | null)
// is the interface the unit's traffic goes out on; it is listed first and
// marked. It is ignored below NETWORK_PRIMARY_MIN_FW: an agent rolled back to
// one never sends the key, so the shadow would keep the newer agent's value.
export const NETWORK_PRIMARY_MIN_FW = '1.2.82'
export function networkView(network, firmwareVersion) {
  const wifi = network?.wifi || null
  const eth = network?.eth || null
  const primary = versionAtLeast(firmwareVersion, NETWORK_PRIMARY_MIN_FW) ? network?.primary : null
  const addresses = []
  if (wifi?.ip) addresses.push({ ip: wifi.ip, via: 'WiFi', primary: primary === 'wifi' })
  if (eth?.ip) addresses.push({ ip: eth.ip, via: 'Ethernet', primary: primary === 'eth' })
  addresses.sort((a, b) => Number(b.primary) - Number(a.primary))
  let wifiText = null
  if (wifi?.ssid) {
    const dbm = Number(wifi.signal_dbm)
    wifiText = wifi.signal_dbm != null && Number.isFinite(dbm)
      ? `${wifi.ssid}, −${Math.abs(dbm)} dBm`
      : wifi.ssid
  }
  return { addresses, wifi: wifiText }
}

// reported.board: which board the unit runs on and where its unit name lives,
// e.g. "EF-MX8MM (r1) · 092FAA09DAC286A5 · name stored on the board". null when
// the unit doesn't report one (older agent). No version gate: board facts don't
// go stale when an agent is rolled back.
const NAME_SOURCE_LABELS = {
  eeprom: 'name stored on the board',
  data: 'name stored on /data',
  'soc-serial': 'no name set',
  mac: 'no name set',
  none: 'no name set',
}
export function boardView(board) {
  if (!board?.model && !board?.soc_serial) return null
  const parts = []
  if (board.model) {
    const model = board.model.replace(/^EcoFleet /, '').replace(/ Cortex Controller$/, '')
    parts.push(board.board ? `${model} (${board.board})` : model)
  }
  if (board.soc_serial) parts.push(board.soc_serial)
  const label = Object.hasOwn(NAME_SOURCE_LABELS, board.name_source ?? '') ? NAME_SOURCE_LABELS[board.name_source] : null
  if (label) parts.push(label)
  return parts.join(' · ')
}

// apu_flash_state: idle | flashing | verifying | done | failed. Returns a label
// plus flags the FirmwareTab uses to drive the pending→applied UI.
export function apuFlashStateLabel(state) {
  const map = {
    idle:      { text: 'Idle',        busy: false, failed: false },
    flashing:  { text: 'Flashing…',   busy: true,  failed: false },
    verifying: { text: 'Verifying…',  busy: true,  failed: false },
    done:      { text: 'Done',        busy: false, failed: false },
    failed:    { text: 'Failed',      busy: false, failed: true  },
  }
  return map[state] || map.idle
}

// Linux-image OTA status from the shadow (reported.ota_status), written by the
// unit's OTA worker: "idle" | "downloading <v>" | "installing <v>" |
// "success <v>" | "failed: <reason>". Returns a pill view-model; `show` is false
// for idle/empty (nothing worth displaying), failures are flagged red (p-a),
// in-progress/success green (p-g).
export function otaStatusView(s) {
  const raw = String(s || '').trim()
  if (!raw || raw === 'idle') return { show: false, label: '', cls: 'p-n' }
  return { show: true, label: raw, cls: raw.startsWith('failed') ? 'p-a' : 'p-g' }
}

// ── Status-first view model (Dashboard cards, Unit Overview banner) ──────────

// Elapsed milliseconds -> "14s ago" / "4 min ago" / "2 h 14 min ago" / "2 d ago".
export function ageText(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '—'
  const s = Math.max(0, Math.floor(Number(ms) / 1000))
  if (s < 5) return 'just now'
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min ago` : `${h} h ago`
  return `${Math.floor(h / 24)} d ago`
}

const MODE_LABELS = { climate: 'Climate', battery: 'Battery charge', off: 'Off', idle: 'Off' }

// What the APU is doing, in operator words. control_status carries the active
// climate/battery program; mode is the fallback (it can read 'engine').
export function modeLabel(tele) {
  if (!tele) return '—'
  const c = String(tele.control_status || '').toLowerCase()
  if (c === 'climate' || c === 'battery') return MODE_LABELS[c]
  const m = String(tele.mode || '').toLowerCase()
  if (!m) return '—'
  return MODE_LABELS[m] || m.charAt(0).toUpperCase() + m.slice(1)
}

export function engineRunning(tele) {
  return !!tele && (tele.engine_status === 'running' || Number(tele.rpm) > 0)
}

// One unit's headline status. Staleness outranks everything else: once a unit
// stops reporting its fault/battery values are history, not current state.
// tone: err | warn | ok | off. attention: belongs in "Needs attention".
export function unitView(tele, now = Date.now()) {
  const fresh = tele?.ts != null && now - Number(tele.ts) <= 60000
  if (!fresh && apuSilent(tele, now)) {
    // Date it by the last APU data we have; with none in range, by when the
    // link dropped (that resets if the unit restarts, so it is second best).
    const last = tele.ts ?? tele.link.since
    return { tone: 'err', status: 'No APU data',
      headline: last != null ? `APU stopped answering ${ageText(now - Number(last))}` : 'APU not answering',
      seen: `Unit reported ${ageText(now - Number(tele.link.heartbeat_ts))}`, stale: true, attention: true }
  }
  if (!tele || tele.ts == null) {
    return { tone: 'off', status: 'Offline', headline: 'No recent data', seen: '—', stale: true, attention: true }
  }
  const age = now - Number(tele.ts)
  if (age > 60000) {
    return { tone: 'off', status: 'Offline', headline: 'Not reporting · last known values',
      seen: `Last report ${ageText(age)}`, stale: true, attention: true }
  }
  const seen = `Reported ${ageText(age)}`
  if (hasFault(tele)) {
    // tele.error is the firmware enum label (low_oil): show the code's name.
    const headline = FAULT_CODES[Number(tele.error_n)]?.name || tele.error || 'Fault reported'
    return { tone: 'err', status: 'Fault', headline, seen, stale: false, attention: true }
  }
  if (tele.batt_v != null && Number(tele.batt_v) < 12.0) {
    return { tone: 'warn', status: 'Warning', headline: `Low battery · ${fmt.volts(tele.batt_v)}`, seen, stale: false, attention: true }
  }
  if (tele.oil_ok === false) {
    return { tone: 'warn', status: 'Warning', headline: 'Low oil pressure', seen, stale: false, attention: true }
  }
  if (isStandby(tele)) {
    return { tone: 'ok', status: 'Standby', headline: 'Truck engine on · APU on standby', seen, stale: false, attention: false }
  }
  const running = engineRunning(tele)
  const mode = modeLabel(tele)
  // Nothing selected and engine off reads as one idea: the APU is off.
  const headline = !running && mode === 'Off' ? 'APU off' : `${mode} · engine ${running ? 'running' : 'off'}`
  return { tone: 'ok', status: running ? 'Running' : 'Standby', headline, seen, stale: false, attention: false }
}

// Whether a unit's /latest query has failed without ever having had an answer.
// While it is tried again it still counts as failed. An answer without
// telemetry is null, not undefined.
export function latestFailed({ data, isError, errorUpdateCount }) {
  return data === undefined && (isError || errorUpdateCount > 0)
}

// unitView for a row in a list of units. Without an answer nothing is known
// about the unit, which isn't the same as Offline: undefined while loading, or
// its own view once that has `failed` (latestFailed).
export function unitRowView(tele, failed, now) {
  if (tele !== undefined) return unitView(tele, now)
  if (!failed) return undefined
  return { tone: 'none', status: "Couldn't load", headline: 'Its status is unknown', seen: '—', stale: true, attention: false }
}

// The unit is still reporting but its APU controller is not answering Modbus.
// The agent sends no telemetry then, only a shadow heartbeat with apu_link
// "down", which /latest returns as `link` (older agents send none and read
// Offline as before). A stale heartbeat means the unit itself is silent: that
// is Offline.
export function apuSilent(tele, now = Date.now()) {
  const l = tele?.link
  return !!l && l.apu === 'down' && l.heartbeat_ts != null && now - Number(l.heartbeat_ts) <= 60000
}

// /latest response -> the telemetry row with the shadow's APU-link report on it
// as `link`, so every unitView() caller sees it. A unit whose APU has been
// silent for over a day has no telemetry row in range but still gets an
// object, so it reads "No APU data" rather than "Offline".
export function latestWithLink(d) {
  if (!d) return d
  if (!d.link) return d.latest ?? null
  return { ...(d.latest || {}), link: d.link }
}

const TONE_RANK = { err: 0, warn: 1, off: 2, none: 3, ok: 4 }

// Array.sort comparator over { view } rows: faults first, then warnings,
// offline, couldn't load, healthy; rows without a view yet go last. Array.sort is stable, so
// the fleet's own order holds within a tone.
export function byAttention(a, b) {
  const ra = a.view ? TONE_RANK[a.view.tone] ?? 5 : 6
  const rb = b.view ? TONE_RANK[b.view.tone] ?? 5 : 6
  return ra - rb
}

// ── Faults (Alerts page) ─────────────────────────────────────────────────────
// APU error codes (`fault` is the code in hex). The firmware reports one at a
// time (control_error_t, g0b1-firmware App/services/control.h), not a bitmask.
const FAULT_CODES = {
  0: { name: 'No fault' },
  1: { name: 'Low oil pressure', critical: true },
  2: { name: 'High engine temperature', critical: true },
  3: { name: 'Low battery' },
  4: { name: 'A/C low pressure', critical: true },
  5: { name: 'A/C high pressure', critical: true },
  6: { name: 'Engine failed to start', critical: true },
  7: { name: 'Standby (truck engine on)' },
  8: { name: 'Engine stalled', critical: true },
  9: { name: 'No engine RPM', critical: true },
  10: { name: 'High A/C pressure', critical: true },
  // Agent-only: the APU controller stopped answering for a minute (gobi-agent
  // apu_silence.h). Firmware codes fit in a byte, so this never collides.
  256: { name: 'APU not responding', critical: true },
}
// The APU stops itself while the truck's engine runs: normal, not a fault.
const STANDBY = 7

export function isStandby(tele) {
  return !!tele && Number(tele.error_n) === STANDBY
}

// A fault in effect (any code but none and standby).
function hasFault(tele) {
  return Number(tele.error_n) !== 0 && !isStandby(tele)
}

function faultCode(fault) {
  if (fault == null || fault === '') return 0
  const n = typeof fault === 'string' ? parseInt(fault, 16) : Number(fault)
  return Number.isFinite(n) ? n : 0
}

function hexCode(code) {
  return `0x${code.toString(16).padStart(4, '0').toUpperCase()}`
}

// Display info for one fault event: a name (the description the cloud
// recorded, when there is one), the hex code, and severity.
export function faultInfo(f) {
  const code = faultCode(f?.fault)
  const known = FAULT_CODES[code]
  const critical = !!known?.critical
  const told = [f?.description, f?.error].find((t) => t && t !== 'none')
  const name = told || known?.name || `Fault ${hexCode(code)}`
  return { name, code: hexCode(code), tone: critical ? 'err' : 'warn', severity: critical ? 'Critical' : 'Warning' }
}

// The fault in effect, if any: one code at a time, so the newest event is the
// unit's current state. Returns [] or [that event].
export function activeFaults(events) {
  const newest = [...(events || [])].sort((a, b) => Number(b.ts) - Number(a.ts))[0]
  if (!newest || newest.state !== 'active') return []
  const code = faultCode(newest.fault)
  return code === 0 || code === STANDBY ? [] : [newest]
}

// ── Reports ──────────────────────────────────────────────────────────────────
const APU_SAVINGS_CAPTION = 'Estimate: $2.40 per APU runtime hour'
const count = (v) => Math.round(Number(v)).toLocaleString('en-US')

// Stat cards for the Reports page. zeroRuntime flags a period where no real
// unit's engine-hours counter moved, so the page can say so instead of showing
// a wall of zeros.
export function reportView(totals) {
  const has = (v) => v != null && Number.isFinite(Number(v))
  const t = totals || {}
  const noFaults = has(t.fault_events) && Number(t.fault_events) === 0
  return {
    zeroRuntime: has(t.runtime_hrs) && Number(t.runtime_hrs) === 0,
    cards: [
      { key: 'runtime', label: 'APU runtime', value: has(t.runtime_hrs) ? count(t.runtime_hrs) : '—', unit: has(t.runtime_hrs) ? 'h' : '',
        caption: 'From engine-hours counters, real units only' },
      { key: 'savings', label: 'Estimated fuel savings', value: has(t.fuel_saved_usd) ? `$${count(t.fuel_saved_usd)}` : '—', unit: '',
        caption: APU_SAVINGS_CAPTION },
      { key: 'mtbf', label: 'Mean time between faults',
        value: noFaults ? 'No faults' : has(t.mtbf_hrs) ? count(t.mtbf_hrs) : '—', unit: !noFaults && has(t.mtbf_hrs) ? 'h' : '',
        caption: 'APU runtime per fault event' },
      { key: 'faults', label: 'Fault events', value: has(t.fault_events) ? count(t.fault_events) : '—', unit: '',
        caption: 'Fault onsets in this period' },
    ],
  }
}

// User-list status chip. Cognito reports CONFIRMED / FORCE_CHANGE_PASSWORD;
// the mock uses active / invited.
export function userStatusView(raw) {
  const r = String(raw || '')
  if (!r) return { label: '—', tone: 'off' }
  if (r === 'CONFIRMED' || r === 'active') return { label: 'Active', tone: 'ok' }
  if (r === 'FORCE_CHANGE_PASSWORD' || r === 'invited') return { label: 'Pending', tone: 'warn' }
  if (r === 'DISABLED') return { label: 'Disabled', tone: 'off' }
  const t = r.toLowerCase().replace(/_/g, ' ')
  return { label: t.charAt(0).toUpperCase() + t.slice(1), tone: 'off' }
}

// Mirrors ROLE_CFG labels (contract.js must not import React/AuthContext).
const ASSIGNABLE_LABELS = { admin: 'EcoFleet Admin', fm: 'Fleet Manager', maint: 'Maintenance', eu: 'End User' }
const ASSIGNABLE_ORDER = ['admin', 'fm', 'maint', 'eu']

export function assignableRoles(myRole) {
  const i = ASSIGNABLE_ORDER.indexOf(myRole)
  if (i < 0 || i > 1) return []
  return ASSIGNABLE_ORDER.slice(i).map(value => ({ value, label: ASSIGNABLE_LABELS[value] }))
}

// Range value ('-1d' | '-7d' | '-30d') -> display label.
const RANGE_LABELS = { '-1d': 'Last 24 h', '-7d': 'Last 7 days', '-30d': 'Last 30 days' }
export function rangeLabel(range) {
  return RANGE_LABELS[range] || range
}

// "Oct 20, 9:37 PM" for an epoch-ms timestamp.
export function shortWhen(ts) {
  if (ts == null) return '—'
  return new Date(Number(ts)).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

// Fault-event state -> badge label + tone. `info` is faultInfo(f); an active
// event takes its severity tone.
export function faultStateView(f, info) {
  const state = f?.state
  if (state === 'cleared') return { label: 'Cleared', tone: 'ok' }
  if (state === 'active') return { label: 'Active', tone: info.tone }
  if (state === 'standby') return { label: 'Standby', tone: 'off' }
  return { label: state || '—', tone: 'off' }
}

// Dashboard rows are { u, tele, view? }. Counts by view.tone; rows whose
// telemetry hasn't loaded (no view) or couldn't be (tone none) are not counted.
export function toneCounts(rows) {
  const out = { err: 0, warn: 0, off: 0, ok: 0 }
  for (const r of rows) {
    const t = r.view?.tone
    if (t in out) out[t] += 1
  }
  return out
}

// A unit's or person's fleet as shown: its name, else its id; null without one.
export function fleetLabel(u) {
  return u?.fleet_name || u?.fleet_id || null
}

// Two fleets can have the same name. Below, a fleet is a row of the fleet list
// or a unit's or person's row, which has its fleet's name as fleet_name.
const nameOf = (fleet) => fleet.name || fleet.fleet_name

// A fleet as a choice: "Name (ID)", or its ID without a name.
export function fleetFullName(fleet) {
  const name = nameOf(fleet)
  return name ? `${name} (${fleet.fleet_id})` : fleet.fleet_id
}

// Returns a function that gives a fleet's name, with the ID if a different one
// among the `known` fleets has it too; null for a unit or person without one.
export function fleetNamer(known) {
  return (fleet) => {
    if (!fleet?.fleet_id) return null
    const name = nameOf(fleet)
    const shared = !!name && known.some((k) => k.fleet_id && k.fleet_id !== fleet.fleet_id && nameOf(k) === name)
    return shared ? fleetFullName(fleet) : name || fleet.fleet_id
  }
}

// Demo units can't be configured or put in a fleet; their names are reserved.
export const isDemoUnit = (unit) => unit.startsWith('APU-DEMO-')

// The { role, fleet_id, units } of a user row, or of what was sent for one, with
// '' and [] for what it doesn't have.
export function accessOf({ role, fleet_id, units }) {
  return { role: role || '', fleet_id: fleet_id || '', units: units || [] }
}

// Whether two of them give the same access, whatever the order of the units.
// A person who is gone (undefined) has none, so equals nobody.
export function sameAccess(a, b) {
  if (!a || !b) return false
  const key = (x) => {
    const { role, fleet_id, units } = accessOf(x)
    return JSON.stringify([role, fleet_id, [...new Set(units)].sort()])
  }
  return key(a) === key(b)
}

// The API's answer for a unit the person can't see, real or not. Other 404s
// and failures say nothing about access.
export function isUnitNotFound(error) {
  return error?.status === 404 && error.message === 'Unit not found'
}

// What to say when the signed-in person's unit list is empty. A role that isn't
// known reads as an end user, as in the API.
export function noUnitsText(role) {
  if (role === 'admin') return 'No units found. Fleet data appears once a device connects to IoT Core and sends telemetry.'
  if (role === 'fm' || role === 'maint') return 'No APUs in this fleet yet.'
  return 'No APU is assigned to you yet. Ask your fleet manager.'
}

// tone null = any. q is a trimmed, case-insensitive substring of unit, fleet_id
// or fleet_name. Rows without a view pass only when no tone is selected.
export function filterRows(rows, { tone, q }) {
  const needle = String(q || '').trim().toLowerCase()
  return rows.filter((r) => {
    if (tone && r.view?.tone !== tone) return false
    if (!needle) return true
    return [r.u.unit, r.u.fleet_id, r.u.fleet_name].some((s) => s != null && String(s).toLowerCase().includes(needle))
  })
}

// Fleet-wide fault view. `results` is [{ unit, faults } | { unit, error }].
// Active faults and the full event log carry their unit, newest first;
// `failed` lists the units whose fetch errored.
export function fleetFaultRows(results) {
  const active = []
  const log = []
  const failed = []
  for (const r of results || []) {
    if (r.error || !r.faults) { failed.push(r.unit); continue }
    for (const f of activeFaults(r.faults)) active.push({ unit: r.unit, ...f })
    for (const f of r.faults) log.push({ unit: r.unit, ...f })
  }
  const newest = (a, b) => Number(b.ts) - Number(a.ts)
  return { active: active.sort(newest), log: log.sort(newest), failed }
}

// Severity totals over fault rows, by faultInfo(row).tone.
export function severityCounts(rows) {
  const out = { all: 0, err: 0, warn: 0 }
  for (const r of rows || []) {
    out.all += 1
    const t = faultInfo(r).tone
    if (t in out) out[t] += 1
  }
  return out
}

// Explicit date range under the Reports period picker, e.g.
// "Oct 13 – Oct 20, 2026 · real units only". Year shown once unless the range
// crosses a year boundary. Uses local dates.
export function reportRangeText(start, now) {
  const days = { '-1d': 1, '-7d': 7, '-30d': 30 }[start] ?? 7
  const to = now instanceof Date ? now : new Date()
  const from = new Date(to.getFullYear(), to.getMonth(), to.getDate() - days)
  const md = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  const mdy = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
  const left = from.getFullYear() === to.getFullYear() ? md(from) : mdy(from)
  return `${left} – ${mdy(to)} · real units only`
}
