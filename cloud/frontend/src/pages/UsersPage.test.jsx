import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'

const api = vi.hoisted(() => ({}))
const auth = vi.hoisted(() => ({}))
vi.mock('../api/client.js', () => ({ api }))
vi.mock('../contexts/AuthContext.jsx', () => ({
  useAuth: () => auth.now,
  ROLE_CFG: {
    admin: { lbl: 'Admin', badge: 'rb-admin' }, fm: { lbl: 'FM', badge: 'rb-fm' },
    maint: { lbl: 'Maint', badge: 'rb-maint' }, eu: { lbl: 'EU', badge: 'rb-eu' },
  },
}))

import { createQueryClient } from '../data/queryClient.js'
import UsersPage from './UsersPage.jsx'

const person = (email, role, fleet_id = null, units = [], more = {}) => ({
  email, role, fleet_id, units, status: 'CONFIRMED',
  fleet_name: { 'FLEET-001': 'North', 'FLEET-002': 'South' }[fleet_id] ?? null, ...more,
})
const PEOPLE = [
  person('tech@example.com', 'maint', 'FLEET-001'),
  person('me@example.com', 'admin'),
  person('mgr@example.com', 'fm', 'FLEET-001', [], { status: 'invited' }),
  person('driver@example.com', 'eu', 'FLEET-001', ['A1']),
  person('new@example.com', 'eu'),
  person('odd@example.com', 'superadmin'),
]
const FLEETS = [{ fleet_id: 'FLEET-001', name: 'North' }, { fleet_id: 'FLEET-002', name: 'South' }]
const unit = (name, fleet_id) => ({ unit: name, demo: false, fleet_id, fleet_name: null })
const UNITS = [unit('A1', 'FLEET-001'), unit('A2', 'FLEET-001'), unit('B1', 'FLEET-002'), unit('C1', null)]

const fail = (message, status) => () => Promise.reject(Object.assign(new Error(message), { status }))
const noAnswer = () => Promise.reject(Object.assign(new Error('No answer from the server.'), { unsure: true }))
const later = () => {
  const d = {}
  d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject })
  return d
}
const usersAre = (users) => api.listUsers.mockResolvedValue({ count: users.length, users })

beforeEach(() => {
  auth.now = { role: 'admin', user: { email: 'me@example.com' } }
  Object.assign(api, {
    listUsers: vi.fn(async () => ({ count: PEOPLE.length, users: PEOPLE })),
    listFleets: vi.fn(async () => ({ fleets: FLEETS })),
    listUnits: vi.fn(async () => ({ units: UNITS })),
    createUser: vi.fn(async ({ email }) => ({ email })),
    updateUser: vi.fn(async (email, body) => ({ email, fleet_id: null, units: [], ...body })),
    setUserPassword: vi.fn(async () => ({})),
    deleteUser: vi.fn(async () => ({})),
  })
})

async function open() {
  render(<QueryClientProvider client={createQueryClient()}><UsersPage /></QueryClientProvider>)
  await screen.findByText('mgr@example.com')
}
const button = (name) => screen.getByRole('button', { name })
const click = (name) => fireEvent.click(button(name))
// The role filter above the table is labelled "Role" too, but isn't a form control.
const field = (label) => screen.getByLabelText(label, { selector: 'input, select' })
const pick = (label, value) => fireEvent.change(field(label), { target: { value } })
const unitList = () => screen.queryByRole('group', { name: 'Units this person can see' })
const shownUnits = () => within(unitList()).getAllByRole('checkbox').map((c) => [c.value, c.checked])
const row = (email) => within(screen.getByText(email).closest('tr'))
const dialog = () => within(screen.getByRole('dialog'))

async function openNew() {
  await open()
  click('Add user')
  await screen.findByRole('option', { name: 'North (FLEET-001)' })
}
async function openEdit(email) {
  await open()
  click(`Edit access for ${email}`)
  await waitFor(() => expect(screen.queryByText(/^(Loading the|Checking their)/)).toBeNull(), { timeout: 3000 })
}

