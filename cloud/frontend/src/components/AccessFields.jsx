import { assignableRoles, fleetFullName } from '../api/contract.js'

const ROLES = assignableRoles('admin')

// The part of `value` its role has, as the API takes it.
export function accessBody({ role, fleet_id, units }) {
  if (role === 'admin') return { role }
  return role === 'eu' ? { role, fleet_id, units } : { role, fleet_id }
}

const inFleet = (units, fleetId) => units.filter((u) => u.fleet_id === fleetId).map((u) => u.unit)

const notLoaded = (list, what) =>
  (list.error ? `Saving needs the list of ${what}.` : `Loading the ${what}…`)

// What `value` still needs before it can be saved, or null. `fleets` and `units` are the queries of
// useFleets and useUnits.
export function accessProblem(value, { fleets, units }) {
  if (!ROLES.some((r) => r.value === value.role)) return 'Choose a role.'
  if (value.role === 'admin') return null
  if (!fleets.data) return notLoaded(fleets, 'fleets')
  if (!fleets.data.length) return 'A fleet has to be created first, on Unit settings.'
  if (!fleets.data.some((f) => f.fleet_id === value.fleet_id)) return 'Choose a fleet.'
  if (value.role !== 'eu') return null
  if (!units.data) return notLoaded(units, 'units')
  const here = inFleet(units.data, value.fleet_id)
  const gone = value.units.filter((u) => !here.includes(u))
  return gone.length ? `Not in this fleet: ${gone.join(', ')}. Untick to save.` : null
}

// A query that failed: what it was for, why, and a way to run it again.
export function ReadFailed({ what, query }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 6 }}>
      <div role="alert" className="msg-err">Couldn't {what}: {query.error.message}</div>
      <button type="button" className="btn btn-sm" onClick={() => query.refetch()}>Try again</button>
    </div>
  )
}

// Role, fleet and units of one person. `value` is { role, fleet_id, units };
// `fleets` and `units` as for accessProblem, which says what is still missing.
export default function AccessFields({ value, onChange, fleets, units, idPrefix, disabled }) {
  const { role, fleet_id: fleetId } = value
  const fleetKnown = !!fleets.data?.some((f) => f.fleet_id === fleetId)

  return (
    <>
      <div className="field">
        <label htmlFor={`${idPrefix}-role`}>Role</label>
        <select id={`${idPrefix}-role`} className="control" disabled={disabled}
          value={ROLES.some((r) => r.value === role) ? role : ''} onChange={(e) => onChange({ ...value, role: e.target.value })}>
          <option value="" disabled>Choose a role</option>
          {ROLES.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
        </select>
      </div>

      {role !== 'admin' && (
        <div className="field">
          <label htmlFor={`${idPrefix}-fleet`}>Fleet</label>
          <select id={`${idPrefix}-fleet`} className="control" required disabled={disabled || !fleets.data?.length}
            value={fleetKnown ? fleetId : ''}
            onChange={(e) => onChange({ ...value, fleet_id: e.target.value, units: [] })}>
            <option value="" disabled>Choose a fleet</option>
            {(fleets.data || []).map((f) => <option key={f.fleet_id} value={f.fleet_id}>{fleetFullName(f)}</option>)}
          </select>
          {fleets.data && fleetId && !fleetKnown && (
            <div style={{ fontSize: 14, color: 'var(--warn)' }}>
              Their current fleet {fleetId} is not in the list of fleets.
            </div>
          )}
          {!fleets.data && fleets.error && <ReadFailed what="load the fleets" query={fleets} />}
        </div>
      )}

      {role === 'eu' && fleetKnown && (units.data
        ? <UnitChecks chosen={value.units} here={inFleet(units.data, fleetId)} disabled={disabled}
            onChange={(next) => onChange({ ...value, units: next })} />
        : units.error && <ReadFailed what="load the units" query={units} />)}
    </>
  )
}

// The fleet's units, and any chosen one that is no longer among them.
function UnitChecks({ chosen, here, onChange, disabled }) {
  const gone = chosen.filter((u) => !here.includes(u))
  const toggle = (unit, on) => onChange(on ? [...chosen, unit] : chosen.filter((u) => u !== unit))
  return (
    <fieldset disabled={disabled} style={{
      minWidth: 0, border: '1px solid var(--color-border-secondary)', borderRadius: 8, padding: '4px 12px 8px',
    }}>
      <legend style={{ fontSize: 14, fontWeight: 600, color: 'var(--color-text-secondary)', padding: '0 4px' }}>
        Units this person can see
      </legend>
      <div style={{ maxHeight: 220, overflowY: 'auto' }}>
        {[...here, ...gone].map((unit) => (
          <label key={unit} style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 40, fontSize: 15, cursor: 'pointer' }}>
            <input type="checkbox" value={unit} checked={chosen.includes(unit)}
              style={{ width: 18, height: 18, flexShrink: 0, accentColor: 'var(--accent)' }}
              onChange={(e) => toggle(unit, e.target.checked)} />
            {gone.includes(unit) ? `${unit} (not in this fleet)` : unit}
          </label>
        ))}
      </div>
      {!chosen.length && (
        <div style={{ fontSize: 14, color: 'var(--warn)' }}>
          {here.length ? 'None chosen: ' : 'This fleet has no units yet: '}this person will see no units.
        </div>
      )}
    </fieldset>
  )
}
