import { describe, it, expect } from 'vitest'
import { unitStatus, statusDotClass, isStale, heaterStateLabel, fmt,
  heaterExt, heaterPhaseLabel, heaterTypeLabel,
         heaterFlags, diagOutputs, connLabel, otaStatusView,
         chronological, ageText, modeLabel, unitView, byAttention, apuSilent, latestWithLink,
         activeFaults, faultInfo, reportView, userStatusView, assignableRoles, rangeLabel, shortWhen, faultStateView, toneCounts, filterRows, fleetFaultRows, severityCounts, reportRangeText,
         fleetLabel, fleetFullName, fleetNamer, noUnitsText, latestFailed, unitRowView } from './contract.js'

describe('otaStatusView', () => {
  it('hidden when idle/empty/null', () => {
    expect(otaStatusView('idle').show).toBe(false)
    expect(otaStatusView('').show).toBe(false)
    expect(otaStatusView(null).show).toBe(false)
  })
  it('failure is shown red (p-a)', () => {
    const v = otaStatusView('failed: download 9.9.9')
    expect(v.show).toBe(true)
    expect(v.cls).toBe('p-a')
    expect(v.label).toBe('failed: download 9.9.9')
  })
  it('in-progress and success are green (p-g)', () => {
    expect(otaStatusView('downloading 1.2.49').cls).toBe('p-g')
    expect(otaStatusView('installing 1.2.49').cls).toBe('p-g')
    expect(otaStatusView('success 1.2.49').cls).toBe('p-g')
  })
})

describe('unitStatus', () => {
  it('off when no telemetry', () => expect(unitStatus(null)).toBe('off'))
  it('err when error_n set', () => expect(unitStatus({ error_n: 32, batt_v: 13, oil_ok: true })).toBe('err'))
  it('warn on low battery', () => expect(unitStatus({ error_n: 0, batt_v: 11.4, oil_ok: true })).toBe('warn'))
  it('warn on oil not ok', () => expect(unitStatus({ error_n: 0, batt_v: 13, oil_ok: false })).toBe('warn'))
  it('ok otherwise', () => expect(unitStatus({ error_n: 0, batt_v: 12.7, oil_ok: true })).toBe('ok'))
  it('ok in standby (code 7: truck engine on)', () => expect(unitStatus({ error_n: 7, batt_v: 13.9, oil_ok: true })).toBe('ok'))
})

describe('statusDotClass', () => {
  it('maps', () => {
    expect(statusDotClass('ok')).toBe('s-on')
    expect(statusDotClass('warn')).toBe('s-warn')
    expect(statusDotClass('err')).toBe('s-err')
    expect(statusDotClass('off')).toBe('s-off')
  })
})

describe('isStale', () => {
  it('fresh is not stale', () => expect(isStale({ ts: Date.now() })).toBe(false))
  it('old is stale', () => expect(isStale({ ts: Date.now() - 120000 })).toBe(true))
  it('missing ts is stale', () => expect(isStale({})).toBe(true))
})

describe('heaterStateLabel', () => {
  it('titlecases', () => expect(heaterStateLabel('preheat')).toBe('Preheat'))
  it('handles unknown', () => expect(heaterStateLabel('')).toBe('Unknown'))
})

describe('heater coprocessor helpers', () => {
  it('heaterExt only when heater_phase is present', () => {
    expect(heaterExt({ heater_state: 'off' })).toBe(false)
    expect(heaterExt({ heater_phase: 'off' })).toBe(true)
    expect(heaterExt(null)).toBe(false)
  })
  it('phase labels', () => {
    expect(heaterPhaseLabel('stopping')).toBe('Stopping')
    expect(heaterPhaseLabel('fault')).toBe('FAULT')
    expect(heaterPhaseLabel('weird')).toBe('Weird')
  })
  it('type labels', () => {
    expect(heaterTypeLabel('autoterm')).toBe('AUTOTERM')
    expect(heaterTypeLabel('vevor')).toBe('VEVOR')
    expect(heaterTypeLabel('none')).toBe(null)
  })
})

describe('fmt', () => {
  it('volts', () => expect(fmt.volts(12.64)).toBe('12.6 V'))
  it('dash on null', () => expect(fmt.volts(null)).toBe('—'))
  it('tempF', () => expect(fmt.tempF(96.1)).toBe('96°F'))
  it('pct', () => expect(fmt.pct(40)).toBe('40%'))
})

describe('heaterFlags', () => {
  it('decodes xport-fault (0x10) as on, comms as off', () => {
    const f = heaterFlags(0x10)
    expect(f.find((b) => b.key === 'xport_fault').on).toBe(true)
    expect(f.find((b) => b.key === 'comms_fault').on).toBe(false)
  })
  it('decodes cooldown (0x2)', () => {
    expect(heaterFlags(0x2).find((b) => b.key === 'cooldown').on).toBe(true)
  })
})