describe('table', () => {
  it('maps statuses and falls back to the raw role', async () => {
    await open()
    expect(screen.getAllByText('Active').length).toBeGreaterThan(0)
    expect(screen.getByText('Pending')).toBeTruthy()
    expect(screen.getByText('superadmin')).toBeTruthy()
  })

  it('the Fleet column names the fleet, and warns when there is none', async () => {
    usersAre([...PEOPLE, person('lost@example.com', 'fm', 'FLEET-009')])
    await open()
    expect(row('me@example.com').getByText('All fleets')).toBeTruthy()
    expect(row('mgr@example.com').getByText('North')).toBeTruthy()
    expect(row('new@example.com').getByText('No fleet').className).toContain('t-warn')
    expect(row('lost@example.com').getByText('FLEET-009')).toBeTruthy()
  })

  describe('fleets with the same name', () => {
    const TWIN = { fleet_id: 'FLEET-003', name: 'North' }

    it('have their ID in the Fleet column, also when only one has people', async () => {
      api.listFleets.mockResolvedValue({ fleets: [...FLEETS, TWIN] })
      usersAre([...PEOPLE, person('south@example.com', 'fm', 'FLEET-002')])
      await open()
      expect(await screen.findAllByText('North (FLEET-001)')).toHaveLength(3)
      expect(row('south@example.com').getByText('South')).toBeTruthy()
    })

    it('are told apart by the rows alone while there is no list of fleets', async () => {
      api.listFleets.mockImplementation(fail('boom', 500))
      usersAre([...PEOPLE, person('twin@example.com', 'fm', 'FLEET-003', [], { fleet_name: 'North' })])
      await open()
      expect(row('twin@example.com').getByText('North (FLEET-003)')).toBeTruthy()
      expect(row('mgr@example.com').getByText('North (FLEET-001)')).toBeTruthy()
    })

    it('have their ID in the picker', async () => {
      api.listFleets.mockResolvedValue({ fleets: [...FLEETS, TWIN] })
      await openEdit('mgr@example.com')
      const options = within(field('Fleet')).getAllByRole('option').map((o) => o.textContent)
      expect(options.slice(1)).toEqual(['North (FLEET-001)', 'South (FLEET-002)', 'North (FLEET-003)'])
    })
  })

  it("the signed-in person's row has no actions and shows (you)", async () => {
    await open()
    expect(row('me@example.com').getByText('(you)')).toBeTruthy()
    expect(row('me@example.com').queryAllByRole('button')).toEqual([])
    expect(row('mgr@example.com').getAllByRole('button')).toHaveLength(3)
  })

  it('search narrows rows and role chips filter by role', async () => {
    await open()
    pick('Filter by email', 'tech')
    expect(screen.queryByText('mgr@example.com')).toBeNull()
    expect(screen.getByText('tech@example.com')).toBeTruthy()
    pick('Filter by email', '')
    click('FM')
    expect(screen.getByText('mgr@example.com')).toBeTruthy()
    expect(screen.queryByText('tech@example.com')).toBeNull()
  })

  it('fm sees the list with no actions, and the fleets are not asked for', async () => {
    auth.now = { role: 'fm', user: { email: 'mgr@example.com' } }
    await open()
    expect(screen.queryByRole('button', { name: /Add user|Edit access|Reset password|Delete/ })).toBeNull()
    expect(screen.queryByText('Actions')).toBeNull()
    expect(api.listFleets).not.toHaveBeenCalled()
  })

  it('a list that fails to load says so, not that there are no users', async () => {
    api.listUsers.mockImplementation(fail('boom', 500))
    render(<QueryClientProvider client={createQueryClient()}><UsersPage /></QueryClientProvider>)
    expect(await screen.findByText("Couldn't load the users: boom", {}, { timeout: 3000 })).toBeTruthy()
    expect(screen.queryByText('No users found.')).toBeNull()
  })
})

