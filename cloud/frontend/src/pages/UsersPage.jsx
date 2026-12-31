import { useState, useEffect } from 'react'
import { IconUserPlus, IconTrash, IconRefresh, IconLoader2 } from '@tabler/icons-react'
import { useAuth, ROLE_CFG } from '../contexts/AuthContext.jsx'
import AccessFields, { ReadFailed, accessBody, accessProblem } from '../components/AccessFields.jsx'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import FilterChips from '../components/FilterChips.jsx'
import SearchInput from '../components/SearchInput.jsx'
import { useConfirm } from '../components/useConfirm.js'
import {
  useUsers, useFleets, useUnits, useCreateUser, useUpdateUser, useSetUserPassword, useDeleteUser,
} from '../data/hooks.js'
import { accessOf, fleetNamer, sameAccess, userStatusView } from '../api/contract.js'
import { passwordProblem, generatePassword, PASSWORD_HINT } from '../api/password.js'

const ROLE_ORDER = ['admin', 'fm', 'maint', 'eu']
const DONE_MS = 6000
const ACCESS_CHANGED = 'Their access changed since this was opened. Cancel and open this again to see it.'
const ACCESS_SAVED = 'The change you sent was saved. Cancel closes this; open it again to change more.'

export default function UsersPage() {
  const { role: myRole, user: me } = useAuth()
  const isAdmin = myRole === 'admin'
  const list = useUsers()
  const users = list.data || []
  // Only admins may ask for the fleets; the rows are enough to name them.
  const fleets = useFleets(isAdmin)
  const fleetName = fleetNamer([...(fleets.data || []), ...users])
  const [done, setDone]         = useState(null)   // { text } of the last change
  const [showForm, setShowForm] = useState(false)
  const [q, setQ]               = useState('')
  const [roleFilter, setRoleFilter] = useState('all')

  // One confirmation for the page, opened with { kind, person }: a key of
  // `changes` and the person's row of the list.
  const changes = { edit: useUpdateUser(), password: useSetUserPassword(), removal: useDeleteUser() }
  const confirm = useConfirm({
    isPending: Object.values(changes).some((change) => change.isPending),
    mutate: (vars, callbacks) => changes[asked.kind].mutate(vars, callbacks),
  })
  const { asked } = confirm
  const ask = (kind, person) => confirm.ask({ kind, person })
  // Saving waits for a list read started now: one already running may be older
  // than the latest change, and is dropped.
  const askEdit = (person) => {
    list.refetch()
    ask('edit', person)
  }

  useEffect(() => {
    if (!done) return undefined
    const timer = setTimeout(() => setDone(null), DONE_MS)
    return () => clearTimeout(timer)
  }, [done])

  const needle = q.trim().toLowerCase()
  const visible = users.filter(u =>
    (roleFilter === 'all' || u.role === roleFilter) &&
    (!needle || u.email.toLowerCase().includes(needle)))
  const roleOptions = [
    { value: 'all', label: `All roles · ${users.length}` },
    ...ROLE_ORDER.map(r => ({ value: r, label: r === 'admin' ? 'Admin' : (ROLE_CFG[r]?.lbl || r) })),
  ]

  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <SearchInput value={q} onChange={setQ} placeholder="Filter by email" width={280} />
        <FilterChips label="Role" options={roleOptions} value={roleFilter} onChange={setRoleFilter} />
        <button className="btn" style={{ padding: 0, width: 36 }} aria-label="Refresh" title="Refresh" onClick={() => list.refetch()}>
          <IconRefresh size={16} className={list.isFetching ? 'spin' : undefined} />
        </button>
        {isAdmin && !showForm && (
          <button className="btn btn-primary" style={{ marginLeft: 'auto' }} onClick={() => setShowForm(true)}>
            <IconUserPlus size={16} /> Add user
          </button>
        )}
      </div>

      {showForm && isAdmin && (
        <NewUserForm onCancel={() => setShowForm(false)} onCreated={(email) => {
          setShowForm(false)
          setDone({ text: `User ${email} created.` })
        }} />
      )}

      {done && <div role="status" className="msg-ok">{done.text}</div>}
      {list.error && <div role="alert" className="msg-err">Couldn't load the users: {list.error.message}</div>}

      <div className="panel panel-x">
        {list.isLoading && <div className="notice">Loading…</div>}
        {list.data && users.length === 0 && <div className="notice">No users found.</div>}
        {users.length > 0 && visible.length === 0 && <div className="notice">No users match.</div>}
        {visible.length > 0 && (
          <table className="dtbl roomy">
            <thead>
              <tr>
                <th>User</th>
                <th>Role</th>
                <th>Fleet</th>
                <th>Status</th>
                {isAdmin && <th className="num w-200">Actions</th>}
              </tr>
            </thead>
            <tbody>
              {visible.map(u => {
                const st = userStatusView(u.status)
                const isMe = u.email === me?.email
                const fleet = fleetName(u)
                return (
                  <tr key={u.email}>
                    <td className="strong">
                      {u.email}
                      {isMe && <span className="subline"> (you)</span>}
                    </td>
                    <td>
                      <span className={`rbadge ${ROLE_CFG[u.role]?.badge || ''}`}>
                        {ROLE_CFG[u.role]?.lbl || u.role}
                      </span>
                    </td>
                    <td>
                      {u.role === 'admin' ? <span className="subline">All fleets</span>
                        : fleet || <span className="badge badge-sm t-warn">No fleet</span>}
                    </td>
                    <td><span className={`badge badge-sm t-${st.tone}`}>{st.label}</span></td>
                    {isAdmin && (
                      <td className="num">
                        {!isMe && (
                          <span style={{ display: 'inline-flex', gap: 8 }}>
                            <button className="btn btn-sm" aria-label={`Edit access for ${u.email}`}
                              onClick={() => askEdit(u)}>
                              Edit access
                            </button>
                            <button className="btn btn-sm" aria-label={`Reset password for ${u.email}`}
                              onClick={() => ask('password', u)}>
                              Reset password
                            </button>
                            <button className="btn btn-sm btn-red" aria-label={`Delete ${u.email}`}
                              onClick={() => ask('removal', u)}>
                              <IconTrash size={16} />
                            </button>
                          </span>
                        )}
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>

      {asked?.kind === 'edit' && (
        <EditAccessDialog confirm={confirm} lastError={changes.edit.error}
          onSaved={(email) => setDone({ text: `Access for ${email} updated.` })} />
      )}

      {asked?.kind === 'password' && (
        <ResetPasswordDialog confirm={confirm}
          onSaved={(email) => setDone({ text: `Password for ${email} updated. Share it with them directly.` })} />
      )}

      {asked?.kind === 'removal' && (
        <ConfirmDialog
          {...confirm.dialog}
          title="Delete user"
          body={`Delete user ${asked.person.email}? This removes their account and access.`}
          confirmLabel="Delete user"
          danger
          onConfirm={() => {
            const { email } = asked.person
            confirm.send(email, () => setDone({ text: `User ${email} deleted.` }))
          }}
        />
      )}
    </>
  )
}

function NewUserForm({ onCreated, onCancel }) {
  const [email, setEmail]       = useState('')
  const [password, setPassword] = useState('')
  const [access, setAccess]     = useState(accessOf({ role: 'eu' }))
  const lists = { fleets: useFleets(true), units: useUnits() }
  const create = useCreateUser()
  const sending = create.isPending
  const problem = accessProblem(access, lists)

  const submit = (e) => {
    e.preventDefault()
    if (sending || problem) return
    create.mutate({ email, password, ...accessBody(access) }, { onSuccess: (user) => onCreated(user.email) })
  }

  return (
    <div className="card">
      <div style={{ fontWeight: 600, fontSize: 15, marginBottom: 12 }}>New user</div>
      <form onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <div className="field" style={{ flex: 2, minWidth: 180 }}>
            <label htmlFor="nu-email">Email</label>
            <input id="nu-email" className="control" type="email" required disabled={sending} value={email}
              onChange={e => setEmail(e.target.value)} placeholder="user@example.com" />
          </div>
          <div className="field" style={{ flex: 1, minWidth: 140 }}>
            <label htmlFor="nu-pass">Initial password</label>
            <input id="nu-pass" className="control" type="password" required minLength={12} disabled={sending}
              value={password} onChange={e => setPassword(e.target.value)} placeholder="Min 12 chars" />
          </div>
        </div>
        <AccessFields idPrefix="nu" value={access} onChange={setAccess} {...lists} disabled={sending} />
        <div style={{ fontSize: 14, color: 'var(--color-text-tertiary)' }}>
          No welcome email is sent — share credentials with the user directly.
        </div>
        {create.error && <div role="alert" className="msg-err">Couldn't create the user: {create.error.message}</div>}
        {problem && <div role="status" style={{ fontSize: 14, color: 'var(--color-text-secondary)' }}>{problem}</div>}
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="submit" className="btn btn-primary" disabled={sending || !!problem}>
            {sending ? <IconLoader2 size={16} className="spin" /> : <IconUserPlus size={16} />}
            Create
          </button>
          <button type="button" className="btn" disabled={sending} onClick={onCancel}>Cancel</button>
        </div>
      </form>
    </div>
  )
}

// Open while mounted. `confirm` was asked with the person's row, which the
// draft starts from, and a new read of the list was started with it; later reads of the list leave the draft alone but decide
// whether it may still be saved. `lastError` is the error of the last attempt.
function EditAccessDialog({ confirm, lastError, onSaved }) {
  const opened = confirm.asked.person
  const { email } = opened
  const { pending, error } = confirm.dialog
  const [access, setAccess] = useState(() => accessOf(opened))
  const [unanswered, setUnanswered] = useState(null)   // sent, but no answer came
  const lists = { fleets: useFleets(true), units: useUnits() }
  const current = useUsers()
  const row = current.data?.find((u) => u.email === email)

  const moved = !!current.data && !sameAccess(row, opened)
  const saved = moved && sameAccess(row, unanswered)
  const refused = !!error && (lastError?.status === 409 || !!lastError?.accessChanged)
  const changed = !saved && (refused || moved)
  const checking = current.isFetching || !current.isFetchedAfterMount
  const checkFailed = !checking && !!current.error
  const waiting = checking ? 'Checking their current access…' : accessProblem(access, lists)

  return (
    <ConfirmDialog
      {...confirm.dialog}
      error={saved || changed ? '' : error}
      title={`Edit access for ${email}`}
      body={(
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <AccessFields idPrefix="edit" value={access} onChange={setAccess} {...lists} disabled={pending} />
          {checkFailed && !saved && !changed && !pending && (
            <ReadFailed what="check their current access" query={current} />
          )}
        </div>
      )}
      confirmLabel="Save access"
      confirmDisabled={changed ? ACCESS_CHANGED : saved || checkFailed || !!waiting}
      note={saved ? ACCESS_SAVED : changed ? null : waiting}
      onConfirm={() => {
        const body = accessBody(access)
        confirm.send({ email, opened, access: body, onNoAnswer: () => setUnanswered(body) }, () => onSaved(email))
      }}
    />
  )
}

// Open while mounted, like EditAccessDialog.
function ResetPasswordDialog({ confirm, onSaved }) {
  const { email } = confirm.asked.person
  const { pending } = confirm.dialog
  const [password, setPassword] = useState(generatePassword)
  const problem = passwordProblem(password)
  return (
    <ConfirmDialog
      {...confirm.dialog}
      title="Reset password"
      body={(
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="field">
            <label htmlFor="pw-edit">New password</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input id="pw-edit" className="control" type="text" autoComplete="off" spellCheck={false}
                style={{ flex: 1, minWidth: 0 }} disabled={pending} value={password}
                onChange={e => setPassword(e.target.value)} />
              <button type="button" className="btn" disabled={pending} onClick={() => setPassword(generatePassword())}>
                Generate
              </button>
            </div>
          </div>
          <div style={{ fontSize: 14, color: problem ? 'var(--err)' : 'var(--color-text-tertiary)' }}>
            {problem || PASSWORD_HINT}
          </div>
          <div>
            For {email}. Works right away; copy it and share it with them directly.
            They can choose their own later with "Forgot password?" on the sign-in page.
          </div>
        </div>
      )}
      confirmLabel="Set password"
      confirmDisabled={!!problem}
      onConfirm={() => confirm.send({ email, password }, () => onSaved(email))}
    />
  )
}