describe('diagOutputs', () => {
  it('bit 6 set -> that output on, others off', () => {
    const outs = diagOutputs(1 << 6)
    expect(outs).toHaveLength(7)
    expect(outs[6].on).toBe(true)
    expect(outs[0].on).toBe(false)
  })
})

describe('connLabel', () => {
  it('no data', () => expect(connLabel(null).text).toBe('no data'))
  it('live when fresh', () => expect(connLabel({ ts: Date.now() }).text).toBe('live'))
  it('stale when old', () => expect(connLabel({ ts: Date.now() - 120000 }).text).toBe('stale'))
})

import { heaterCmdSeq, heaterDesiredPending } from './contract.js'

describe('heaterCmdSeq', () => {
  it('reads reported.heater_desired_seq', () => {
    expect(heaterCmdSeq({ reported: { heater_desired_seq: 7 } })).toBe(7)
  })
  it('defaults to 0', () => {
    expect(heaterCmdSeq(null)).toBe(0)
    expect(heaterCmdSeq({ reported: {} })).toBe(0)
  })
})

describe('heaterDesiredPending', () => {
  it('true when desired.heater present', () => {
    expect(heaterDesiredPending({ desired: { heater: { on: 1 } } })).toBe(true)
  })
  it('false when absent', () => {
    expect(heaterDesiredPending({ desired: {} })).toBe(false)
    expect(heaterDesiredPending(null)).toBe(false)
  })
})

import { apuVersionLabel, apuFlashStateLabel } from './contract.js'

describe('apuVersionLabel', () => {
  // The STM32 reg 2 (apu_fw_version) is encoded major*10000 + minor*100 + patch.
  it('decodes the encoded register int', () => {
    expect(apuVersionLabel(10101)).toBe('1.1.1')   // v1.1.1
    expect(apuVersionLabel(10240)).toBe('1.2.40')  // v1.2.40
    expect(apuVersionLabel(20000)).toBe('2.0.0')
  })
  it('passes an already-human semver string through', () => {
    expect(apuVersionLabel('1.1.1')).toBe('1.1.1')
  })
  it('dashes null/0/NaN', () => {
    expect(apuVersionLabel(null)).toBe('—')
    expect(apuVersionLabel(0)).toBe('—')
    expect(apuVersionLabel(undefined)).toBe('—')
    expect(apuVersionLabel('nope')).toBe('—')
  })
})

describe('apuFlashStateLabel', () => {
  it('labels the known states', () => {
    expect(apuFlashStateLabel('idle').text).toBe('Idle')
    expect(apuFlashStateLabel('flashing').text).toBe('Flashing…')
    expect(apuFlashStateLabel('verifying').text).toBe('Verifying…')
    expect(apuFlashStateLabel('done').text).toBe('Done')
    expect(apuFlashStateLabel('failed').text).toBe('Failed')
  })
  it('flags in-progress vs terminal', () => {
    expect(apuFlashStateLabel('flashing').busy).toBe(true)
    expect(apuFlashStateLabel('verifying').busy).toBe(true)
    expect(apuFlashStateLabel('done').busy).toBe(false)
    expect(apuFlashStateLabel('failed').failed).toBe(true)
  })
  it('defaults empty/unknown to Idle', () => {
    expect(apuFlashStateLabel(null).text).toBe('Idle')
    expect(apuFlashStateLabel('weird').text).toBe('Idle')
  })
})

describe('chronological', () => {
  it('orders a newest-first series oldest-first for time-axis charts', () => {
    const out = chronological([{ ts: 3 }, { ts: 1 }, { ts: 2 }])
    expect(out.map((p) => p.ts)).toEqual([1, 2, 3])
  })
  it('does not mutate the input', () => {
    const src = [{ ts: 2 }, { ts: 1 }]
    chronological(src)
    expect(src.map((p) => p.ts)).toEqual([2, 1])
  })
  it('tolerates null', () => expect(chronological(null)).toEqual([]))
})

describe('fmt.counter', () => {
  it('plain count', () => expect(fmt.counter(42)).toBe('42'))
  it('flags a saturated uint16 counter', () => expect(fmt.counter(65535)).toBe('65535+'))
  it('dash on null', () => expect(fmt.counter(null)).toBe('—'))
})

describe('ageText', () => {
  it('seconds', () => expect(ageText(14000)).toBe('14s ago'))
  it('under 5s reads as just now', () => expect(ageText(2000)).toBe('just now'))
  it('minutes', () => expect(ageText(4 * 60000 + 5000)).toBe('4 min ago'))
  it('hours and minutes', () => expect(ageText((2 * 60 + 14) * 60000)).toBe('2 h 14 min ago'))
  it('whole hours', () => expect(ageText(3 * 3600000)).toBe('3 h ago'))
  it('days', () => expect(ageText(50 * 3600000)).toBe('2 d ago'))
  it('dash on null', () => expect(ageText(null)).toBe('—'))
})