describe('new user', () => {
  const fill = () => {
    pick('Email', 'x@example.com')
    pick('Initial password', 'Typed-Pass-2026')
  }

  it('asks for a fleet for every role except Admin', async () => {
    await openNew()
    for (const role of ['fm', 'maint', 'eu']) {
      pick('Role', role)
      expect(field('Fleet').required).toBe(true)
      expect(screen.getByText('Choose a fleet.')).toBeTruthy()
      expect(button('Create').disabled).toBe(true)
    }
    pick('Role', 'admin')
    expect(screen.queryByLabelText('Fleet')).toBeNull()
    expect(button('Create').disabled).toBe(false)
  })

  it("lists the chosen fleet's units, for an End User only", async () => {
    await openNew()
    expect(unitList()).toBeNull()
    pick('Fleet', 'FLEET-001')
    await waitFor(() => expect(shownUnits()).toEqual([['A1', false], ['A2', false]]))
    pick('Role', 'fm')
    expect(unitList()).toBeNull()
    expect(field('Fleet').value).toBe('FLEET-001')
  })

  it('choosing Admin and going back keeps the fleet and the units', async () => {
    await openNew()
    pick('Fleet', 'FLEET-001')
    await waitFor(() => expect(unitList()).toBeTruthy())
    fireEvent.click(screen.getByLabelText('A1'))
    pick('Role', 'admin')
    pick('Role', 'eu')
    expect(field('Fleet').value).toBe('FLEET-001')
    expect(shownUnits()).toEqual([['A1', true], ['A2', false]])
  })

  it('changing the fleet clears the chosen units', async () => {
    await openNew()
    pick('Fleet', 'FLEET-001')
    await waitFor(() => expect(unitList()).toBeTruthy())
    fireEvent.click(screen.getByLabelText('A1'))
    expect(shownUnits()).toEqual([['A1', true], ['A2', false]])
    pick('Fleet', 'FLEET-002')
    expect(shownUnits()).toEqual([['B1', false]])
    pick('Fleet', 'FLEET-001')
    expect(shownUnits()).toEqual([['A1', false], ['A2', false]])
  })

  it.each([
    ['eu', { role: 'eu', fleet_id: 'FLEET-001', units: ['A2'] }],
    ['maint', { role: 'maint', fleet_id: 'FLEET-001' }],
    ['admin', { role: 'admin' }],
  ])('sends only what %s has', async (role, access) => {
    await openNew()
    fill()
    pick('Fleet', 'FLEET-001')
    await waitFor(() => expect(unitList()).toBeTruthy())
    fireEvent.click(screen.getByLabelText('A2'))
    pick('Role', role)
    click('Create')
    expect(await screen.findByText('User x@example.com created.')).toBeTruthy()
    expect(api.createUser).toHaveBeenCalledWith({ email: 'x@example.com', password: 'Typed-Pass-2026', ...access })
    expect(screen.queryByLabelText('Email')).toBeNull()
    expect(api.listUsers).toHaveBeenCalledTimes(2)
  })

  it('someone created while the first list is still loading appears in it', async () => {
    api.listUsers.mockReturnValueOnce(new Promise(() => {}))
    render(<QueryClientProvider client={createQueryClient()}><UsersPage /></QueryClientProvider>)
    click('Add user')
    fill()
    pick('Role', 'admin')
    usersAre([...PEOPLE, person('x@example.com', 'admin')])
    click('Create')
    expect(await screen.findByText('x@example.com')).toBeTruthy()
  })

  it('a refusal shows in the form, which keeps what was typed', async () => {
    api.createUser.mockImplementation(fail('User already exists', 409))
    await openNew()
    fill()
    pick('Role', 'admin')
    click('Create')
    expect((await screen.findByRole('alert')).textContent).toContain('User already exists')
    expect(field('Email').value).toBe('x@example.com')
    expect(button('Create').disabled).toBe(false)
  })

  it('can not be changed, closed or sent twice while it is being sent', async () => {
    const answer = later()
    api.createUser.mockReturnValue(answer.promise)
    await openNew()
    fill()
    pick('Role', 'admin')
    click('Create')
    await waitFor(() => expect(button('Cancel').disabled).toBe(true))
    expect(button('Create').disabled).toBe(true)
    expect(field('Email').disabled).toBe(true)
    expect(field('Role').disabled).toBe(true)
    await act(async () => answer.resolve({ email: 'x@example.com' }))
    expect(await screen.findByText('User x@example.com created.')).toBeTruthy()
  })

  it('says a fleet has to be created first when there is none', async () => {
    api.listFleets.mockResolvedValue({ fleets: [] })
    await open()
    click('Add user')
    expect(await screen.findByText(/A fleet has to be created first, on Unit settings/)).toBeTruthy()
    expect(button('Create').disabled).toBe(true)
  })

  it('a load that fails says so, holds back the roles that need it, and can be tried again', async () => {
    api.listFleets.mockImplementation(fail('boom', 500))
    await open()
    click('Add user')
    expect(screen.getByText('Loading the fleets…')).toBeTruthy()
    expect(button('Create').disabled).toBe(true)
    expect(await screen.findByText("Couldn't load the fleets: boom", {}, { timeout: 3000 })).toBeTruthy()
    expect(button('Create').disabled).toBe(true)
    pick('Role', 'admin')
    expect(button('Create').disabled).toBe(false)
    pick('Role', 'fm')
    api.listFleets.mockResolvedValue({ fleets: FLEETS })
    click('Try again')
    expect(await screen.findByRole('option', { name: 'North (FLEET-001)' })).toBeTruthy()
  })
})

