import { useEffect, useRef, useState } from 'react'
import { IconLoader2, IconPlus, IconUsersGroup } from '@tabler/icons-react'
import { ReadFailed } from './AccessFields.jsx'
import ConfirmDialog from './ConfirmDialog.jsx'
import { useConfirm } from './useConfirm.js'
import { useCreateFleet, useFleets, useSetUnitFleet } from '../data/hooks.js'
import { fleetLabel, isDemoUnit } from '../api/contract.js'

// The API's rules (cloud/CONTRACT.md section 5).
const UNIT_NAME = /^[A-Z][A-Z0-9-]{0,23}$/
const FLEET_ID = /^[A-Z0-9][A-Z0-9-]{1,63}$/
const FLEET_NAME_MAX = 60

// The option for a unit in no fleet; no fleet ID is in small letters.
const UNASSIGNED = 'unassigned'

const nameOf = (fleet) => fleet.name || fleet.fleet_id
// Two fleets can have the same name, so a choice shows the ID too.
const fullName = (fleet) => (fleet.name ? `${fleet.name} (${fleet.fleet_id})` : fleet.fleet_id)

// Which fleet a unit is in, and so who can see and control it. For admins only.
// `unit` is null while `units` is empty: fleets and units can still be added.
// onUnitAdded(name) selects a unit that was just added, or was listed already.
export default function FleetAssignment({ unit, units, onUnitAdded }) {
  const fleets = useFleets(true)
  const [form, setForm] = useState(null)   // 'fleet' | 'unit'
  // What the last change did, until the next action. It names its unit: once
  // unassigned, that can leave the list, and the page moves to another unit.
  const [done, setDone] = useState('')
  // Kept here, not with the unit, so the dialog outlives a unit that leaves the
  // list. Picking another unit still ends it: that restarts this component.
  const move = useSetUnitFleet()
  const confirm = useConfirm(move)
  const heading = useRef(null)
  const openers = useRef({})
  const row = units.find((u) => u.unit === unit)
  const noFleets = fleets.data?.length === 0

  // Closing a form drops the focus that was in it: back to the button that opened
  // it, or to the heading if that can't be used.
  const lastForm = useRef(null)
  useEffect(() => {
    const closed = form ? null : lastForm.current
    lastForm.current = form
    if (!closed || document.activeElement !== document.body) return
    const opener = openers.current[closed]
    if (opener && !opener.disabled) opener.focus()
    else heading.current.focus()
  }, [form])

  const askMove = (what) => {
    if (confirm.asked) return
    setDone('')
    confirm.ask(what)
  }
  const openForm = (which) => { setDone(''); setForm(which) }
  const select = (name) => { setForm(null); onUnitAdded(name) }

  return (
    <section className="group" aria-labelledby="fleet-h">
      <h2 id="fleet-h" ref={heading} tabIndex={-1} className="group-hd" style={{ margin: 0 }}>
        <IconUsersGroup size={18} aria-hidden="true" /> Fleet
      </h2>

      {row && (isDemoUnit(unit)
        ? <div className="stat-cap">Demo units can't be in a fleet.</div>
        : <UnitFleet key={`${unit} ${row.fleet_id}`} row={row} fleets={fleets.data} onAsk={askMove} />)}
      {confirm.asked && (
        <MoveDialog confirm={confirm} lastError={move.error} row={units.find((u) => u.unit === confirm.asked.unit)}
          onMoved={setDone} />
      )}

      {!fleets.data && (fleets.error
        ? <ReadFailed what="load the fleets" query={fleets} />
        : <div className="stat-cap">Loading the fleets…</div>)}
      {noFleets && <div className="stat-cap">There are no fleets yet. Create one to put units in it.</div>}

      {done && <div role="status" className="msg-ok">{done}</div>}

      {!form && fleets.data && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button className="btn" ref={(el) => { openers.current.unit = el }} onClick={() => openForm('unit')} disabled={noFleets}>
            <IconPlus size={16} aria-hidden="true" /> Add unit
          </button>
          <button className={noFleets ? 'btn btn-primary' : 'btn'} ref={(el) => { openers.current.fleet = el }} onClick={() => openForm('fleet')}>
            <IconPlus size={16} aria-hidden="true" /> Create fleet
          </button>
        </div>
      )}
      {form === 'fleet' && (
        <CreateFleetForm onCancel={() => setForm(null)} onCreated={(fleet) => {
          setForm(null)
          setDone(`Fleet ${nameOf(fleet)} created. You can pick it now; no unit was moved.`)
        }} />
      )}
      {form === 'unit' && fleets.data && (
        <AddUnitForm units={units} fleets={fleets.data} onCancel={() => setForm(null)} onSelect={select}
          onAdded={(name, fleet) => {
            setDone(`${name} added to ${nameOf(fleet)}.`)
            select(name)
          }} />
      )}
    </section>
  )
}