describe('modeLabel', () => {
  it('prefers an active control mode', () => expect(modeLabel({ mode: 'engine', control_status: 'climate' })).toBe('Climate'))
  it('battery', () => expect(modeLabel({ mode: 'battery', control_status: 'idle' })).toBe('Battery charge'))
  it('off', () => expect(modeLabel({ mode: 'off', control_status: 'off' })).toBe('Off'))
  it('unknown strings are title-cased', () => expect(modeLabel({ mode: 'engine', control_status: 'idle' })).toBe('Engine'))
  it('dash when missing', () => expect(modeLabel(null)).toBe('—'))
})

describe('unitView', () => {
  const NOW = 1_000_000_000
  const base = { ts: NOW - 6000, error: 'none', error_n: 0, batt_v: 13.2, oil_ok: true,
    mode: 'off', control_status: 'off', engine_status: 'off', rpm: 0 }

  it('never reported -> Offline, in Needs attention', () => {
    for (const tele of [null, undefined]) {
      expect(unitView(tele, NOW)).toEqual({ tone: 'off', status: 'Offline', headline: 'No recent data',
        seen: '—', stale: true, attention: true })
    }
  })
  it('only an old APU link and no telemetry -> Offline / No recent data', () => {
    const link = { apu: 'down', since: null, heartbeat_ts: NOW - 5 * 60000 }
    expect(unitView({ link }, NOW)).toMatchObject({ tone: 'off', status: 'Offline', headline: 'No recent data' })
  })
  it('healthy and idle -> ok / Standby', () => {
    const v = unitView(base, NOW)
    expect(v).toMatchObject({ tone: 'ok', status: 'Standby', headline: 'APU off', seen: 'Reported 6s ago', attention: false, stale: false })
  })
  it('a program selected but engine off keeps the mode in the headline', () => {
    expect(unitView({ ...base, mode: 'battery', control_status: 'battery' }, NOW).headline).toBe('Battery charge · engine off')
  })
  it('engine running -> Running', () => {
    const v = unitView({ ...base, mode: 'engine', control_status: 'climate', engine_status: 'running', rpm: 2450 }, NOW)
    expect(v).toMatchObject({ tone: 'ok', status: 'Running', headline: 'Climate · engine running' })
  })
  it('fault -> err with the fault text as headline', () => {
    const v = unitView({ ...base, error: 'Low oil pressure', error_n: 1 }, NOW)
    expect(v).toMatchObject({ tone: 'err', status: 'Fault', headline: 'Low oil pressure', attention: true })
  })
  it('fault headline names the code, not the agent\'s raw label', () => {
    expect(unitView({ ...base, error: 'low_oil', error_n: 1 }, NOW).headline).toBe('Low oil pressure')
    expect(unitView({ ...base, error: 'starting_failure', error_n: 6 }, NOW).headline).toBe('Engine failed to start')
  })
  it('unknown fault code falls back to the raw label', () => {
    expect(unitView({ ...base, error: 'mystery', error_n: 42 }, NOW)).toMatchObject({ tone: 'err', headline: 'mystery' })
  })
  it('standby (code 7: truck engine on) is not a fault', () => {
    const v = unitView({ ...base, error: 'standby', error_n: 7, batt_v: 13.9 }, NOW)
    expect(v).toMatchObject({ tone: 'ok', status: 'Standby', headline: 'Truck engine on · APU on standby', attention: false })
  })
  it('standby still warns on low battery', () => {
    expect(unitView({ ...base, error: 'standby', error_n: 7, batt_v: 11.6 }, NOW)).toMatchObject({ tone: 'warn', headline: 'Low battery · 11.6 V' })
  })
  it('low battery -> warn', () => {
    const v = unitView({ ...base, batt_v: 11.6 }, NOW)
    expect(v).toMatchObject({ tone: 'warn', status: 'Warning', headline: 'Low battery · 11.6 V', attention: true })
  })
  it('low oil -> warn', () => {
    expect(unitView({ ...base, oil_ok: false }, NOW)).toMatchObject({ tone: 'warn', headline: 'Low oil pressure' })
  })
  it('stale outranks a fault: the values are old', () => {
    const v = unitView({ ...base, ts: NOW - (2 * 60 + 14) * 60000, error: 'Low oil pressure', error_n: 1 }, NOW)
    expect(v).toMatchObject({ tone: 'off', status: 'Offline', stale: true, attention: true,
      headline: 'Not reporting · last known values', seen: 'Last report 2 h 14 min ago' })
  })

  // The unit still reports (shadow heartbeat) but its APU controller is silent.
  const silent = (ago, link = {}) => ({ ...base, ts: NOW - ago,
    link: { apu: 'down', since: NOW - ago + 5000, heartbeat_ts: NOW - 8000, ...link } })

  it('APU silent, unit reporting -> err / No APU data, dated by the last APU data', () => {
    const v = unitView(silent((2 * 60 + 14) * 60000), NOW)
    expect(v).toMatchObject({ tone: 'err', status: 'No APU data', stale: true, attention: true,
      headline: 'APU stopped answering 2 h 14 min ago', seen: 'Unit reported 8s ago' })
  })
  it('APU silent with no telemetry in range -> dated by when the link dropped', () => {
    const v = unitView({ link: { apu: 'down', since: NOW - 3 * 86400000, heartbeat_ts: NOW - 8000 } }, NOW)
    expect(v).toMatchObject({ tone: 'err', status: 'No APU data', headline: 'APU stopped answering 3 d ago' })
  })
  it('APU silent, no dates at all -> plain headline', () => {
    expect(unitView({ link: { apu: 'down', since: null, heartbeat_ts: NOW - 8000 } }, NOW).headline).toBe('APU not answering')
  })
  it('unit itself silent too (old heartbeat) -> Offline', () => {
    expect(unitView(silent(10 * 60000, { heartbeat_ts: NOW - 5 * 60000 }), NOW).status).toBe('Offline')
  })
  it('fresh telemetry wins over a down link (one missed read)', () => {
    expect(unitView(silent(6000), NOW)).toMatchObject({ tone: 'ok', status: 'Standby' })
  })
  it('link ok but telemetry stale -> still Offline', () => {
    expect(unitView(silent(10 * 60000, { apu: 'ok' }), NOW).status).toBe('Offline')
  })
})