describe('edit access', () => {
  it('names the person and starts from their current access', async () => {
    await openEdit('driver@example.com')
    expect(screen.getByRole('dialog', { name: 'Edit access for driver@example.com' })).toBeTruthy()
    expect(field('Role').value).toBe('eu')
    expect(field('Fleet').value).toBe('FLEET-001')
    expect(shownUnits()).toEqual([['A1', true], ['A2', false]])
  })

  it.each([
    ['eu', { role: 'eu', fleet_id: 'FLEET-001', units: ['A1', 'A2'] }],
    ['fm', { role: 'fm', fleet_id: 'FLEET-001' }],
    ['maint', { role: 'maint', fleet_id: 'FLEET-001' }],
    ['admin', { role: 'admin' }],
  ])('saves %s with only the fields that role has', async (role, body) => {
    await openEdit('driver@example.com')
    fireEvent.click(screen.getByLabelText('A2'))
    pick('Role', role)
    click('Save access')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.updateUser.mock.calls).toEqual([['driver@example.com', body]])
    expect(screen.getByText('Access for driver@example.com updated.')).toBeTruthy()
  })

  it('an End User may have no units, and the dialog says what that means', async () => {
    await openEdit('driver@example.com')
    expect(screen.queryByText(/will see no units/)).toBeNull()
    fireEvent.click(screen.getByLabelText('A1'))
    expect(screen.getByText(/will see no units/)).toBeTruthy()
    click('Save access')
    await waitFor(() => expect(api.updateUser)
      .toHaveBeenCalledWith('driver@example.com', { role: 'eu', fleet_id: 'FLEET-001', units: [] }))
  })

  it('what is still to load or to choose is not shown as an error', async () => {
    const fleets = later()
    api.listFleets.mockReturnValueOnce(fleets.promise)
    await open()
    click('Edit access for new@example.com')
    expect((await screen.findByText('Loading the fleets…')).className).not.toContain('msg-err')
    await act(async () => fleets.resolve({ fleets: FLEETS }))
    expect((await screen.findByText('Choose a fleet.')).className).not.toContain('msg-err')
    saveBlocked()
    expect(api.updateUser).not.toHaveBeenCalled()
  })

  it('a role the dashboard does not know has to be replaced', async () => {
    await openEdit('odd@example.com')
    expect(field('Role').value).toBe('')
    expect(screen.getByText('Choose a role.')).toBeTruthy()
    expect(button('Save access').disabled).toBe(true)
  })

  it('a fleet that is not in the list is named, and another has to be chosen', async () => {
    usersAre([...PEOPLE, person('lost@example.com', 'eu', 'FLEET-009', ['Z9'])])
    await openEdit('lost@example.com')
    expect(screen.getByText(/FLEET-009 is not in the list of fleets/)).toBeTruthy()
    expect(field('Fleet').value).toBe('')
    expect(button('Save access').disabled).toBe(true)
    pick('Fleet', 'FLEET-002')
    expect(screen.queryByText(/FLEET-009/, { selector: '[role=dialog] *' })).toBeNull()
    click('Save access')
    await waitFor(() => expect(api.updateUser)
      .toHaveBeenCalledWith('lost@example.com', { role: 'eu', fleet_id: 'FLEET-002', units: [] }))
  })

  it('a unit that left the fleet is shown, and has to be unticked before saving', async () => {
    usersAre([...PEOPLE, person('moved@example.com', 'eu', 'FLEET-001', ['A1', 'B1'])])
    await openEdit('moved@example.com')
    const gone = screen.getByLabelText('B1 (not in this fleet)')
    expect(gone.checked).toBe(true)
    expect(screen.getByText('Not in this fleet: B1. Untick to save.')).toBeTruthy()
    expect(button('Save access').disabled).toBe(true)
    fireEvent.click(gone)
    click('Save access')
    await waitFor(() => expect(api.updateUser)
      .toHaveBeenCalledWith('moved@example.com', { role: 'eu', fleet_id: 'FLEET-001', units: ['A1'] }))
  })

  it('units that fail to load hold back an End User only', async () => {
    api.listUnits.mockImplementation(fail('boom', 500))
    await openEdit('driver@example.com')
    expect(await screen.findByText("Couldn't load the units: boom", {}, { timeout: 3000 })).toBeTruthy()
    expect(button('Save access').disabled).toBe(true)
    pick('Role', 'fm')
    expect(button('Save access').disabled).toBe(false)
  })

  it('while one save runs, no other dialog opens and its fields are locked', async () => {
    const answer = later()
    api.updateUser.mockReturnValue(answer.promise)
    await openEdit('driver@example.com')
    click('Save access')
    await waitFor(() => expect(button('Sending…')).toBeTruthy())
    expect(field('Role').disabled).toBe(true)
    expect(field('Fleet').disabled).toBe(true)
    expect(unitList().disabled).toBe(true)
    click('Edit access for mgr@example.com')
    click('Reset password for mgr@example.com')
    click('Delete mgr@example.com')
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    await act(async () => answer.reject(new Error('boom')))
    expect(await screen.findByRole('dialog', { name: 'Edit access for driver@example.com' })).toBeTruthy()
    expect(dialog().getByRole('alert').textContent).toContain('boom')
  })

  it('a list read before the save that ends after it does not undo it', async () => {
    const old = later()
    const answer = later()
    api.updateUser.mockReturnValue(answer.promise)
    await openEdit('mgr@example.com')
    pick('Role', 'maint')
    pick('Fleet', 'FLEET-002')
    click('Save access')
    await waitFor(() => expect(api.updateUser).toHaveBeenCalled())
    api.listUsers.mockReturnValueOnce(old.promise).mockReturnValue(new Promise(() => {}))
    click('Refresh')
    await act(async () => answer.resolve({ role: 'maint', fleet_id: 'FLEET-002', units: [] }))
    await waitFor(() => expect(row('mgr@example.com').getByText('South')).toBeTruthy())
    await act(async () => old.resolve({ users: PEOPLE }))
    expect(row('mgr@example.com').getByText('Maint')).toBeTruthy()
    expect(row('mgr@example.com').getByText('South')).toBeTruthy()
  })
})

