import { useState } from 'react'
import {
  IconAlertTriangle, IconAlertCircle, IconCircleCheck, IconWifiOff,
  IconBattery2, IconTemperature, IconGauge, IconFlame,
} from '@tabler/icons-react'
import {
  fmt, apuVersionLabel, unitView, modeLabel, engineRunning, heaterStateLabel,
  heaterExt, heaterPhaseLabel, networkView, boardView, isStandby,
} from '../../api/contract.js'
import { useCommand, useShadow } from '../../data/hooks.js'
import { useCan } from '../../components/RoleGate.jsx'
import ConfirmDialog from '../../components/ConfirmDialog.jsx'
import ApuControls from './ApuControls.jsx'
import NoTelemetry from './NoTelemetry.jsx'

const TONE_ICON = { err: IconAlertTriangle, warn: IconAlertCircle, ok: IconCircleCheck, off: IconWifiOff }
const TONE_TEXT = { err: 'var(--err)', warn: 'var(--warn)' }

function rpmText(v) {
  return v == null ? '—' : `${Math.round(Number(v)).toLocaleString('en-US')} rpm`
}

// Banner copy: what is wrong (or what the unit is doing), then the context an
// operator needs to act on it, plus the tab that has the detail.
function bannerCopy(tele, view) {
  const running = engineRunning(tele)
  const engine = `engine ${running ? `running at ${rpmText(tele.rpm)}` : 'off'} · cabin ${fmt.tempF(tele.cabin_temp_f)}`
  const context = `Mode ${modeLabel(tele).toLowerCase()} · ${engine}`
  // No ts: only the APU-link report, so there are no values to speak of.
  const empty = tele.ts == null
  if (view.status === 'No APU data') return { title: view.headline,
    sub: `The unit is online but its APU controller is not answering. ${empty ? '' : 'Values below are the last ones received. '}Check the APU controller’s power and its cable to the unit.`,
    tab: ['history', 'View history'] }
  if (empty) return { title: view.headline, sub: 'No telemetry has been received from this unit recently.',
    tab: ['history', 'View history'] }
  if (view.stale) return { title: 'Offline: not reporting', sub: 'Values below are the last ones received.', tab: ['history', 'View history'] }
  if (view.tone === 'err') return { title: view.headline, sub: context, tab: ['history', 'View fault history'] }
  if (view.tone === 'warn') return { title: `Warning: ${view.headline}`, sub: context, tab: ['telemetry', 'View telemetry'] }
  // Healthy: the title already names the mode.
  const doing = isStandby(tele) ? 'truck engine on'
    : modeLabel(tele) === 'Off' && !running ? 'APU off' : modeLabel(tele)
  return { title: `${view.status}: ${doing}`, sub: engine.charAt(0).toUpperCase() + engine.slice(1), tab: ['telemetry', 'View telemetry'] }
}

function Row({ label, children, sm, color }) {
  return (
    <div className="rd">
      <span className="rl">{label}</span>
      <span className={`rv${sm ? ' sm' : ''}`} style={color ? { color } : undefined}>{children}</span>
    </div>
  )
}

function Group({ id, title, Icon, badge, children }) {
  return (
    <section className="group" aria-labelledby={id}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <h3 id={id} className="group-hd" style={{ margin: 0 }}>
          {Icon && <Icon size={18} aria-hidden="true" />}
          {title}
        </h3>
        {badge && <span style={{ marginLeft: 'auto' }}>{badge}</span>}
      </div>
      <div>{children}</div>
    </section>
  )
}

function HeaterToggle({ tele, unit, isDemo, offline }) {
  const command = useCommand()
  const { allowed, reason } = useCan('heater')
  const [confirm, setConfirm] = useState(null) // { unit, on } as when it opened; `on` is what to switch to
  const ext = heaterExt(tele)
  const fault = ext && !!tele.heater_fault
  const on = ext ? !['off', 'fault', 'detecting'].includes(tele.heater_phase) : tele.heater_state !== 'off'
  // Same offline rule as the APU starts: never queue an ignition. A latched
  // coprocessor fault must be cleared (Heater tab) before a start.
  const disabled = !allowed || isDemo || (!on && (offline || fault))
  const title = !allowed ? reason : isDemo ? 'Demo units cannot be controlled.'
    : (fault && !on) ? 'Clear the heater fault (Heater tab) before starting.' : undefined

  return (
    <>
      <button className="btn btn-lg" disabled={disabled} title={title} onClick={() => setConfirm({ unit, on: !on })}>
        {on ? 'Turn heater off' : 'Turn heater on'}
      </button>
      <ConfirmDialog
        open={!!confirm}
        title={confirm?.on ? 'Turn heater ON' : 'Turn heater OFF'}
        body={`${confirm?.on ? 'Start' : 'Stop'} the diesel heater on ${confirm?.unit}?`}
        confirmLabel="Send"
        pending={command.isPending}
        onConfirm={() => command.mutate({ unit: confirm.unit, body: { heater: { on: confirm.on ? 1 : 0 } } }, { onSettled: () => setConfirm(null) })}
        onCancel={() => setConfirm(null)}
      />
    </>
  )
}