describe('apuSilent', () => {
  const NOW = 1_000_000_000
  it('down + fresh heartbeat', () => expect(apuSilent({ link: { apu: 'down', heartbeat_ts: NOW - 59000 } }, NOW)).toBe(true))
  it('down + old heartbeat', () => expect(apuSilent({ link: { apu: 'down', heartbeat_ts: NOW - 61000 } }, NOW)).toBe(false))
  it('down + no heartbeat', () => expect(apuSilent({ link: { apu: 'down', heartbeat_ts: null } }, NOW)).toBe(false))
  it('no link (older agent)', () => expect(apuSilent({ ts: NOW - 120000 }, NOW)).toBe(false))
  it('nothing', () => expect(apuSilent(undefined, NOW)).toBe(false))
})

describe('latestWithLink', () => {
  const link = { apu: 'down', since: 1, heartbeat_ts: 2 }
  it('latest only: unchanged', () => {
    const latest = { ts: 5, batt_v: 12 }
    expect(latestWithLink({ unit: 'A', latest, link: null })).toBe(latest)
  })
  it('link rides along on the telemetry', () => {
    expect(latestWithLink({ unit: 'A', latest: { ts: 5 }, link })).toEqual({ ts: 5, link })
  })
  it('link without telemetry still gives an object', () => {
    expect(latestWithLink({ unit: 'A', latest: null, link })).toEqual({ link })
  })
  it('neither: null', () => {
    expect(latestWithLink({ unit: 'A', latest: null })).toBe(null)
  })
})

describe('naming a fleet', () => {
  const fleets = [{ fleet_id: 'F-1', name: 'North' }, { fleet_id: 'F-2', name: 'South' }, { fleet_id: 'F-3', name: 'North' }]
  it('fleetFullName: name and ID, of a fleet or of a row in one', () => {
    expect(fleetFullName(fleets[0])).toBe('North (F-1)')
    expect(fleetFullName({ unit: 'A', fleet_id: 'F-1', fleet_name: 'North' })).toBe('North (F-1)')
    expect(fleetFullName({ fleet_id: 'F-1', name: null })).toBe('F-1')
  })
  it('fleetNamer: the ID too only for a name that several fleets have', () => {
    const name = fleetNamer(fleets)
    expect(fleets.map(name)).toEqual(['North (F-1)', 'South', 'North (F-3)'])
    expect(name({ fleet_id: 'F-9', fleet_name: null })).toBe('F-9')
    expect(name({ fleet_id: null, fleet_name: null })).toBeNull()
    expect(name(undefined)).toBeNull()
  })
  it('fleetNamer: rows alone tell too, and one fleet in many rows is one', () => {
    const rows = [{ fleet_id: 'F-1', fleet_name: 'North' }, { fleet_id: 'F-1', fleet_name: 'North' }, { fleet_id: null, fleet_name: null }]
    expect(fleetNamer(rows)(rows[0])).toBe('North')
    expect(fleetNamer([...rows, { fleet_id: 'F-3', fleet_name: 'North' }])(rows[0])).toBe('North (F-1)')
  })
  it('fleetNamer: a fleet that is not known yet is compared as well', () => {
    expect(fleetNamer(fleets)({ fleet_id: 'F-4', name: 'South' })).toBe('South (F-4)')
  })
})

