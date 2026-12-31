import { useState } from 'react'
import { IconInfoCircle } from '@tabler/icons-react'
import { useCommand } from '../../data/hooks.js'
import { useCan } from '../../components/RoleGate.jsx'
import ConfirmDialog from '../../components/ConfirmDialog.jsx'
import { startBlock } from './gates.js'

// APU start/stop buttons + crank confirmation, shared by the Remote tab and
// the Overview's Quick actions. `offline` (stale telemetry) blocks the starts
// (why: gates.js), also in a confirmation that is already open. Stop stays
// available — a queued stop is always safe.
export default function ApuControls({ tele, unit, isDemo, offline = false, stacked = false, extra = null }) {
  const command = useCommand()
  const { allowed, reason } = useCan('apu')
  const [confirm, setConfirm] = useState(null) // { unit, title, body, cmd, danger }

  const disabledReason = isDemo ? 'Demo units can’t be controlled. Actions are shown for reference.' : allowed ? '' : reason
  const disabled = !!disabledReason
  const startReason = disabledReason || startBlock(tele, offline)
  // The remote command sets the APU op-state (firmware mode reg): climate /
  // battery / stop. A button that wouldn't change state is disabled — but
  // switching between climate and battery while running is allowed, so the
  // guard keys on the reported mode, not a single running flag.
  const mode = tele && tele.mode

  const ask = (title, body, cmd, danger) => setConfirm({ unit, title, body, cmd, danger })
  const run = () => command.mutate({ unit: confirm.unit, body: confirm.cmd }, { onSettled: () => setConfirm(null) })

  const note = startReason || 'Every action asks you to confirm before it is sent to the unit.'

  // Why the buttons are dead leads the block, so it is read before them.
  const noteAbove = stacked && !!startReason
  const noteEl = (
    <div className={noteAbove ? 'actions-note notice' : 'actions-note'}
      style={noteAbove ? { marginBottom: 10, alignItems: 'flex-start' } : { marginTop: 10, fontSize: 13, lineHeight: 1.45, color: 'var(--color-text-tertiary)' }}>
      {noteAbove && <IconInfoCircle size={18} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />}
      {note}
    </div>
  )

  return (
    <>
      {noteAbove && noteEl}
      <div className={stacked ? 'actions' : 'bbar'} title={disabled ? disabledReason : undefined}
        style={stacked ? { display: 'flex', flexDirection: 'column', gap: 8 } : undefined}>
        <button className={`btn btn-primary${stacked ? ' btn-lg' : ''}`} disabled={!!startReason || mode === 'climate'}
          onClick={() => ask('Start APU · Climate',
            `Start the APU on ${unit} in Climate mode? The engine will crank.`,
            { apu_command: 'climate' })}>
          Start climate
        </button>
        <button className={`btn btn-orange${stacked ? ' btn-lg' : ''}`} disabled={!!startReason || mode === 'battery'}
          onClick={() => ask('Start APU · Battery',
            `Start the APU on ${unit} in Battery mode? The engine will crank.`,
            { apu_command: 'battery' })}>
          Start battery charge
        </button>
        {/* Stop is never disabled as a no-op: the APU can be physically
            running with reg-10 mode 0 (e.g. a firmware battery auto-start),
            so a remote safety stop must always be available. */}
        <button className={`btn btn-red${stacked ? ' btn-lg' : ''}`} disabled={disabled}
          onClick={() => ask('Stop APU', `Stop the APU on ${unit}?`, { apu_command: 'stop' }, true)}>
          Stop APU
        </button>
        {extra}
      </div>
      {!noteAbove && noteEl}

      <ConfirmDialog
        open={!!confirm}
        title={confirm?.title}
        body={confirm?.body}
        confirmLabel="Send"
        danger={confirm?.danger}
        confirmDisabled={confirm?.cmd.apu_command === 'stop' ? disabledReason : startReason}
        pending={command.isPending}
        onConfirm={run}
        onCancel={() => setConfirm(null)}
      />
    </>
  )
}