// The unit's fleet and the way to change it. One instance per unit and fleet, so
// a choice ends with the fleet it was made in. onAsk takes { unit, from, to } for
// MoveDialog.
function UnitFleet({ row, fleets, onAsk }) {
  const { unit, fleet_id: fleetId } = row
  const [choice, setChoice] = useState('')

  const options = !fleets ? [] : [
    ...fleets.filter((f) => f.fleet_id !== fleetId).map((f) => ({ value: f.fleet_id, text: fullName(f), fleet: f })),
    ...(fleetId ? [{ value: UNASSIGNED, text: 'Unassigned', fleet: null }] : []),
  ]
  const to = options.find((o) => o.value === choice)

  const ask = () => {
    const from = fleetId ? { fleet_id: fleetId, name: row.fleet_name } : null
    const name = from && to.fleet && nameOf(from) === nameOf(to.fleet) ? fullName : nameOf
    const side = (fleet) => (fleet ? { id: fleet.fleet_id, label: name(fleet) } : { id: null, label: null })
    onAsk({ unit, from: side(from), to: side(to.fleet) })
  }

  return (
    <>
      <div>
        <div style={{ fontSize: 22, fontWeight: 500, overflowWrap: 'anywhere' }}>{fleetLabel(row) || 'Unassigned'}</div>
        {!fleetId && <div className="stat-cap">Only admins can see this unit.</div>}
      </div>
      {options.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap' }}>
          <div className="field" style={{ minWidth: 0, maxWidth: '100%' }}>
            <label htmlFor="unit-fleet">Move to</label>
            <select id="unit-fleet" className="control" value={to ? choice : ''} onChange={(e) => setChoice(e.target.value)}>
              <option value="" disabled>Choose a fleet</option>
              {options.map((o) => <option key={o.value} value={o.value}>{o.text}</option>)}
            </select>
          </div>
          <button className="btn btn-primary" disabled={!to} onClick={ask}>Change fleet</button>
        </div>
      )}
    </>
  )
}

// Open while mounted. `confirm` was asked with { unit, from, to }, both fleets as
// { id, label } and null in them for Unassigned. `row` is the unit in the list as
// last read, undefined once it isn't there: the change may be sent only while the
// row's fleet is still `from`. `lastError` is the error of the last attempt.
function MoveDialog({ confirm, lastError, row, onMoved }) {
  const { unit, from, to } = confirm.asked
  const [unanswered, setUnanswered] = useState(false)   // sent, but no answer came
  const changed = row?.fleet_id !== from.id
  // An unassigned unit that hasn't reported recently isn't listed.
  const saved = changed && unanswered && (row ? row.fleet_id : null) === to.id
  const reason = row ? `Its fleet changed since this was opened. Cancel and look at ${unit} again.`
    : `${unit} is no longer in the unit list, so this can't be sent.`
  // The reason already says what the check before sending found.
  const covered = saved || (changed && lastError?.fleetChanged)

  const text = [
    from.id && `No one in ${from.label} will see ${unit} any more, End Users included.`,
    to.id ? `Fleet managers and maintenance in ${to.label} will see it. End Users there see it only if it is picked for them on Users.`
      : "Only admins will see it. If it hasn't reported recently, it leaves the unit list until it does.",
  ].filter(Boolean).join(' ')

  return (
    <ConfirmDialog
      {...confirm.dialog}
      error={covered ? '' : confirm.dialog.error}
      title={to.id ? `Move ${unit} to ${to.label}?` : `Unassign ${unit}?`}
      body={text}
      confirmLabel={to.id ? 'Move unit' : 'Unassign unit'}
      confirmDisabled={saved || (changed && reason)}
      note={saved ? 'The change you sent was saved. Cancel closes this.' : null}
      onConfirm={() => confirm.send(
        { unit, fleetId: to.id, opened: from.id, onNoAnswer: () => setUnanswered(true) },
        () => onMoved(to.id ? `${unit} is now in ${to.label}.` : `${unit} is now unassigned.`),
      )}
    />
  )
}