describe('unitRowView', () => {
  const now = Date.now()
  it('without an answer there is no view, and after a failure one that is not Offline', () => {
    expect(unitRowView(undefined, false, now)).toBeUndefined()
    expect(unitRowView(undefined, true, now)).toMatchObject({ tone: 'none', status: "Couldn't load", attention: false })
  })
  it('an answer keeps its own view, failed poll or not', () => {
    for (const tele of [null, { ts: now, error_n: 0 }, { ts: now - 3600000, error_n: 0 }]) {
      expect(unitRowView(tele, true, now)).toEqual(unitView(tele, now))
    }
  })
  it('a query has failed until it has data, also while it is tried again', () => {
    expect(latestFailed({ data: undefined, isError: false, errorUpdateCount: 0 })).toBe(false)
    expect(latestFailed({ data: undefined, isError: true, errorUpdateCount: 1 })).toBe(true)
    expect(latestFailed({ data: undefined, isError: false, errorUpdateCount: 1 })).toBe(true)
    expect(latestFailed({ data: null, isError: true, errorUpdateCount: 2 })).toBe(false)
  })
})

describe('byAttention', () => {
  it('puts a unit that could not be loaded after offline and before healthy', () => {
    const tones = ['ok', 'none', 'off', 'err'].map((tone) => ({ view: { tone } }))
    expect(tones.sort(byAttention).map((r) => r.view.tone)).toEqual(['err', 'off', 'none', 'ok'])
  })
  it('orders fault, warning, offline, then healthy; stable within a tone', () => {
    const rows = [
      { id: 'a', view: { tone: 'ok' } }, { id: 'b', view: { tone: 'off' } },
      { id: 'c', view: { tone: 'err' } }, { id: 'd', view: { tone: 'warn' } },
      { id: 'e', view: { tone: 'ok' } }, { id: 'f', view: undefined },
    ]
    expect([...rows].sort(byAttention).map((r) => r.id)).toEqual(['c', 'd', 'b', 'a', 'e', 'f'])
  })
})

describe('faultInfo', () => {
  it('names a firmware error code and its severity', () => {
    expect(faultInfo({ fault: '0x0001' })).toMatchObject({ name: 'Low oil pressure', tone: 'err', severity: 'Critical' })
    expect(faultInfo({ fault: '0x0003' })).toMatchObject({ name: 'Low battery', tone: 'warn', severity: 'Warning' })
    expect(faultInfo({ fault: '0x0009' })).toMatchObject({ name: 'No engine RPM', tone: 'err' })
  })
  it('names the agent-only APU not responding code as critical', () => {
    expect(faultInfo({ fault: '0x0100' })).toMatchObject({ name: 'APU not responding', tone: 'err', severity: 'Critical', code: '0x0100' })
  })
  it('prefers the description the cloud recorded', () => {
    expect(faultInfo({ fault: '0x0001', description: 'Oil pressure switch open' }).name).toBe('Oil pressure switch open')
  })
  it('unknown codes fall back to the hex code as a warning', () => {
    expect(faultInfo({ fault: '0x4000' })).toMatchObject({ name: 'Fault 0x4000', tone: 'warn' })
  })
})

describe('activeFaults', () => {
  // The APU reports one error code at a time, so the newest event is its state.
  const ev = (min, fault, state = 'active') => ({ ts: 1_000_000_000 - min * 60000, fault, state })
  it('a fault with nothing after it is active', () => {
    expect(activeFaults([ev(4, '0x0001')]).map((f) => f.fault)).toEqual(['0x0001'])
  })
  it('a later no-fault event clears it', () => {
    expect(activeFaults([ev(1, '0x0000', 'cleared'), ev(30, '0x0001')])).toEqual([])
  })
  it('a later fault replaces it', () => {
    expect(activeFaults([ev(1, '0x0002'), ev(5, '0x0001')]).map((f) => f.fault)).toEqual(['0x0002'])
  })
  it('standby (truck engine on) is not an active fault', () => {
    expect(activeFaults([ev(1, '0x0007', 'standby'), ev(5, '0x0001')])).toEqual([])
    expect(activeFaults([ev(1, '0x0007', 'standby')])).toEqual([])
  })
  it('order of the input does not matter', () => {
    expect(activeFaults([ev(60, '0x0001'), ev(10, '0x0000', 'cleared'), ev(2, '0x0003')]).map((f) => f.fault)).toEqual(['0x0003'])
  })
  it('no events, no active faults', () => {
    expect(activeFaults([])).toEqual([])
    expect(activeFaults(undefined)).toEqual([])
  })
})

