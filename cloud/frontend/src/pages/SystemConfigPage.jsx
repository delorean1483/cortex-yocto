import { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { IconClockHour4, IconPower, IconInfoCircle, IconAlertTriangle } from '@tabler/icons-react'
import { useShadow, useUnitLatest, useSetConfig } from '../data/hooks.js'
import { useSelectedUnit } from '../data/useSelectedUnit.js'
import { useAuth } from '../contexts/AuthContext.jsx'
import { useCan } from '../components/RoleGate.jsx'
import { unitView, apuVersionLabel, isDemoUnit } from '../api/contract.js'
import { INTERVAL_CHOICES, intervalStatus, supportsRemoteReboot, REBOOT_MIN_FW } from '../api/settings.js'
import UnitPicker from '../components/UnitPicker.jsx'
import NoUnits from '../components/NoUnits.jsx'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import FleetAssignment from '../components/FleetAssignment.jsx'

const STATUS_BADGE = {
  pending: { text: 'Pending', cls: 't-warn' },
  unconfirmed: { text: 'Not confirmed', cls: 't-err' },
  confirmed: { text: 'Confirmed by unit', cls: 't-ok' },
}

function Row({ label, children }) {
  return (
    <div className="rd">
      <span className="rl">{label}</span>
      <span className="rv sm">{children}</span>
    </div>
  )
}

export default function SystemConfigPage() {
  const { role } = useAuth()
  const { units, unit, setUnit, error: unitsError, empty } = useSelectedUnit()
  const [picks, setPicks] = useState(0)
  if (unitsError) return <NoUnits error={unitsError} />

  const pick = (next) => { setUnit(next); setPicks((n) => n + 1) }

  return (
    <>
      {empty ? <NoUnits /> : (
        <div className="toolbar">
          <UnitPicker units={units} value={unit} onChange={pick} />
          <span style={{ fontSize: 14, color: 'var(--color-text-tertiary)' }}>Settings apply to one unit at a time.</span>
        </div>
      )}
      {unit && <UnitSettings key={unit} unit={unit} />}
      {/* Starts over when a unit is picked, but not when the list changes: its
          forms are also for units that aren't listed yet. */}
      {role === 'admin' && (unit || empty) && (
        <FleetAssignment key={picks} unit={unit} units={units} onUnitAdded={setUnit} />
      )}
    </>
  )
}

// One instance per unit: its choices, confirmations and the results of its
// requests end with it.
function UnitSettings({ unit }) {
  const navigate = useNavigate()
  const { data: shadow } = useShadow(unit)
  const { data: tele } = useUnitLatest(unit)
  const setConfig = useSetConfig()
  const intervalCan = useCan('config')
  const rebootCan = useCan('ota')
  const isDemo = isDemoUnit(unit)

  const reported = shadow?.reported?.poll_interval_s
  const [choice, setChoice] = useState(null)
  const [request, setRequest] = useState(null) // { value, sentAt }
  const [confirmInterval, setConfirmInterval] = useState(null) // the seconds being confirmed
  const [confirmReboot, setConfirmReboot] = useState(false)
  const [msg, setMsg] = useState(null)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(t) }, [])

  const status = intervalStatus({ reported, requested: request?.value ?? null, sentAt: request?.sentAt ?? null, now })
  const selectedChoice = choice ?? (INTERVAL_CHOICES.includes(Number(reported)) ? Number(reported) : null)
  const outside = reported != null && !INTERVAL_CHOICES.includes(Number(reported))

  const intervalDisabled = choice == null || choice === Number(reported) || setConfig.isPending
    || (status === 'pending' && choice === request?.value)

  const sendInterval = () => {
    const value = confirmInterval
    setConfirmInterval(null)
    setConfig.mutate({ unit, config: { poll_interval_s: value } }, {
      onSuccess: () => { setRequest({ value, sentAt: Date.now() }); setMsg(null) },
      onError: (e) => setMsg({ ok: false, text: `Couldn't change the interval: ${e.message}` }),
    })
  }

  const sendReboot = () => {
    setConfirmReboot(false)
    setConfig.mutate({ unit, config: { reboot: true } }, {
      onSuccess: () => setMsg({ ok: true, text: 'Reboot requested. The unit will be offline for about 1–2 minutes.' }),
      onError: (e) => setMsg({ ok: false, text: `Couldn't request a reboot: ${e.message}` }),
    })
  }
  const imageFw = shadow?.reported?.firmware_version
  // Why a setting can't be used now, or '': its section and its open
  // confirmation both go by it.
  const demoReason = isDemo ? "Demo units can't be configured." : ''
  const intervalReason = demoReason || intervalCan.reason
  const rebootHidden = demoReason || rebootCan.reason
  const imageReason = supportsRemoteReboot(imageFw) ? ''
    : `Needs system image ${REBOOT_MIN_FW} or newer. ${unit} is on ${imageFw || 'an unknown version'}.`

  return (
    <>
      {demoReason && <div className="notice">{demoReason}</div>}
      {msg && <div role="status" className={msg.ok ? 'msg-ok' : 'msg-err'}>{msg.text}</div>}

      <div className="ov-layout">
        <div className="ov-groups" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>
          <section className="group" aria-labelledby="int-h">
            <h2 id="int-h" className="group-hd" style={{ margin: 0 }}>
              <IconClockHour4 size={18} aria-hidden="true" /> Reporting interval
            </h2>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 22, fontWeight: 500 }}>
                {reported != null ? `Every ${reported} seconds` : 'Not reported yet'}
              </span>
              {status !== 'idle' && (
                <span role="status" className={`badge badge-sm ${STATUS_BADGE[status].cls}`}>{STATUS_BADGE[status].text}</span>
              )}
            </div>
            {outside && <div className="stat-cap">This interval was set outside this page.</div>}
            <p style={{ margin: 0, fontSize: 15, color: 'var(--color-text-secondary)' }}>
              How often the unit reads the APU and sends telemetry. Shorter intervals give fresher data but add database load.
            </p>

            {!intervalReason && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                <div className="seg" role="radiogroup" aria-label="Reporting interval">
                  {INTERVAL_CHOICES.map((s) => (
                    <label key={s}>
                      <input type="radio" name="poll-interval" value={s}
                        checked={selectedChoice === s} onChange={() => setChoice(s)} />
                      {s} s
                    </label>
                  ))}
                </div>
                <button className="btn btn-primary" onClick={() => setConfirmInterval(choice)}
                  disabled={intervalDisabled}>
                  Change interval
                </button>
                {intervalDisabled && <span className="stat-cap">Pick a new value to enable</span>}
              </div>
            )}
          </section>

          {!rebootHidden && (
            <section className="group" aria-labelledby="reboot-h">
              <h2 id="reboot-h" className="group-hd" style={{ margin: 0 }}>
                <IconPower size={18} aria-hidden="true" /> Restart
              </h2>
              <p style={{ margin: 0, fontSize: 14, color: 'var(--color-text-secondary)' }}>
                Restarts the unit's computer. The APU controller keeps running.
              </p>
              {imageReason && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', background: 'var(--warn-soft)', color: 'var(--warn)', borderRadius: 8, padding: '12px 14px', fontSize: 14 }}>
                  <IconAlertTriangle size={18} aria-hidden="true" />
                  <span style={{ flex: 1 }}>{imageReason}</span>
                  <button className="btn btn-sm" onClick={() => navigate(`/units/${encodeURIComponent(unit)}?tab=firmware`)}>Go to Firmware</button>
                </div>
              )}
              <div>
                <button className="btn btn-red" onClick={() => setConfirmReboot(true)}
                  disabled={!!imageReason || setConfig.isPending}>Reboot unit</button>
              </div>
            </section>
          )}
        </div>

        <div className="ov-side">
          <section className="group" aria-labelledby="info-h">
            <h2 id="info-h" className="group-hd" style={{ margin: 0 }}>
              <IconInfoCircle size={18} aria-hidden="true" /> Unit info
            </h2>
            <div>
              <Row label="System image">{shadow?.reported?.firmware_version || '—'}</Row>
              <Row label="APU firmware">{apuVersionLabel(tele?.apu_fw_version)}</Row>
              <Row label="Last report">{tele ? unitView(tele, now).seen : '—'}</Row>
              {shadow?.reported?.ota_status && shadow.reported.ota_status !== 'idle' && (
                <Row label="Update status">{shadow.reported.ota_status}</Row>
              )}
            </div>
          </section>
        </div>
      </div>

      <ConfirmDialog
        open={confirmInterval != null}
        title={`Change reporting interval to ${confirmInterval} s?`}
        body={`${unit} will read the APU and send telemetry every ${confirmInterval} seconds.`}
        confirmLabel="Change interval"
        confirmDisabled={intervalReason}
        pending={setConfig.isPending}
        onConfirm={sendInterval}
        onCancel={() => setConfirmInterval(null)}
      />
      <ConfirmDialog
        open={confirmReboot}
        title={`Reboot ${unit}?`}
        body="The unit restarts via a cold power cycle and will be offline for about 1–2 minutes."
        confirmLabel="Reboot"
        confirmDisabled={rebootHidden || imageReason}
        danger
        pending={setConfig.isPending}
        onConfirm={sendReboot}
        onCancel={() => setConfirmReboot(false)}
      />
    </>
  )
}
