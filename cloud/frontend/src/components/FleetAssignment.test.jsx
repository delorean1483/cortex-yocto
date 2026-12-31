import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useState } from 'react'
import { render, screen, act, fireEvent, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { QueryClientProvider } from '@tanstack/react-query'

// The Fleet section on the page it belongs to, against the real hooks and a
// fake API that keeps the units and fleets it is given.
const h = vi.hoisted(() => ({ role: 'admin', selected: null, api: {} }))
vi.mock('../api/client.js', () => ({ api: h.api }))
vi.mock('../contexts/AuthContext.jsx', async () => {
  const { createContext, useContext } = await import('react')
  const Ctx = createContext(null)
  return { Ctx, useAuth: () => useContext(Ctx) }
})

import { Ctx } from '../contexts/AuthContext.jsx'
import { createQueryClient } from '../data/queryClient.js'
import SystemConfigPage from '../pages/SystemConfigPage.jsx'

const NORTH = { fleet_id: 'FLEET-001', name: 'North' }
const SOUTH = { fleet_id: 'FLEET-002', name: 'South' }
let fleets, units   // what the API has: fleets, and unit -> fleet_id or null

const setUnitFleet = async (unit, fleetId) => { units[unit] = fleetId; return { unit, fleet_id: fleetId } }
const refuse = (message, status) => () => Promise.reject(Object.assign(new Error(message), { status }))
const noAnswer = () => Promise.reject(Object.assign(new Error('No answer from the server.'), { unsure: true }))
const later = () => {
  const d = {}
  d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject })
  return d
}

beforeEach(() => {
  vi.useFakeTimers()
  h.role = 'admin'; h.selected = 'TRUCK-1'
  fleets = [NORTH, SOUTH]
  units = { 'TRUCK-1': 'FLEET-001', 'TRUCK-2': null, 'APU-DEMO-01': null }
  Object.assign(h.api, {
    listUnits: vi.fn(async () => ({ units: Object.entries(units).map(([unit, id]) => ({
      unit, demo: unit.startsWith('APU-DEMO-'), fleet_id: id,
      fleet_name: fleets.find((f) => f.fleet_id === id)?.name ?? null,
    })) })),
    listFleets: vi.fn(async () => ({ fleets: [...fleets] })),
    createFleet: vi.fn(async (fleet) => { fleets = [...fleets, fleet]; return { fleet } }),
    setUnitFleet: vi.fn(setUnitFleet),
    getShadow: vi.fn(async () => ({ shadow_exists: false })),
    getLatest: vi.fn(async (unit) => ({ unit, latest: null, link: null })),
  })
  return () => vi.useRealTimers()
})

const settle = async (ms = 0) => { for (const t of [ms, 5, 5]) await act(() => vi.advanceTimersByTimeAsync(t)) }

function Auth({ children }) {
  const [selectedUnit, setSelectedUnit] = useState(h.selected)
  return <Ctx.Provider value={{ role: h.role, selectedUnit, setSelectedUnit }}>{children}</Ctx.Provider>
}
async function open() {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <Auth><MemoryRouter><SystemConfigPage /></MemoryRouter></Auth>
    </QueryClientProvider>,
  )
  await settle(10)
}

const section = () => within(screen.getByRole('region', { name: 'Fleet' }))
const field = (label) => section().getByLabelText(label, { selector: 'input, select' })
const type = (label, value) => fireEvent.change(field(label), { target: { value } })
const button = (name) => section().getByRole('button', { name })
const press = async (name) => { fireEvent.click(button(name)); await settle() }
const dialog = () => within(screen.getByRole('dialog'))
const confirmButton = () => dialog().getAllByRole('button').at(-1)
const confirm = async () => { fireEvent.click(confirmButton()); await settle() }
const shownUnit = () => screen.getByLabelText('Unit').value
const pickUnit = async (unit) => {
  fireEvent.change(screen.getByLabelText('Unit'), { target: { value: unit } })
  await settle()
}
async function ask(to) {
  await open()
  type('Move to', to)
  await press('Change fleet')
}