describe('reportView', () => {
  it('zero runtime is called out instead of presented as a result', () => {
    const v = reportView({ runtime_hrs: 0, fuel_saved_usd: 0, mtbf_hrs: 0, fault_events: 0 })
    expect(v.zeroRuntime).toBe(true)
  })
  it('MTBF reads "No faults" when there were none', () => {
    const v = reportView({ runtime_hrs: 120, fuel_saved_usd: 288, mtbf_hrs: 120, fault_events: 0 })
    expect(v.cards.find((c) => c.key === 'mtbf').value).toBe('No faults')
    expect(v.zeroRuntime).toBe(false)
  })
  it('formats runtime, savings and MTBF with captions', () => {
    const v = reportView({ runtime_hrs: 1240, fuel_saved_usd: 2976, mtbf_hrs: 310, fault_events: 4 })
    const by = Object.fromEntries(v.cards.map((c) => [c.key, c]))
    expect(by.runtime).toMatchObject({ value: '1,240', unit: 'h' })
    expect(by.savings.value).toBe('$2,976')
    expect(by.savings.caption).toMatch(/\$2\.40 per APU runtime hour/)
    expect(by.mtbf).toMatchObject({ value: '310', unit: 'h' })
    expect(by.faults.value).toBe('4')
  })
  it('missing totals -> dashes, not zeros', () => {
    const v = reportView(undefined)
    expect(v.cards.every((c) => c.value === '—')).toBe(true)
    expect(v.zeroRuntime).toBe(false)
  })
})

import { networkView, versionAtLeast } from './contract.js'

describe('versionAtLeast', () => {
  it('compares x.y.z numerically', () => {
    expect(versionAtLeast('1.2.82', '1.2.82')).toBe(true)
    expect(versionAtLeast('1.2.100', '1.2.82')).toBe(true)
    expect(versionAtLeast('1.3.0', '1.2.82')).toBe(true)
    expect(versionAtLeast(' 1.2.82 ', '1.2.82')).toBe(true)
    expect(versionAtLeast('1.2.81', '1.2.82')).toBe(false)
    expect(versionAtLeast('0.9.99', '1.2.82')).toBe(false)
  })
  it('false for a missing or unparseable version', () => {
    for (const v of [undefined, null, '', '1.2', '1.2.82-dev', 'abc']) {
      expect(versionAtLeast(v, '1.2.82')).toBe(false)
    }
  })
})

describe('networkView (shadow reported.network)', () => {
  const WIFI = { ip: '192.168.0.211', ssid: 'HomeNet', signal_dbm: -58 }
  const FW = '1.2.82'
  it('lists WiFi then Ethernet addresses, and the WiFi network with its signal', () => {
    const v = networkView({ wifi: WIFI, eth: { ip: '192.168.0.94' } }, FW)
    expect(v.addresses).toEqual([{ ip: '192.168.0.211', via: 'WiFi', primary: false }, { ip: '192.168.0.94', via: 'Ethernet', primary: false }])
    expect(v.wifi).toBe('HomeNet, −58 dBm')
  })
  it('WiFi only (eth null)', () => {
    const v = networkView({ wifi: WIFI, eth: null }, FW)
    expect(v.addresses).toEqual([{ ip: '192.168.0.211', via: 'WiFi', primary: false }])
  })
  it('Ethernet only (wifi null): no WiFi line', () => {
    const v = networkView({ wifi: null, eth: { ip: '192.168.0.94' } }, FW)
    expect(v.addresses).toEqual([{ ip: '192.168.0.94', via: 'Ethernet', primary: false }])
    expect(v.wifi).toBe(null)
  })
  it('WiFi joined but no address yet, or no signal reading', () => {
    expect(networkView({ wifi: { ip: null, ssid: 'HomeNet', signal_dbm: null }, eth: null }, FW))
      .toEqual({ addresses: [], wifi: 'HomeNet' })
  })
  it('puts the primary interface first and marks it', () => {
    const v = networkView({ wifi: WIFI, eth: { ip: '192.168.0.94' }, primary: 'eth' }, FW)
    expect(v.addresses).toEqual([
      { ip: '192.168.0.94', via: 'Ethernet', primary: true },
      { ip: '192.168.0.211', via: 'WiFi', primary: false },
    ])
    expect(networkView({ wifi: WIFI, eth: { ip: '192.168.0.94' }, primary: 'wifi' }, '1.2.83').addresses[0])
      .toEqual({ ip: '192.168.0.211', via: 'WiFi', primary: true })
  })
  it('no mark when primary is unknown, null, or another interface', () => {
    for (const primary of [undefined, null, 'other']) {
      const v = networkView({ wifi: WIFI, eth: { ip: '192.168.0.94' }, primary }, FW)
      expect(v.addresses.map((a) => [a.via, a.primary])).toEqual([['WiFi', false], ['Ethernet', false]])
    }
  })
  it('ignores a primary left in the shadow by newer firmware after a rollback', () => {
    for (const fw of ['1.2.81', undefined, null]) {
      const v = networkView({ wifi: WIFI, eth: { ip: '192.168.0.94' }, primary: 'wifi' }, fw)
      expect(v.addresses.map((a) => [a.via, a.primary])).toEqual([['WiFi', false], ['Ethernet', false]])
    }
  })
  it('older firmware (no network block) or nothing up', () => {
    expect(networkView(undefined, '1.2.70')).toEqual({ addresses: [], wifi: null })
    expect(networkView(null, FW)).toEqual({ addresses: [], wifi: null })
    expect(networkView({ wifi: null, eth: null }, FW)).toEqual({ addresses: [], wifi: null })
  })
})