function CreateFleetForm({ onCreated, onCancel }) {
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const create = useCreateFleet()
  const fleet = { fleet_id: id.trim(), name: name.trim() }
  const badId = !!fleet.fleet_id && !FLEET_ID.test(fleet.fleet_id)
  const ready = !!fleet.fleet_id && !badId && !!fleet.name

  return (
    <Form title="New fleet" submitLabel="Create" sending={create.isPending} ready={ready} onCancel={onCancel}
      onSubmit={() => create.mutate(fleet, { onSuccess: (reply) => onCreated(reply.fleet) })}
      error={create.error && `Couldn't create the fleet: ${create.error.message}`}>
      <TextField id="nf-id" label="Fleet ID" value={id} onChange={setId} bad={badId} autoFocus placeholder="FLEET-001"
        hint="2 to 64 capital letters, digits and dashes, not starting with a dash. It can't be changed later." />
      <TextField id="nf-name" label="Fleet name" value={name} onChange={setName} maxLength={FLEET_NAME_MAX}
        hint="What people see, up to 60 characters." />
    </Form>
  )
}

function AddUnitForm({ units, fleets, onAdded, onSelect, onCancel }) {
  const [typed, setTyped] = useState('')
  const [fleetId, setFleetId] = useState('')
  const add = useSetUnitFleet()
  const sending = add.isPending
  const name = typed.trim()
  const fleet = fleets.find((f) => f.fleet_id === fleetId)
  // The list has the unit just before the form closes.
  const listed = sending ? undefined : units.find((u) => u.unit === name)
  const reserved = !listed && isDemoUnit(name)
  const badName = !listed && !!name && !UNIT_NAME.test(name)

  return (
    <Form title="Add a unit" submitLabel="Add" sending={sending} onCancel={onCancel}
      ready={!!name && !listed && !reserved && !badName && !!fleet}
      onSubmit={() => add.mutate({ unit: name, fleetId, opened: undefined }, { onSuccess: () => onAdded(name, fleet) })}
      error={add.error && !listed && `Couldn't add the unit: ${add.error.message}`}>
      <TextField id="nu-name" label="Unit name" value={typed} bad={badName || reserved} autoFocus placeholder="TRUCK-001"
        onChange={(next) => { add.reset(); setTyped(next) }}
        hint={reserved ? 'Names starting with APU-DEMO- are for demo units.'
          : badName ? 'Use 1 to 24 capital letters, digits and dashes, starting with a letter.'
            : 'Has to be exactly the name the unit reports under. A unit also appears by itself once it reports.'} />
      {listed && (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 14, color: 'var(--warn)' }}>
          {name} is already in the list, {fleetLabel(listed) ? `in ${fleetLabel(listed)}` : 'in no fleet'}.
          <button type="button" className="btn btn-sm" onClick={() => onSelect(name)}>Select {name}</button>
        </div>
      )}
      <div className="field">
        <label htmlFor="nu-fleet">Fleet</label>
        <select id="nu-fleet" className="control" required value={fleetId} onChange={(e) => setFleetId(e.target.value)}>
          <option value="" disabled>Choose a fleet</option>
          {fleets.map((f) => <option key={f.fleet_id} value={f.fleet_id}>{fullName(f)}</option>)}
        </select>
      </div>
    </Form>
  )
}

// A small form inside the section, locked while it is sending.
function Form({ title, submitLabel, sending, ready, error, onSubmit, onCancel, children }) {
  const submit = (e) => {
    e.preventDefault()
    if (ready && !sending) onSubmit()
  }
  return (
    <form onSubmit={submit} aria-label={title}
      style={{ maxWidth: 480, borderTop: '1px solid var(--color-border-tertiary)', paddingTop: 14 }}>
      <fieldset disabled={sending} style={{ border: 0, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ fontWeight: 600, fontSize: 15 }}>{title}</div>
        {children}
        {error && !sending && <div role="alert" className="msg-err">{error}</div>}
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="submit" className="btn btn-primary" disabled={!ready}>
            {sending && <IconLoader2 size={16} className="spin" aria-hidden="true" />} {submitLabel}
          </button>
          <button type="button" className="btn" onClick={onCancel}>Cancel</button>
        </div>
      </fieldset>
    </form>
  )
}

// `hint` is the rule for the value, shown as an error while `bad`.
function TextField({ id, label, hint, bad, value, onChange, ...input }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} className="control" type="text" required autoComplete="off" spellCheck={false}
        aria-describedby={`${id}-hint`} aria-invalid={bad || undefined}
        value={value} onChange={(e) => onChange(e.target.value)} {...input} />
      <div id={`${id}-hint`} className={bad ? 'msg-err' : 'stat-cap'}>{hint}</div>
    </div>
  )
}