describe('who gets the section', () => {
  it('shows the current fleet, or Unassigned', async () => {
    await open()
    expect(section().getByText('North')).toBeTruthy()
    await pickUnit('TRUCK-2')
    expect(section().getByText('Unassigned')).toBeTruthy()
    expect(section().queryByText('North')).toBeNull()
  })

  it.each(['fm', 'maint', 'eu'])('%s never sees it, and the fleets are not asked for', async (role) => {
    h.role = role
    await open()
    expect(shownUnit()).toBe('TRUCK-1')
    expect(screen.queryByRole('region', { name: 'Fleet' })).toBeNull()
    expect(h.api.listFleets).not.toHaveBeenCalled()
  })

  it('a demo unit has no picker, but units and fleets can still be added', async () => {
    h.selected = 'APU-DEMO-01'
    await open()
    expect(section().queryByLabelText('Move to')).toBeNull()
    expect(section().getByText("Demo units can't be in a fleet.")).toBeTruthy()
    expect(button('Add unit').disabled).toBe(false)
    expect(button('Create fleet')).toBeTruthy()
  })
})

const NORTH_LOSES = 'No one in North will see TRUCK-1 any more, End Users included.'
const SOUTH_GETS = 'Fleet managers and maintenance in South will see it. '
  + 'End Users there see it only if it is picked for them on Users.'