describe('userStatusView', () => {
  it('maps Cognito and mock statuses', () => {
    expect(userStatusView('CONFIRMED')).toEqual({ label: 'Active', tone: 'ok' })
    expect(userStatusView('active')).toEqual({ label: 'Active', tone: 'ok' })
    expect(userStatusView('FORCE_CHANGE_PASSWORD')).toEqual({ label: 'Pending', tone: 'warn' })
    expect(userStatusView('invited')).toEqual({ label: 'Pending', tone: 'warn' })
    expect(userStatusView('DISABLED')).toEqual({ label: 'Disabled', tone: 'off' })
    expect(userStatusView('RESET_REQUIRED')).toEqual({ label: 'Reset required', tone: 'off' })
    expect(userStatusView('')).toEqual({ label: '—', tone: 'off' })
    expect(userStatusView(undefined)).toEqual({ label: '—', tone: 'off' })
  })
})

describe('assignableRoles', () => {
  it('lists roles the caller may assign', () => {
    expect(assignableRoles('fm').map(r => r.value)).toEqual(['fm', 'maint', 'eu'])
    expect(assignableRoles('admin').map(r => r.value)).toEqual(['admin', 'fm', 'maint', 'eu'])
    expect(assignableRoles('eu')).toEqual([])
    expect(assignableRoles('admin')[1].label).toBe('Fleet Manager')
  })
})

describe('rangeLabel / shortWhen', () => {
  it('labels ranges', () => {
    expect(rangeLabel('-1d')).toBe('Last 24 h')
    expect(rangeLabel('-7d')).toBe('Last 7 days')
    expect(rangeLabel('-30d')).toBe('Last 30 days')
    expect(rangeLabel('-5d')).toBe('-5d')
  })
  it('formats a short timestamp', () => {
    expect(shortWhen(new Date(2026, 9, 20, 21, 37).getTime())).toBe('Oct 20, 9:37 PM')
    expect(shortWhen(null)).toBe('—')
    expect(shortWhen(undefined)).toBe('—')
  })
})

describe('faultStateView', () => {
  it('maps event state to label and tone', () => {
    expect(faultStateView({ state: 'cleared' }, { tone: 'err' })).toEqual({ label: 'Cleared', tone: 'ok' })
    expect(faultStateView({ state: 'active' }, { tone: 'err' })).toEqual({ label: 'Active', tone: 'err' })
    expect(faultStateView({ state: 'active' }, { tone: 'warn' })).toEqual({ label: 'Active', tone: 'warn' })
    expect(faultStateView({ state: 'standby' }, { tone: 'warn' })).toEqual({ label: 'Standby', tone: 'off' })
    expect(faultStateView({ state: 'x' }, { tone: 'err' })).toEqual({ label: 'x', tone: 'off' })
    expect(faultStateView({}, { tone: 'err' })).toEqual({ label: '—', tone: 'off' })
  })
})

describe('toneCounts / filterRows', () => {
  const rows = [
    { u: { unit: 'TRUCK-001' }, view: { tone: 'err' } },
    { u: { unit: 'TRUCK-002', fleet_id: 'FLEET-001' }, view: { tone: 'ok' } },
    { u: { unit: 'APU-9' }, view: { tone: 'ok' } },
    { u: { unit: 'LOADING' }, view: undefined },
  ]
  it('counts by tone and skips rows without a view', () => {
    expect(toneCounts(rows)).toEqual({ err: 1, warn: 0, off: 0, ok: 2 })
  })
  it('filters by tone', () => {
    expect(filterRows(rows, { tone: 'ok', q: '' }).map(r => r.u.unit)).toEqual(['TRUCK-002', 'APU-9'])
  })
  it('matches unit text ignoring case, and keeps view-less rows when tone is null', () => {
    expect(filterRows(rows, { tone: null, q: ' truck-00 ' }).map(r => r.u.unit)).toEqual(['TRUCK-001', 'TRUCK-002'])
    expect(filterRows(rows, { tone: null, q: '' })).toHaveLength(4)
  })
  it('matches fleet_id', () => {
    expect(filterRows(rows, { tone: null, q: 'fleet-001' }).map(r => r.u.unit)).toEqual(['TRUCK-002'])
  })
  it('matches fleet_name', () => {
    const named = [{ u: { unit: 'T-1', fleet_id: 'FLEET-001', fleet_name: 'Northbound Freight' } },
      { u: { unit: 'T-2', fleet_id: null, fleet_name: null } }]
    expect(filterRows(named, { tone: null, q: 'northbound' }).map(r => r.u.unit)).toEqual(['T-1'])
  })
})