export default function OverviewTab({ tele: latest, unit, isDemo, onOpenTab }) {
  const { data: shadow } = useShadow(unit)
  if (latest === undefined) return <NoTelemetry pending />
  const tele = latest ?? {}   // a unit that never reported: no values

  const view = unitView(tele)
  const net = networkView(shadow?.reported?.network, shadow?.reported?.firmware_version)
  const boardText = boardView(shadow?.reported?.board)
  const copy = bannerCopy(tele, view)
  const Icon = TONE_ICON[view.tone]
  const lowBatt = tele.batt_v != null && Number(tele.batt_v) < 12
  const heater = tele.heater_present

  return (
    <>
      <section aria-label="Unit status" className={`banner b-${view.tone}`}>
        <Icon size={24} aria-hidden="true" style={{ color: TONE_TEXT[view.tone] || 'var(--color-text-secondary)', flexShrink: 0 }} />
        <div className="banner-body">
          <h2 className="banner-title" style={{ margin: 0, color: TONE_TEXT[view.tone] || 'var(--color-text-primary)' }}>{copy.title}</h2>
          <span className="banner-sub">{copy.sub}</span>
        </div>
        {copy.tab && onOpenTab && (
          <button className="btn" onClick={() => onOpenTab(copy.tab[0])}>{copy.tab[1]}</button>
        )}
      </section>

      <div className="ov-layout">
        <div className="ov-groups">
          <Group id="g-power" title="Power" Icon={IconBattery2}>
            <Row label="Battery" color={lowBatt ? 'var(--warn)' : undefined}>{fmt.volts(tele.batt_v)}</Row>
            <Row label="Ignition">{tele.ignition == null ? '—' : tele.ignition ? 'On' : 'Off'}</Row>
            <Row label="Mode">{modeLabel(tele)}</Row>
          </Group>
          <Group id="g-climate" title="Climate" Icon={IconTemperature}>
            <Row label="Cabin">{fmt.tempF(tele.cabin_temp_f)}</Row>
            <Row label="Setpoint">{fmt.tempF(tele.clmt_setpoint_f)}</Row>
            <Row label="Outside">{fmt.tempF(tele.ext_temp_f)}</Row>
            <Row label="Fan">{fmt.pct(tele.fan_speed)}{tele.fan_auto ? ' · auto' : ''}</Row>
          </Group>
          <Group id="g-engine" title="Engine" Icon={IconGauge}>
            <Row label="Speed">{rpmText(tele.rpm)}</Row>
            <Row label="Oil pressure" color={tele.oil_ok === false ? 'var(--err)' : 'var(--ok)'}>
              {tele.oil_ok == null ? '—' : tele.oil_ok ? 'OK' : 'Low'}
            </Row>
            <Row label="Engine hours">{fmt.hours(tele.engine_hrs)}</Row>
          </Group>
          {heater && (
            <Group id="g-heater" title="Diesel heater" Icon={IconFlame}
              badge={tele.heater_comms_ok ? null : <span className="badge badge-sm t-warn">No comms</span>}>
              <Row label="State" color={heaterExt(tele) && tele.heater_fault ? 'var(--err)' : undefined}>
                {heaterExt(tele) ? heaterPhaseLabel(tele.heater_phase) : heaterStateLabel(tele.heater_state)}
              </Row>
              {heaterExt(tele) && tele.heater_control === 'setpoint'
                ? <Row label="Setpoint">{fmt.tempF(tele.heater_setpoint_f)}</Row>
                : <Row label="Level">{tele.heater_target_level == null ? '—' : `${tele.heater_target_level} of 10`}</Row>}
              {/* 255 = coprocessor fault without a vendor code: shown by State */}
              {Number(tele.heater_error) !== 0 && !(heaterExt(tele) && tele.heater_fault && Number(tele.heater_error) === 255) &&
                <Row label="Error code" color="var(--err)">{tele.heater_error}</Row>}
            </Group>
          )}
        </div>

        <div className="ov-side">
          <section className="group" aria-labelledby="g-actions">
            <h3 id="g-actions" className="group-hd" style={{ margin: 0 }}>Quick actions</h3>
            <ApuControls tele={tele} unit={unit} isDemo={isDemo} offline={view.stale} stacked
              extra={heater ? <HeaterToggle tele={tele} unit={unit} isDemo={isDemo} offline={view.stale} /> : null} />
          </section>
          <Group id="g-info" title="Unit info">
            <Row label="Machine hours" sm>{fmt.hours(tele.machine_hrs)}</Row>
            <Row label="Oil hours" sm>{fmt.hours(tele.oil_hrs)}</Row>
            <Row label="APU firmware" sm>{apuVersionLabel(tele.apu_fw_version)}</Row>
            <Row label="System image" sm>{shadow?.reported?.firmware_version || '—'}</Row>
            {boardText && <Row label="Board" sm>{boardText}</Row>}
            <Row label="IP address" sm>
              {net.addresses.length
                ? net.addresses.map((a) => (
                    <span key={a.via} style={{ display: 'block' }}>{`${a.ip} (${a.via}${a.primary ? ', primary' : ''})`}</span>
                  ))
                : '—'}
            </Row>
            <Row label="WiFi" sm>{net.wifi || '—'}</Row>
          </Group>
        </div>
      </div>
    </>
  )
}