const CHANGED = 'Their access changed since this was opened. Cancel and open this again to see it.'
// The list with one person's row changed, or without it (null).
const withRow = (email, change) =>
  PEOPLE.flatMap((u) => (u.email !== email ? [u] : change ? [{ ...u, ...change }] : []))
const saveBlocked = () => {
  const [save] = dialog().getAllByRole('button', { name: /^(Save access|Send again)$/ })
  expect(save.disabled).toBe(true)
  fireEvent.click(save)
}

describe('edit access that changed meanwhile', () => {
  const DEMOTED = { role: 'eu', units: ['A1'] }

  it('opening it on an old list reads the list and blocks saving the old role', async () => {
    await open()
    usersAre(withRow('mgr@example.com', DEMOTED))
    click('Edit access for mgr@example.com')
    await screen.findByRole('option', { name: 'South (FLEET-002)' })
    pick('Fleet', 'FLEET-002')
    expect(await screen.findByText(CHANGED)).toBeTruthy()
    expect([field('Role').value, field('Fleet').value]).toEqual(['fm', 'FLEET-002'])
    saveBlocked()
    expect(api.updateUser).not.toHaveBeenCalled()
    click('Cancel')
    click('Edit access for mgr@example.com')
    expect(field('Role').value).toBe('eu')
    await waitFor(() => expect(shownUnits()).toEqual([['A1', true], ['A2', false]]))
    await waitFor(() => expect(button('Save access').disabled).toBe(false))
    expect(screen.queryByText(CHANGED)).toBeNull()
  })

  it('opening it starts a new read, also when an older one is still running', async () => {
    await open()
    const old = later()
    const fresh = later()
    api.listUsers.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    click('Refresh')
    click('Edit access for mgr@example.com')
    await screen.findByRole('option', { name: 'North (FLEET-001)' })
    expect(api.listUsers).toHaveBeenCalledTimes(3)
    await act(async () => old.resolve({ users: PEOPLE }))
    expect(screen.getByText('Checking their current access…')).toBeTruthy()
    saveBlocked()
    await act(async () => fresh.resolve({ users: withRow('mgr@example.com', DEMOTED) }))
    expect(await screen.findByText(CHANGED)).toBeTruthy()
    saveBlocked()
    expect(api.updateUser).not.toHaveBeenCalled()
  })

  it('opening it reads the list once', async () => {
    await openEdit('mgr@example.com')
    expect(api.listUsers).toHaveBeenCalledTimes(2)
  })

  it('saving waits for the read made on opening', async () => {
    await open()
    const read = later()
    api.listUsers.mockReturnValueOnce(read.promise)
    click('Edit access for mgr@example.com')
    await screen.findByRole('option', { name: 'North (FLEET-001)' })
    expect(screen.getByText('Checking their current access…').className).not.toContain('msg-err')
    saveBlocked()
    expect(api.updateUser).not.toHaveBeenCalled()
    await act(async () => read.resolve({ users: PEOPLE }))
    await waitFor(() => expect(button('Save access').disabled).toBe(false))
  })

  it('when that read fails, saving stays blocked until another one works', async () => {
    await open()
    api.listUsers.mockImplementation(fail('boom', 500))
    click('Edit access for mgr@example.com')
    expect(await screen.findByText("Couldn't check their current access: boom", {}, { timeout: 3000 })).toBeTruthy()
    saveBlocked()
    expect(api.updateUser).not.toHaveBeenCalled()
    usersAre(PEOPLE)
    fireEvent.click(dialog().getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(button('Save access').disabled).toBe(false))
    expect(screen.queryByText(/Couldn't check/)).toBeNull()
  })

  it.each([
    ['role', { role: 'fm', units: [] }],
    ['fleet', { fleet_id: 'FLEET-002', units: [] }],
    ['units', { units: ['A2'] }],
    ['whole row', null],
  ])('a changed %s found on Save sends nothing', async (_what, change) => {
    await openEdit('driver@example.com')
    usersAre(withRow('driver@example.com', change))
    fireEvent.click(screen.getByLabelText('A2'))
    click('Save access')
    expect(await screen.findByText(CHANGED)).toBeTruthy()
    expect(screen.queryByText(/Couldn't send/)).toBeNull()
    expect(shownUnits()).toEqual([['A1', true], ['A2', true]])
    saveBlocked()
    expect(api.updateUser).not.toHaveBeenCalled()
  })

  it('units in another order, or a new status, are not a change', async () => {
    usersAre([person('two@example.com', 'eu', 'FLEET-001', ['A1', 'A2']), ...PEOPLE])
    await openEdit('two@example.com')
    usersAre([person('two@example.com', 'eu', 'FLEET-001', ['A2', 'A1'], { status: 'invited' }), ...PEOPLE])
    pick('Role', 'fm')
    click('Save access')
    await waitFor(() => expect(api.updateUser).toHaveBeenCalledTimes(1))
  })

  it('when the read on Save fails, nothing is sent and the dialog says so', async () => {
    await openEdit('driver@example.com')
    api.listUsers.mockImplementationOnce(fail('boom', 500))
    click('Save access')
    expect((await screen.findByRole('alert')).textContent).toMatch(/the change was not sent\. boom$/)
    expect(api.updateUser).not.toHaveBeenCalled()
    await waitFor(() => expect(button('Send again').disabled).toBe(false))
    click('Send again')
    await waitFor(() => expect(api.updateUser).toHaveBeenCalledTimes(1))
  })

  it('the read on Save and the change are one locked step', async () => {
    await openEdit('driver@example.com')
    const read = later()
    api.listUsers.mockReturnValueOnce(read.promise)
    click('Save access')
    await waitFor(() => expect(button('Sending…').disabled).toBe(true))
    expect(button('Cancel').disabled).toBe(true)
    expect(field('Role').disabled).toBe(true)
    expect(api.updateUser).not.toHaveBeenCalled()
    await act(async () => read.resolve({ users: PEOPLE }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.updateUser).toHaveBeenCalledTimes(1)
  })

  it('after a 409 the old draft stays visible and cannot be sent again', async () => {
    await openEdit('driver@example.com')
    api.updateUser.mockImplementation(fail('This user just changed. Try again.', 409))
    fireEvent.click(screen.getByLabelText('A2'))
    click('Save access')
    expect(await screen.findByText(CHANGED)).toBeTruthy()
    // Still so once the list has been read again, whatever it says.
    await act(async () => {})
    await waitFor(() => expect(api.listUsers).toHaveBeenCalledTimes(4))
    expect(screen.getByText(CHANGED)).toBeTruthy()
    expect(shownUnits()).toEqual([['A1', true], ['A2', true]])
    saveBlocked()
    expect(api.updateUser).toHaveBeenCalledTimes(1)
    click('Cancel')
    click('Edit access for driver@example.com')
    await waitFor(() => expect(button('Save access').disabled).toBe(false))
    expect(screen.queryByText(CHANGED)).toBeNull()
  })
})

describe('edit access whose save got no answer', () => {
  const SAVED = /^The change you sent was saved/
  const LANDED = { units: ['A2', 'A1'] }

  it('says it was saved when the list shows it', async () => {
    await openEdit('driver@example.com')
    api.updateUser.mockImplementation(() => {
      usersAre(withRow('driver@example.com', LANDED))
      return noAnswer()
    })
    fireEvent.click(screen.getByLabelText('A2'))
    click('Save access')
    expect((await screen.findByText(SAVED)).className).not.toContain('msg-err')
    expect(screen.queryByText(CHANGED)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    saveBlocked()
    expect(api.updateUser).toHaveBeenCalledTimes(1)
  })

  it('says so too when it lands only before the next attempt', async () => {
    await openEdit('driver@example.com')
    api.updateUser.mockImplementation(noAnswer)
    fireEvent.click(screen.getByLabelText('A2'))
    click('Save access')
    await waitFor(() => expect(button('Send again').disabled).toBe(false))
    usersAre(withRow('driver@example.com', LANDED))
    click('Send again')
    expect(await screen.findByText(SAVED)).toBeTruthy()
    expect(screen.queryByText(CHANGED)).toBeNull()
    expect(api.updateUser).toHaveBeenCalledTimes(1)
  })

  it("someone else's change is still reported as one", async () => {
    await openEdit('driver@example.com')
    api.updateUser.mockImplementation(() => {
      usersAre(withRow('driver@example.com', { role: 'fm', units: [] }))
      return noAnswer()
    })
    fireEvent.click(screen.getByLabelText('A2'))
    click('Save access')
    expect(await screen.findByText(CHANGED)).toBeTruthy()
    expect(screen.queryByText(SAVED)).toBeNull()
    saveBlocked()
    expect(api.updateUser).toHaveBeenCalledTimes(1)
  })
})

describe('delete', () => {
  it('deletes only after the dialog is confirmed', async () => {
    await open()
    click('Delete tech@example.com')
    expect(screen.getByText(/Delete user tech@example.com\?/)).toBeTruthy()
    expect(api.deleteUser).not.toHaveBeenCalled()
    click('Delete user')
    expect(await screen.findByText('User tech@example.com deleted.')).toBeTruthy()
    expect(api.deleteUser).toHaveBeenCalledWith('tech@example.com')
    expect(screen.queryByText('tech@example.com')).toBeNull()
    expect(api.listUsers).toHaveBeenCalledTimes(1)
  })

  it('a list read that was running is made again', async () => {
    await open()
    api.listUsers.mockReturnValueOnce(new Promise(() => {}))
    click('Refresh')
    usersAre([...PEOPLE.slice(1), person('x@example.com', 'admin')])
    click('Delete tech@example.com')
    click('Delete user')
    expect(await screen.findByText('x@example.com')).toBeTruthy()
    expect(screen.queryByText('tech@example.com')).toBeNull()
  })

  it('cancel closes the dialog without deleting', async () => {
    await open()
    click('Delete tech@example.com')
    click('Cancel')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(api.deleteUser).not.toHaveBeenCalled()
  })

  it('a failure stays in the dialog, and the person stays in the list', async () => {
    api.deleteUser.mockImplementation(fail('boom', 500))
    await open()
    click('Delete tech@example.com')
    click('Delete user')
    expect((await screen.findByRole('alert')).textContent).toContain('boom')
    expect(screen.getByText('tech@example.com')).toBeTruthy()
  })
})

describe('reset password', () => {
  it('opens with a generated password that the admin can set as-is', async () => {
    await open()
    click('Reset password for tech@example.com')
    const { value } = field('New password')
    expect(value).toHaveLength(16)
    click('Set password')
    expect(await screen.findByText(/Password for tech@example.com updated/)).toBeTruthy()
    expect(api.setUserPassword).toHaveBeenCalledWith('tech@example.com', value)
  })

  it('Generate replaces the password; a typed one is used exactly', async () => {
    await open()
    click('Reset password for tech@example.com')
    const first = field('New password').value
    click('Generate')
    expect(field('New password').value).not.toBe(first)
    pick('New password', 'Typed-Pass-2026')
    click('Set password')
    await waitFor(() => expect(api.setUserPassword).toHaveBeenCalledWith('tech@example.com', 'Typed-Pass-2026'))
  })

  it('a password that breaks the rules says why and cannot be set', async () => {
    await open()
    click('Reset password for tech@example.com')
    pick('New password', 'short')
    expect(screen.getByText(/Needs 12\+ characters/)).toBeTruthy()
    expect(button('Set password').disabled).toBe(true)
  })

  it('a failure stays in the dialog with the same password, locked while sending', async () => {
    const answer = later()
    api.setUserPassword.mockReturnValue(answer.promise)
    await open()
    click('Reset password for tech@example.com')
    const { value } = field('New password')
    click('Set password')
    await waitFor(() => expect(field('New password').disabled).toBe(true))
    expect(button('Generate').disabled).toBe(true)
    await act(async () => answer.reject(new Error('User not found')))
    expect((await screen.findByRole('alert')).textContent).toContain('User not found')
    expect(field('New password').value).toBe(value)
  })
})