describe('fleetFaultRows', () => {
  const results = [
    { unit: 'A', faults: [
      { ts: 3000, fault: '0x0001', state: 'active' },
      { ts: 1000, fault: '0x0003', state: 'active' },
      { ts: 2000, fault: '0x0000', state: 'cleared' },
    ] },
    { unit: 'B', error: new Error('boom') },
    { unit: 'C', faults: [{ ts: 2500, fault: '0x0003', state: 'active' }] },
  ]
  it('collects active faults per unit, newest first, and the failed units', () => {
    const r = fleetFaultRows(results)
    expect(r.active.map((x) => x.unit)).toEqual(['A', 'C'])
    expect(r.active[0].fault).toBe('0x0001')
    expect(r.failed).toEqual(['B'])
  })
  it('merges the log across units, newest first', () => {
    const r = fleetFaultRows(results)
    expect(r.log.map((x) => x.ts)).toEqual([3000, 2500, 2000, 1000])
    expect(r.log[1].unit).toBe('C')
  })
  it('a single failure with one critical active gives one active row', () => {
    const r = fleetFaultRows([{ unit: 'A', faults: [{ ts: 1, fault: '0x0001', state: 'active' }] }, { unit: 'B', error: 'x' }])
    expect(r.active).toHaveLength(1)
    expect(r.active[0].unit).toBe('A')
    expect(r.failed).toEqual(['B'])
  })
})

describe('severityCounts', () => {
  it('counts all, critical and warning rows', () => {
    expect(severityCounts([{ fault: '0x0001' }, { fault: '0x0003' }])).toEqual({ all: 2, err: 1, warn: 1 })
  })
})

describe('reportRangeText', () => {
  it('shows the year once at the end', () => {
    expect(reportRangeText('-7d', new Date(2026, 9, 20, 12))).toBe('Oct 13 – Oct 20, 2026 · real units only')
  })
  it('carries both years across a year boundary', () => {
    expect(reportRangeText('-7d', new Date(2026, 0, 4, 12))).toBe('Dec 28, 2025 – Jan 4, 2026 · real units only')
  })
  it('handles 24 h and 30 days', () => {
    expect(reportRangeText('-1d', new Date(2026, 9, 20, 12))).toBe('Oct 19 – Oct 20, 2026 · real units only')
    expect(reportRangeText('-30d', new Date(2026, 9, 20, 12))).toBe('Sep 20 – Oct 20, 2026 · real units only')
  })
})

import { boardView } from './contract.js'

describe('boardView', () => {
  it('names the board, its serial and where the unit name lives', () => {
    expect(boardView({ model: 'EcoFleet EF-MX8MM Cortex Controller', board: 'r1', soc_serial: '092FAA09DAC286A5', name_source: 'eeprom' }))
      .toBe('EF-MX8MM (r1) · 092FAA09DAC286A5 · name stored on the board')
    expect(boardView({ model: 'Variscite DART-MX8M-MINI on DT8MCustomBoard 2.x and above', board: 'devkit', soc_serial: '27163209DABC09FF', name_source: 'data' }))
      .toBe('Variscite DART-MX8M-MINI on DT8MCustomBoard 2.x and above (devkit) · 27163209DABC09FF · name stored on /data')
  })

  it('says when no name was set (fallback names)', () => {
    expect(boardView({ soc_serial: 'X', name_source: 'soc-serial' })).toBe('X · no name set')
    expect(boardView({ model: 'M', name_source: 'mac' })).toBe('M · no name set')
    expect(boardView({ model: 'M', name_source: 'none' })).toBe('M · no name set')
  })

  it('leaves out an unknown name source', () => {
    expect(boardView({ model: 'M', board: 'r2', name_source: 'later-thing' })).toBe('M (r2)')
  })

  it('is null when the unit does not report a board', () => {
    expect(boardView(undefined)).toBeNull()
    expect(boardView(null)).toBeNull()
    expect(boardView({})).toBeNull()
    expect(boardView({ board: 'r1', name_source: 'eeprom' })).toBeNull()
  })
})

describe('fleetLabel', () => {
  it('is the name, else the id, else null', () => {
    expect(fleetLabel({ fleet_id: 'FLEET-001', fleet_name: 'Northbound Freight' })).toBe('Northbound Freight')
    expect(fleetLabel({ fleet_id: 'FLEET-001', fleet_name: null })).toBe('FLEET-001')
    expect(fleetLabel({ fleet_id: null, fleet_name: null })).toBeNull()
    expect(fleetLabel(undefined)).toBeNull()
  })
})

describe('noUnitsText', () => {
  it('tells an end user to ask their fleet manager', () => {
    expect(noUnitsText('eu')).toBe('No APU is assigned to you yet. Ask your fleet manager.')
  })
  it('tells a fleet manager and maintenance the fleet is empty', () => {
    expect(noUnitsText('fm')).toBe('No APUs in this fleet yet.')
    expect(noUnitsText('maint')).toBe('No APUs in this fleet yet.')
  })
  it('tells an admin how units show up', () => {
    expect(noUnitsText('admin')).toBe('No units found. Fleet data appears once a device connects to IoT Core and sends telemetry.')
  })
  it('treats an unknown role as an end user, as the API does', () => {
    expect(noUnitsText(undefined)).toBe(noUnitsText('eu'))
  })
})
