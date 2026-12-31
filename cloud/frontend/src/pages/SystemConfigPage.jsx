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
import { useConfirm } from '../components/useConfirm.js'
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
      <UnitSettings unit={unit} />
      {/* Starts over when a unit is picked, but not when the list changes: its
          forms are also for units that aren't listed yet. */}
      {role === 'admin' && (unit || empty) && (
        <FleetAssignment key={picks} unit={unit} units={units} onUnitAdded={setUnit} />
      )}
    </>
  )
}

// `unit` is null without a listed one. When it changes, a running request keeps
// its dialog; what was chosen and done is kept with the unit it was for, and
// shown only with that one.
function UnitSettings({ unit }) {
  const navigate = useNavigate()
  const { data: shadow } = useShadow(unit)
  const { data: tele } = useUnitLatest(unit)
  const setConfig = useSetConfig()
  const intervalCan = useCan('config')
  const rebootCan = useCan('ota')
  const isDemo = !!unit && isDemoUnit(unit)

  const reported = shadow?.reported?.poll_interval_s
  const [chosen, setChosen] = useState(null)       // { unit, value }: the seconds picked
  const [requested, setRequested] = useState(null) // { unit, value, sentAt }: the last interval sent
  const [rebooting, setRebooting] = useState(null) // the unit whose reboot was requested
  const own = (kept) => (kept?.unit === unit ? kept : null)
  const choice = own(chosen)?.value ?? null
  const request = own(requested)
  const confirm = useConfirm(setConfig, (what) => what.unit === unit)
  const { asked } = confirm // { unit, interval } or { unit, reboot: true }
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(t) }, [])

  const status = intervalStatus({ reported, requested: request?.value ?? null, sentAt: request?.sentAt ?? null, now })
  const selectedChoice = choice ?? (INTERVAL_CHOICES.includes(Number(reported)) ? Number(reported) : null)
  const outside = reported != null && !INTERVAL_CHOICES.includes(Number(reported))

  const intervalDisabled = choice == null || choice === Number(reported) || setConfig.isPending
    || (status === 'pending' && choice === request?.value)

  const send = () => {
    const { unit: to, interval, reboot } = asked
    setRebooting(null)
    confirm.send({ unit: to, config: reboot ? { reboot: true } : { poll_interval_s: interval } }, () => {
      if (reboot) setRebooting(to)
      else setRequested({ unit: to, value: interval, sentAt: Date.now() })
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
  // The reasons are the shown unit's, so they can't clear a dialog for another.
  const sendReason = !asked ? ''
    : asked.unit !== unit ? `${asked.unit} is no longer the unit shown here, so this can't be sent.`
      : asked.reboot ? rebootHidden || imageReason : intervalReason

  const dialog = asked && (
    <ConfirmDialog
      {...confirm.dialog}
      title={asked.reboot ? `Reboot ${asked.unit}?` : `Change reporting interval to ${asked.interval} s?`}
      body={asked.reboot ? 'The unit restarts via a cold power cycle and will be offline for about 1–2 minutes.'
        : `${asked.unit} will read the APU and send telemetry every ${asked.interval} seconds.`}
      confirmLabel={asked.reboot ? 'Reboot' : 'Change interval'}
      confirmDisabled={sendReason}
      danger={asked.reboot}
      onConfirm={send}
    />
  )
  if (!unit) return dialog

  return (
    <>
      {demoReason && <div className="notice">{demoReason}</div>}
      {rebooting === unit && (
        <div role="status" className="msg-ok">Reboot requested. The unit will be offline for about 1–2 minutes.</div>
      )}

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
                        checked={selectedChoice === s} onChange={() => setChosen({ unit, value: s })} />
                      {s} s
                    </label>
                  ))}
                </div>
                <button className="btn btn-primary" onClick={() => confirm.ask({ unit, interval: choice })}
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
                <button className="btn btn-red" onClick={() => confirm.ask({ unit, reboot: true })}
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

      {dialog}
    </>
  )
}