describe('changing the fleet', () => {
  it('asks first, naming the unit, both fleets and who loses it; then moves it', async () => {
    await ask('FLEET-002')
    expect(dialog().getByText('Move TRUCK-1 to South?')).toBeTruthy()
    expect(dialog().getByText(`${NORTH_LOSES} ${SOUTH_GETS}`)).toBeTruthy()
    expect(h.api.setUnitFleet).not.toHaveBeenCalled()
    await confirm()
    expect(h.api.setUnitFleet.mock.calls).toEqual([['TRUCK-1', 'FLEET-002']])
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(section().getByText('South')).toBeTruthy()
    expect(section().getByRole('status').textContent).toBe('TRUCK-1 is now in South.')
    await press('Add unit')
    expect(section().queryByRole('status')).toBeNull()
  })

  it('cancel sends nothing', async () => {
    await ask('FLEET-002')
    fireEvent.click(dialog().getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(h.api.setUnitFleet).not.toHaveBeenCalled()
  })

  it('unassigning says only admins will see it, and sends null', async () => {
    await ask('unassigned')
    expect(dialog().getByText('Unassign TRUCK-1?')).toBeTruthy()
    expect(dialog().getByText(/Only admins will see it\./).textContent).toContain(NORTH_LOSES)
    await confirm()
    expect(h.api.setUnitFleet).toHaveBeenCalledWith('TRUCK-1', null)
    expect(section().getByText('Unassigned')).toBeTruthy()
  })

  it('from Unassigned nobody loses it', async () => {
    h.selected = 'TRUCK-2'
    await ask('FLEET-001')
    expect(dialog().getByText(SOUTH_GETS.replaceAll('South', 'North'))).toBeTruthy()
  })

  it('a failed change keeps the dialog with the message, and can be sent again', async () => {
    h.api.setUnitFleet.mockImplementationOnce(refuse('Unknown fleet', 400))
    await ask('FLEET-002')
    await confirm()
    expect(dialog().getByRole('alert').textContent).toContain('Unknown fleet')
    expect(section().getByText('North')).toBeTruthy()
    expect(section().queryByText(/is now in/)).toBeNull()
    await confirm()
    expect(h.api.setUnitFleet).toHaveBeenCalledTimes(2)
    expect(section().getByText('South')).toBeTruthy()
  })

  it('is blocked, with its text unchanged, once the list shows another fleet', async () => {
    await ask('FLEET-002')
    units['TRUCK-1'] = null
    await settle(31000)
    expect(dialog().getByText('Move TRUCK-1 to South?')).toBeTruthy()
    expect(dialog().getByText(`${NORTH_LOSES} ${SOUTH_GETS}`)).toBeTruthy()
    expect(dialog().getByText(/fleet changed since this was opened/)).toBeTruthy()
    expect(confirmButton().disabled).toBe(true)
  })

  it('reads the list again right before sending, and sends nothing if the fleet changed', async () => {
    await ask('FLEET-002')
    units['TRUCK-1'] = null
    await confirm()
    expect(h.api.setUnitFleet).not.toHaveBeenCalled()
    expect(dialog().getByText(/fleet changed since this was opened/)).toBeTruthy()
    expect(confirmButton().disabled).toBe(true)
  })

  it('sends nothing when that read fails', async () => {
    await ask('FLEET-002')
    h.api.listUnits.mockImplementationOnce(refuse('boom', 500))
    await confirm()
    expect(dialog().getByRole('alert').textContent).toMatch(/not sent.*boom/)
    expect(h.api.setUnitFleet).not.toHaveBeenCalled()
  })

  it('says so when a change that got no answer was made after all', async () => {
    h.api.setUnitFleet.mockImplementationOnce(async (unit, id) => {
      units[unit] = id
      return noAnswer()
    })
    await ask('FLEET-002')
    await confirm()
    expect(dialog().getByText(/The change you sent was saved/)).toBeTruthy()
    expect(dialog().queryByText(/fleet changed since/)).toBeNull()
    expect(confirmButton().disabled).toBe(true)
  })

  it('shows the new fleet even while the API list lags behind', async () => {
    h.api.setUnitFleet.mockImplementationOnce(async (unit, id) => ({ unit, fleet_id: id }))   // still listed in North
    await ask('FLEET-002')
    await confirm()
    expect(section().getByText('South')).toBeTruthy()
  })

  it('a second press while it is open does not replace what is being confirmed', async () => {
    await ask('FLEET-002')
    type('Move to', 'unassigned')
    await press('Change fleet')
    expect(dialog().getByText('Move TRUCK-1 to South?')).toBeTruthy()
  })

  it("one unit's result does not show on another unit", async () => {
    const answer = later()
    h.api.setUnitFleet.mockImplementationOnce(() => answer.promise)
    await ask('FLEET-002')
    await confirm()
    await pickUnit('TRUCK-2')
    expect(screen.queryByRole('dialog')).toBeNull()
    answer.resolve({ unit: 'TRUCK-1', fleet_id: 'FLEET-002' })
    await settle()
    expect(section().queryByRole('status')).toBeNull()
    expect(section().getByText('Unassigned')).toBeTruthy()
  })
})

describe('changing the fleet of a unit that leaves the list', () => {
  const GONE = /TRUCK-1 is no longer in the unit list/
  // The page has moved on to the first listed unit, but the dialog has not.
  const stillAbout = (title) => {
    expect(shownUnit()).toBe('TRUCK-2')
    expect(dialog().getByText(title)).toBeTruthy()
    expect(dialog().getByText(/No one in North will see TRUCK-1/)).toBeTruthy()
    expect(confirmButton().disabled).toBe(true)
  }

  it('on a poll: the dialog stays and says why it is blocked', async () => {
    await ask('FLEET-002')
    delete units['TRUCK-1']
    await settle(31000)
    stillAbout('Move TRUCK-1 to South?')
    expect(dialog().getByText(GONE)).toBeTruthy()
  })

  it('found right before sending: nothing is sent, and it says so', async () => {
    await ask('FLEET-002')
    delete units['TRUCK-1']
    await confirm()
    stillAbout('Move TRUCK-1 to South?')
    expect(dialog().getByText(GONE)).toBeTruthy()
    expect(h.api.setUnitFleet).not.toHaveBeenCalled()
  })

  it('after an unassign that got no answer: it was saved', async () => {
    h.api.setUnitFleet.mockImplementationOnce(async (unit) => {
      delete units[unit]
      return noAnswer()
    })
    await ask('unassigned')
    await confirm()
    stillAbout('Unassign TRUCK-1?')
    expect(dialog().getByText(/The change you sent was saved/)).toBeTruthy()
    expect(dialog().queryByText(GONE)).toBeNull()
    expect(dialog().queryByRole('alert')).toBeNull()
  })

  it('after a move that got no answer: that is not called saved', async () => {
    h.api.setUnitFleet.mockImplementationOnce(async (unit) => {
      delete units[unit]
      return noAnswer()
    })
    await ask('FLEET-002')
    await confirm()
    stillAbout('Move TRUCK-1 to South?')
    expect(dialog().getByRole('alert').textContent).toContain('No answer from the server.')
    expect(dialog().getByText(GONE)).toBeTruthy()
  })

  it("after a refusal: the server's message stays", async () => {
    h.api.setUnitFleet.mockImplementationOnce(async (unit) => {
      delete units[unit]
      return refuse('Unknown fleet', 400)()
    })
    await ask('FLEET-002')
    await confirm()
    stillAbout('Move TRUCK-1 to South?')
    expect(dialog().getByRole('alert').textContent).toContain('Unknown fleet')
    expect(dialog().getByText(GONE)).toBeTruthy()
  })

  it('after an unassign that worked: the message is still there and names the unit', async () => {
    h.api.setUnitFleet.mockImplementationOnce(async (unit, id) => {
      delete units[unit]
      return { unit, fleet_id: id }
    })
    await ask('unassigned')
    await confirm()
    expect(shownUnit()).toBe('TRUCK-1')
    await settle(31000)
    expect(shownUnit()).toBe('TRUCK-2')
    expect(section().getByRole('status').textContent).toBe('TRUCK-1 is now unassigned.')
  })
})

describe('two fleets with the same name', () => {
  it('the dialog and the message tell them apart by ID', async () => {
    fleets = [NORTH, { ...SOUTH, name: 'North' }]
    await ask('FLEET-002')
    expect(dialog().getByText('Move TRUCK-1 to North (FLEET-002)?')).toBeTruthy()
    const body = dialog().getByText(/No one in North \(FLEET-001\) will see TRUCK-1/).textContent
    expect(body).toContain('maintenance in North (FLEET-002) will see it.')
    await confirm()
    expect(section().getByRole('status').textContent).toBe('TRUCK-1 is now in North (FLEET-002).')
  })
})

describe('a fleet whose name another fleet has', () => {
  const TWIN = { fleet_id: 'FLEET-003', name: 'North' }
  const message = () => section().getByRole('status').textContent
  beforeEach(() => { fleets = [NORTH, SOUTH, TWIN] })

  it('has its ID in the heading, and as the one a unit leaves', async () => {
    await ask('FLEET-002')
    expect(section().getByText('North (FLEET-001)', { selector: 'div' })).toBeTruthy()
    expect(dialog().getByText('Move TRUCK-1 to South?')).toBeTruthy()
    expect(dialog().getByText(/^No one in North \(FLEET-001\) will see .* maintenance in South will see it/)).toBeTruthy()
  })

  it('has its ID when a unit is unassigned from it', async () => {
    await ask('unassigned')
    expect(dialog().getByText(/^No one in North \(FLEET-001\) will see TRUCK-1/)).toBeTruthy()
  })

  it('has its ID when an unassigned unit moves to it', async () => {
    h.selected = 'TRUCK-2'
    await ask('FLEET-003')
    expect(dialog().getByText('Move TRUCK-2 to North (FLEET-003)?')).toBeTruthy()
    expect(dialog().getByText(/^Fleet managers and maintenance in North \(FLEET-003\) will see it/)).toBeTruthy()
    await confirm()
    expect(message()).toBe('TRUCK-2 is now in North (FLEET-003).')
    expect(section().getByText('North (FLEET-003)', { selector: 'div' })).toBeTruthy()
  })

  it('has its ID once a unit was added to it, and in the note that a unit is listed', async () => {
    await open()
    await press('Add unit')
    type('Unit name', 'TRUCK-1')
    expect(section().getByText(/already in the list, in North \(FLEET-001\)\./)).toBeTruthy()
    type('Unit name', 'TRUCK-9')
    type('Fleet', 'FLEET-003')
    await press('Add')
    expect(message()).toBe('TRUCK-9 added to North (FLEET-003).')
  })

  it('has its ID once it was created', async () => {
    fleets = [NORTH, SOUTH]
    await open()
    expect(section().getByText('North')).toBeTruthy()
    await press('Create fleet')
    type('Fleet ID', 'FLEET-003')
    type('Fleet name', 'North')
    await press('Create')
    expect(message()).toBe('Fleet North (FLEET-003) created. You can pick it now; no unit was moved.')
    expect(section().getByText('North (FLEET-001)', { selector: 'div' })).toBeTruthy()
  })

  it('an open dialog keeps its text when such a fleet turns up; the message then has the ID', async () => {
    fleets = [NORTH, SOUTH]
    await ask('FLEET-002')
    fleets = [NORTH, SOUTH, { fleet_id: 'FLEET-004', name: 'South' }]
    h.api.setUnitFleet.mockImplementationOnce(refuse('boom', 400))   // reads the fleets again
    await confirm()
    expect(dialog().getByText('Move TRUCK-1 to South?')).toBeTruthy()
    await confirm()
    expect(message()).toBe('TRUCK-1 is now in South (FLEET-002).')
  })
})

describe('focus when a form closes', () => {
  const focused = () => document.activeElement

  it.each(['Add unit', 'Create fleet'])('%s: cancel returns it to the button', async (name) => {
    await open()
    await press(name)
    expect(focused().tagName).toBe('INPUT')
    await press('Cancel')
    expect(focused()).toBe(button(name))
  })

  it('so does a save', async () => {
    await open()
    await press('Add unit')
    type('Unit name', 'TRUCK-9')
    type('Fleet', 'FLEET-002')
    await press('Add')
    expect(focused()).toBe(button('Add unit'))
  })

  it('goes to the heading when the button cannot be used any more', async () => {
    h.api.setUnitFleet.mockImplementationOnce(async () => { fleets = []; return refuse('Unknown fleet', 400)() })
    await open()
    await press('Add unit')
    type('Unit name', 'TRUCK-9')
    type('Fleet', 'FLEET-002')
    await press('Add')
    await press('Cancel')
    expect(button('Add unit').disabled).toBe(true)
    expect(focused()).toBe(section().getByRole('heading', { name: 'Fleet' }))
  })

  it('is left alone when it is already somewhere else', async () => {
    const answer = later()
    h.api.setUnitFleet.mockImplementationOnce(() => answer.promise)
    await open()
    await press('Add unit')
    type('Unit name', 'TRUCK-9')
    type('Fleet', 'FLEET-002')
    await press('Add')
    act(() => screen.getByLabelText('Unit').focus())
    answer.resolve({ unit: 'TRUCK-9', fleet_id: 'FLEET-002' })
    await settle()
    expect(shownUnit()).toBe('TRUCK-9')
    expect(focused()).toBe(screen.getByLabelText('Unit'))
  })
})

describe('create fleet', () => {
  async function openForm() {
    await open()
    await press('Create fleet')
  }

  it('checks the ID format before sending', async () => {
    await openForm()
    type('Fleet name', 'East')
    for (const bad of ['fleet-3', 'F', '-FLEET', 'FLEET 3']) {
      type('Fleet ID', bad)
      expect(section().getByText(/2 to 64 capital letters/)).toBeTruthy()
      expect(button('Create').disabled).toBe(true)
      fireEvent.submit(field('Fleet ID').form)
    }
    await settle()
    expect(h.api.createFleet).not.toHaveBeenCalled()
  })

  it('shows a 409 inline and keeps the form', async () => {
    h.api.createFleet.mockImplementationOnce(refuse('Fleet already exists', 409))
    await openForm()
    type('Fleet ID', 'FLEET-001')
    type('Fleet name', 'East')
    await press('Create')
    expect(section().getByRole('alert').textContent).toContain('Fleet already exists')
    expect(field('Fleet ID').value).toBe('FLEET-001')
  })

  it('makes the fleet selectable without moving the unit', async () => {
    await openForm()
    type('Fleet ID', 'FLEET-003')
    type('Fleet name', '  East ')
    h.api.listFleets.mockReturnValue(new Promise(() => {}))   // selectable before the list is read again
    await press('Create')
    expect(h.api.createFleet).toHaveBeenCalledWith({ fleet_id: 'FLEET-003', name: 'East' })
    expect(section().getByRole('status').textContent).toMatch(/East.*created/)
    expect(within(field('Move to')).getByRole('option', { name: 'East (FLEET-003)' })).toBeTruthy()
    expect(field('Move to').value).toBe('')
    expect(section().getByText('North')).toBeTruthy()
    expect(h.api.setUnitFleet).not.toHaveBeenCalled()
  })
})

describe('add unit', () => {
  async function fill(name, fleet = 'FLEET-002') {
    await press('Add unit')
    type('Unit name', name)
    type('Fleet', fleet)
  }

  it('says the name must match, and that units appear by themselves', async () => {
    await open()
    await press('Add unit')
    expect(section().getByText(/exactly.*reports under.*by itself once it reports/)).toBeTruthy()
  })

  it.each([
    ['truck-9', /capital letters/], ['9TRUCK', /capital letters/], ['T'.repeat(25), /capital letters/],
    ['APU-DEMO-07', /demo units/],
  ])('%s is not sent', async (name, why) => {
    await open()
    await fill(name)
    expect(section().getByText(why)).toBeTruthy()
    expect(button('Add').disabled).toBe(true)
    fireEvent.submit(field('Unit name').form)
    await settle()
    expect(h.api.setUnitFleet).not.toHaveBeenCalled()
  })

  it('needs a fleet', async () => {
    await open()
    await press('Add unit')
    type('Unit name', 'TRUCK-9')
    expect(button('Add').disabled).toBe(true)
  })

  it('selects the new unit after the save, even while the API list lags behind', async () => {
    const answer = later()
    h.api.setUnitFleet.mockImplementationOnce(() => answer.promise)
    await open()
    await fill('TRUCK-9')
    await press('Add')
    expect(h.api.setUnitFleet).toHaveBeenCalledWith('TRUCK-9', 'FLEET-002')
    expect(shownUnit()).toBe('TRUCK-1')
    answer.resolve({ unit: 'TRUCK-9', fleet_id: 'FLEET-002' })
    await settle()
    expect(shownUnit()).toBe('TRUCK-9')
    expect(section().getByText('South')).toBeTruthy()
    expect(section().getByRole('status').textContent).toBe('TRUCK-9 added to South.')
    expect(section().queryByLabelText('Unit name')).toBeNull()
  })

  it('does not select it once the admin has picked another unit', async () => {
    const answer = later()
    h.api.setUnitFleet.mockImplementationOnce(() => answer.promise)
    await open()
    await fill('TRUCK-9')
    await press('Add')
    await pickUnit('TRUCK-2')
    expect(section().queryByLabelText('Unit name')).toBeNull()
    answer.resolve({ unit: 'TRUCK-9', fleet_id: 'FLEET-002' })
    await settle()
    expect(shownUnit()).toBe('TRUCK-2')
    expect(section().queryByRole('status')).toBeNull()
  })

  it('a failure stays on the form and selects nothing', async () => {
    h.api.setUnitFleet.mockImplementationOnce(refuse('boom', 500))
    await open()
    await fill('TRUCK-9')
    await press('Add')
    expect(section().getByRole('alert').textContent).toContain('boom')
    expect(field('Unit name').value).toBe('TRUCK-9')
    expect(shownUnit()).toBe('TRUCK-1')
  })

  it('a listed name is not added again, but can be selected', async () => {
    await open()
    await fill('TRUCK-2')
    expect(section().getByText(/TRUCK-2 is already in the list/)).toBeTruthy()
    expect(button('Add').disabled).toBe(true)
    await press('Select TRUCK-2')
    expect(shownUnit()).toBe('TRUCK-2')
    expect(section().queryByLabelText('Unit name')).toBeNull()
    expect(h.api.setUnitFleet).not.toHaveBeenCalled()
  })

  it('a name that got listed meanwhile is found right before sending', async () => {
    await open()
    await fill('TRUCK-9')
    units['TRUCK-9'] = 'FLEET-001'
    await press('Add')
    expect(h.api.setUnitFleet).not.toHaveBeenCalled()
    expect(button('Select TRUCK-9')).toBeTruthy()
  })
})

describe('no units yet', () => {
  beforeEach(() => { units = {}; h.selected = null })

  it('an admin creates the first fleet, then adds the first unit', async () => {
    fleets = []
    await open()
    expect(screen.getByText(/No units found/)).toBeTruthy()
    expect(section().getByText(/no fleets yet/i)).toBeTruthy()
    expect(button('Add unit').disabled).toBe(true)
    await press('Create fleet')
    type('Fleet ID', 'FLEET-001')
    type('Fleet name', 'North')
    await press('Create')
    await press('Add unit')
    type('Unit name', 'TRUCK-1')
    type('Fleet', 'FLEET-001')
    await press('Add')
    expect(shownUnit()).toBe('TRUCK-1')
    expect(section().getByText('North')).toBeTruthy()
    expect(section().getByRole('status').textContent).toBe('TRUCK-1 added to North.')
  })

  it('the form stays when other units turn up, and still selects the added one', async () => {
    await open()
    await press('Add unit')
    type('Unit name', 'TRUCK-9')
    type('Fleet', 'FLEET-001')
    units['TRUCK-1'] = 'FLEET-001'
    await press('Add')
    expect(shownUnit()).toBe('TRUCK-9')
  })
})

describe('the fleet list', () => {
  it('loading says so', async () => {
    h.api.listFleets.mockReturnValue(new Promise(() => {}))
    await open()
    expect(section().getByText('Loading the fleets…')).toBeTruthy()
    expect(section().queryByLabelText('Move to')).toBeNull()
    expect(section().queryByText(/no fleets yet/i)).toBeNull()
  })

  it('failed says so, and Try again reads it again', async () => {
    h.api.listFleets.mockImplementation(refuse('boom', 500))
    await open()
    await settle(5000)
    expect(section().getByRole('alert').textContent).toBe("Couldn't load the fleets: boom")
    expect(section().queryByText(/no fleets yet/i)).toBeNull()
    h.api.listFleets.mockImplementation(async () => ({ fleets }))
    await press('Try again')
    expect(field('Move to')).toBeTruthy()
  })
})
