import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useState } from 'react'
import { render, screen, act, fireEvent, within } from '@testing-library/react'
import { MemoryRouter, Routes, Route, useNavigate } from 'react-router-dom'
import { QueryClientProvider } from '@tanstack/react-query'

// Every page that lists units, against the real hooks and a fake API: what each
// shows when the list is empty, loading, failed, or without the selected unit.
const h = vi.hoisted(() => ({ role: 'admin', selected: null, api: {}, go: null }))
vi.mock('../api/client.js', () => ({ api: h.api }))
vi.mock('../contexts/AuthContext.jsx', async () => {
  const { createContext, useContext } = await import('react')
  const Ctx = createContext(null)
  return { Ctx, useAuth: () => useContext(Ctx) }
})
vi.mock('../components/map/FleetMap.jsx', () => ({
  default: ({ pins }) => <div data-testid="map">{pins.map((p) => <span key={p.unit}>{`${p.unit} ${p.status}`}</span>)}</div>,
}))

import { Ctx } from '../contexts/AuthContext.jsx'
import { createQueryClient } from '../data/queryClient.js'
import { noUnitsText } from '../api/contract.js'
import DashboardPage from './DashboardPage.jsx'
import FleetMapPage from './FleetMapPage.jsx'
import AlertsPage from './AlertsPage.jsx'
import MaintenancePage from './MaintenancePage.jsx'
import APUHistoryPage from './APUHistoryPage.jsx'
import SystemConfigPage from './SystemConfigPage.jsx'
import UnitDetailPage from './UnitDetailPage.jsx'

const LISTS = { Dashboard: DashboardPage, 'Fleet map': FleetMapPage }
const PICKERS = { Alerts: AlertsPage, Maintenance: MaintenancePage, 'APU history': APUHistoryPage, 'Unit settings': SystemConfigPage }
const ALL = Object.entries({ ...LISTS, ...PICKERS })
const PER_UNIT = ['getLatest', 'getShadow', 'getFaults', 'getTelemetry', 'getMaintenance']

const row = (unit, more) => ({ unit, demo: false, fleet_id: 'FLEET-001', fleet_name: 'Northbound Freight', ...more })
const refuse = (status, message) => Promise.reject(Object.assign(new Error(message), { status }))
const unitsAsked = () => PER_UNIT.flatMap((m) => h.api[m].mock.calls.map(([unit]) => unit))
// One act() per step: a list, then the requests its units start, then theirs.
const settle = async (ms = 0) => { for (const t of [ms, 5, 5]) await act(() => vi.advanceTimersByTimeAsync(t)) }
const EMPTY_TEXTS = ['admin', 'fm', 'eu'].map(noUnitsText)
const noEmptyText = () => EMPTY_TEXTS.forEach((t) => expect(screen.queryByText(t)).toBeNull())

function Auth({ children }) {
  const [selectedUnit, setSelectedUnit] = useState(h.selected)
  return (
    <Ctx.Provider value={{ role: h.role, selectedUnit, setSelectedUnit }}>
      <span data-testid="selected">{selectedUnit}</span>
      {children}
    </Ctx.Provider>
  )
}

function Nav() {
  h.go = useNavigate()
  return null
}

async function open(Page, entry = '/') {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <Auth>
        <MemoryRouter initialEntries={[entry]}>
          <Nav />
          <Routes>
            <Route path="/units/:id" element={<Page />} />
            <Route path="*" element={<Page />} />
          </Routes>
        </MemoryRouter>
      </Auth>
    </QueryClientProvider>,
  )
  await settle(10)
}

beforeEach(() => {
  vi.useFakeTimers()
  localStorage.clear()
  h.role = 'admin'; h.selected = null
  Object.assign(h.api, {
    listUnits: vi.fn(async () => ({ units: [row('A'), row('B')] })),
    getLatest: vi.fn(async (unit) => ({ unit, latest: null, link: null })),
    getShadow: vi.fn(async () => ({ shadow_exists: false })),
    getFaults: vi.fn(async () => ({ faults: [] })),
    getTelemetry: vi.fn(async () => ({ telemetry: [] })),
    getMaintenance: vi.fn(async () => ({ records: [] })),
    getLocations: vi.fn(async () => ({ locations: [{ unit: 'A', lat: 1, lon: 2, source: 'assigned' }] })),
    getReleases: vi.fn(async () => ({ releases: [] })),
    addMaintenance: vi.fn(async () => ({})),
    setConfig: vi.fn(async () => ({})),
    sendCommand: vi.fn(async () => ({})),
  })
  return () => vi.useRealTimers()
})

// What each page says about units A and B (B selected) with no data at all.
const NEVER_REPORTED = {
  Dashboard: ['No recent data', 'Offline', 'Northbound Freight'],
  'Fleet map': ['A Offline', /^B has no location/],
  Alerts: ['None across all units'],
  Maintenance: ['No maintenance logged for B yet', 'B · from latest telemetry'],
  'APU history': ['No fault events recorded for B in this time range.'],
  'Unit settings': ['Not reported yet', 'Needs system image 1.2.62 or newer. B is on an unknown version.'],
}

describe.each(ALL)('%s: the unit list', (name, Page) => {
  it.each(['admin', 'fm', 'maint', 'eu'])('empty, %s: says so and asks for no unit', async (role) => {
    h.role = role; h.selected = 'GONE'
    h.api.listUnits.mockResolvedValue({ units: [] })
    h.api.getLocations.mockResolvedValue({ locations: [] })
    await open(Page)
    expect(screen.getByText(noUnitsText(role))).toBeTruthy()
    expect(unitsAsked()).toEqual([])
    expect(screen.queryByText(/None across all units|No active faults|No maintenance logged|No fault events/)).toBeNull()
    expect(document.querySelector('.skeleton')).toBeNull()
  })

  it('loading: no empty text, and nothing asked for the selected unit yet', async () => {
    h.selected = 'GONE'
    h.api.listUnits.mockReturnValue(new Promise(() => {}))
    await open(Page)
    noEmptyText()
    expect(unitsAsked()).toEqual([])
  })

  it('failed: shows the error, not the empty text', async () => {
    h.api.listUnits.mockImplementation(() => refuse(500, 'list broke'))
    await open(Page)
    await settle(5000)
    expect(screen.getByText(/list broke/)).toBeTruthy()
    noEmptyText()
    expect(unitsAsked()).toEqual([])
    expect(screen.queryByRole('region', { name: 'Not in the unit list' })).toBeNull()
  })

  it('renders units that never reported', async () => {
    h.selected = 'B'
    await open(Page)
    for (const text of NEVER_REPORTED[name]) expect(screen.getAllByText(text).length).toBeGreaterThan(0)
    noEmptyText()
  })
})

describe.each(Object.entries(PICKERS))('%s: the selected unit', (_name, Page) => {
  beforeEach(() => { h.role = 'maint' })

  it('is kept while the list has it', async () => {
    h.selected = 'B'
    await open(Page)
    expect(screen.getByLabelText('Unit').value).toBe('B')
  })

  it('falls back to the first listed unit, without a request for the missing one', async () => {
    h.selected = 'GONE'
    await open(Page)
    expect(screen.getByLabelText('Unit').value).toBe('A')
    expect(screen.getByTestId('selected').textContent).toBe('A')
    expect(unitsAsked()).toContain('A')
    expect(unitsAsked()).not.toContain('GONE')
  })

  it('moves on when the unit leaves the list while the page is open', async () => {
    h.selected = 'B'
    await open(Page)
    h.api.listUnits.mockResolvedValue({ units: [row('A')] })
    await settle(31000)
    expect(screen.getByLabelText('Unit').value).toBe('A')
  })
})

describe('an action in progress for a unit that leaves the list', () => {
  it('Maintenance: the open form closes instead of moving to another unit', async () => {
    h.selected = 'B'
    await open(MaintenancePage)
    fireEvent.click(screen.getByRole('button', { name: /Add record/ }))
    expect(screen.getByText('New maintenance record · B')).toBeTruthy()
    h.api.listUnits.mockResolvedValue({ units: [row('A')] })
    await settle(31000)
    expect(screen.queryByText(/New maintenance record/)).toBeNull()
  })

  it('Maintenance: the form follows a unit the person picks', async () => {
    h.selected = 'B'
    await open(MaintenancePage)
    fireEvent.click(screen.getByRole('button', { name: /Add record/ }))
    fireEvent.change(screen.getByLabelText('Unit'), { target: { value: 'A' } })
    await settle()
    expect(screen.getByText('New maintenance record · A')).toBeTruthy()
  })

  it("Maintenance: one unit's records are not shown under another", async () => {
    h.selected = 'B'
    h.api.getMaintenance.mockImplementation((unit) => (unit === 'B'
      ? Promise.resolve({ records: [{ id: 1, ts: 1, type: 'repair', notes: 'belt on B' }] })
      : new Promise(() => {})))
    await open(MaintenancePage)
    expect(screen.getByText('belt on B')).toBeTruthy()
    h.api.listUnits.mockResolvedValue({ units: [row('A')] })
    await settle(31000)
    expect(screen.queryByText('belt on B')).toBeNull()
  })

  it('Maintenance: a form closed that way leaves no draft', async () => {
    h.selected = 'B'
    await open(MaintenancePage)
    const add = () => fireEvent.click(screen.getByRole('button', { name: /Add record/ }))
    const fields = () => [screen.getByRole('combobox', { name: 'Type' }), screen.getByLabelText(/Technician/), screen.getByLabelText('Notes')]
    add()
    fields().forEach((f, i) => fireEvent.change(f, { target: { value: ['repair', 'R. Holt', 'belt on B'][i] } }))
    h.api.listUnits.mockResolvedValue({ units: [row('A')] })
    await settle(31000)
    add()
    expect(fields().map((f) => f.value)).toEqual(['inspection', '', ''])
  })

  it('Unit settings: the confirmation closes instead of naming another unit', async () => {
    h.selected = 'B'
    h.api.getShadow.mockResolvedValue({ reported: { poll_interval_s: 10, firmware_version: '1.2.84' } })
    await open(SystemConfigPage)
    fireEvent.click(screen.getByRole('button', { name: 'Reboot unit' }))
    expect(screen.getByText('Reboot B?')).toBeTruthy()
    h.api.listUnits.mockResolvedValue({ units: [row('A')] })
    await settle(31000)
    expect(screen.queryByText(/^Reboot [AB]\?$/)).toBeNull()
  })
})

describe('a unit that never reported', () => {
  it('is Offline on the dashboard', async () => {
    await open(DashboardPage)
    expect(within(screen.getByRole('link', { name: 'Open A' })).getByText('Offline')).toBeTruthy()
  })
  it('is Offline on the map', async () => {
    await open(FleetMapPage)
    expect(screen.getByText('A Offline')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: 'On the map' })).getByText('Offline')).toBeTruthy()
  })
  it.each(['overview', 'telemetry', 'heater', 'diag', 'remote', 'firmware', 'history'])(
    'has an Offline header and a %s tab that renders', async (tab) => {
      await open(UnitDetailPage, `/units/A?tab=${tab}`)
      const head = document.querySelector('.unit-head')
      expect(within(head).getByText('Offline')).toBeTruthy()
      expect(head.textContent).toContain('Northbound Freight')
      expect(screen.getByRole('tab', { selected: true })).toBeTruthy()
    })
})

describe('UnitDetailPage: a unit the person cannot see', () => {
  const live = () => ({ latest: { ts: Date.now(), batt_v: 12.6, error_n: 0, mode: 'off' }, link: null })
  const notFound = () => refuse(404, 'Unit not found')
  const gone = () => {
    expect(screen.getByText('Unit not found')).toBeTruthy()
    expect(within(screen.getByRole('alert')).getByRole('link', { name: 'Dashboard' }).getAttribute('href')).toBe('/')
    expect(screen.queryAllByRole('tab')).toEqual([])
    expect(screen.queryByRole('button')).toBeNull()
  }

  it('says so with a way back, after one request', async () => {
    h.api.getLatest.mockImplementation(notFound)
    await open(UnitDetailPage, '/units/GONE')
    gone()
    await settle(60000)
    act(() => { window.dispatchEvent(new Event('visibilitychange')) })
    await settle(10)
    expect(h.api.getLatest).toHaveBeenCalledTimes(1)
  })

  it('replaces the controls and old values when access ends while it is open', async () => {
    h.api.getLatest.mockImplementation(async () => live())
    await open(UnitDetailPage, '/units/A')
    expect(screen.getByText('12.6 V')).toBeTruthy()
    h.api.getLatest.mockImplementation(notFound)
    h.api.getLatest.mockClear()
    await settle(16000)
    gone()
    expect(screen.queryByText('12.6 V')).toBeNull()
    const calls = h.api.getShadow.mock.calls.length
    await settle(60000)
    expect(h.api.getLatest).toHaveBeenCalledTimes(1)
    expect(h.api.getShadow).toHaveBeenCalledTimes(calls)
  })

  it('is not decided by the unit list', async () => {
    h.api.getLatest.mockImplementation(async () => live())
    h.api.listUnits.mockResolvedValue({ units: [] })
    await open(UnitDetailPage, '/units/A')
    expect(screen.queryByText('Unit not found')).toBeNull()
    expect(screen.getAllByRole('tab').length).toBeGreaterThan(0)
  })

  it.each([[500, 'Unit not found'], [404, 'Not Found']])('other errors (%s %s) keep the page', async (status, message) => {
    h.api.getLatest.mockImplementation(async () => live())
    await open(UnitDetailPage, '/units/A')
    h.api.getLatest.mockImplementation(() => refuse(status, message))
    await settle(20000)
    expect(screen.queryByText('Unit not found')).toBeNull()
    expect(screen.getAllByRole('tab').length).toBeGreaterThan(0)
    h.api.getLatest.mockClear()
    await settle(31000)
    expect(h.api.getLatest.mock.calls.length).toBeGreaterThan(1)
  })
})

describe('UnitDetailPage: going from one unit to another', () => {
  beforeEach(() => {
    h.api.getLatest.mockImplementation(async () => ({ link: null, latest: {
      ts: Date.now(), batt_v: 12.6, error_n: 0, mode: 'off', engine_status: 'off',
      heater_present: true, heater_state: 'off', heater_comms_ok: true, heater_target_level: 3,
      apu_fw_version: 10104, apu_bundled_fw_version: 10105,
    } }))
    h.api.getReleases.mockResolvedValue({ releases: ['1.2.84'], latest: '1.2.84' })
  })
  const back = async () => { act(() => h.go(-1)); await settle() }
  const ACTIONS = [
    ['remote', 'Start climate', 'Send'],
    ['remote', 'Stop APU', 'Send'],
    ['heater', 'Turn on', 'Send'],
    ['overview', 'Start climate', 'Send'],
    ['overview', 'Turn heater on', 'Send'],
    ['firmware', 'Push OTA update', 'Push update'],
    ['firmware', 'Flash APU firmware', 'Flash APU firmware'],
  ]
  const ask = async (tab, action) => {
    // A first, so its data is already there on the way back.
    await open(UnitDetailPage, `/units/A?tab=${tab}`)
    act(() => h.go(`/units/B?tab=${tab}`))
    await settle()
    fireEvent.click(screen.getByRole('button', { name: action }))
    expect(screen.getByRole('dialog').textContent).toMatch(/\bB\b/)
  }

  it.each(ACTIONS)('%s, %s: the open dialog closes and nothing is sent', async (tab, action) => {
    await ask(tab, action)
    await back()
    expect(document.querySelector('.unit-id').textContent).toBe('A')
    expect(screen.getByRole('button', { name: action })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(h.api.sendCommand).not.toHaveBeenCalled()
  })

  it.each(ACTIONS)('%s, %s: a send still in flight leaves nothing on the next unit', async (tab, action, confirm) => {
    let answer
    h.api.sendCommand.mockReturnValue(new Promise((r) => { answer = r }))
    await ask(tab, action)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: confirm }))
    await settle()
    await back()
    answer({})
    await settle()
    expect(h.api.sendCommand.mock.calls.map(([unit]) => unit)).toEqual(['B'])
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText(/queued|Pending|Applied/)).toBeNull()
  })

  it.each([['heater', 'Turn on', 'Send', /Pending/], ['firmware', 'Push OTA update', 'Push update', /OTA queued/]])(
    '%s: the sent state stays with its unit', async (tab, action, confirm, state) => {
      await ask(tab, action)
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: confirm }))
      await settle()
      expect(screen.getByText(state)).toBeTruthy()
      await back()
      expect(screen.queryByText(state)).toBeNull()
    })
})

describe('a save still in flight when the unit changes', () => {
  const pick = async (unit) => { fireEvent.change(screen.getByLabelText('Unit'), { target: { value: unit } }); await settle() }
  const OUTCOMES = [['success', (d) => d.resolve({})], ['failure', (d) => d.reject(new Error('boom'))]]
  const hold = (call) => {
    const d = {}
    h.api[call].mockReturnValue(new Promise((resolve, reject) => Object.assign(d, { resolve, reject })))
    return d
  }
  beforeEach(() => {
    h.selected = 'B'
    h.api.getShadow.mockResolvedValue({ reported: { poll_interval_s: 10, firmware_version: '1.2.84' } })
  })

  // Saved: the draft is used up, so it can't be logged on both units.
  it.each([[...OUTCOMES[0], ''], [...OUTCOMES[1], 'belt']])('Maintenance, %s: is not shown for the new unit, whose form stays open', async (_name, finish, notes) => {
    const d = hold('addMaintenance')
    await open(MaintenancePage)
    fireEvent.click(screen.getByRole('button', { name: /Add record/ }))
    fireEvent.change(screen.getByLabelText('Notes'), { target: { value: 'belt' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save record' }))
    await pick('A')
    expect(screen.getByLabelText('Notes').disabled).toBe(true)   // nothing typed now could be lost
    await act(async () => finish(d))
    await settle()
    expect(h.api.addMaintenance.mock.calls[0][0].unit).toBe('B')
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByText('New maintenance record · A')).toBeTruthy()
    expect(screen.getByLabelText('Notes').value).toBe(notes)
    expect(screen.getByLabelText('Notes').disabled).toBe(false)
  })

  it('Maintenance: Cancel clears the draft', async () => {
    await open(MaintenancePage)
    const add = () => fireEvent.click(screen.getByRole('button', { name: /Add record/ }))
    const fields = () => [screen.getByRole('combobox', { name: 'Type' }), screen.getByLabelText(/Technician/), screen.getByLabelText('Notes')]
    add()
    fields().forEach((f, i) => fireEvent.change(f, { target: { value: ['repair', 'R. Holt', 'belt'][i] } }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    add()
    expect(fields().map((f) => f.value)).toEqual(['inspection', '', ''])
  })

  it('Maintenance: a result already shown goes with its unit', async () => {
    h.api.addMaintenance.mockRejectedValue(new Error('boom'))
    await open(MaintenancePage)
    fireEvent.click(screen.getByRole('button', { name: /Add record/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Save record' }))
    await settle()
    expect(screen.getByRole('status').textContent).toBe("Couldn't save the record: boom")
    await pick('A')
    expect(screen.queryByRole('status')).toBeNull()
  })

  it.each(OUTCOMES.flatMap(([name, finish]) => [
    ['interval', name, finish], ['reboot', name, finish],
  ]))('Unit settings, %s %s: is not shown for the new unit', async (what, _name, finish) => {
    const d = hold('setConfig')
    await open(SystemConfigPage)
    if (what === 'interval') fireEvent.click(screen.getByRole('radio', { name: '15 s' }))
    fireEvent.click(screen.getByRole('button', { name: what === 'interval' ? 'Change interval' : 'Reboot unit' }))
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button').at(-1))
    await settle()
    await pick('A')
    await act(async () => finish(d))
    await settle()
    expect(h.api.setConfig.mock.calls.map(([unit]) => unit)).toEqual(['B'])
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('Maintenance: records that fail to load', () => {
  it('shows the error, not an empty history', async () => {
    h.selected = 'B'
    h.api.getMaintenance.mockRejectedValue(new Error('records broke'))
    await open(MaintenancePage)
    expect(screen.getByText('⚠ records broke')).toBeTruthy()
    expect(screen.queryByText(/No maintenance logged/)).toBeNull()
    expect(document.querySelector('.skeleton')).toBeNull()
    expect(screen.getAllByRole('button', { name: /Add record/ })).toHaveLength(1)
    h.api.getMaintenance.mockResolvedValue({ records: [] })
    fireEvent.change(screen.getByLabelText('Unit'), { target: { value: 'A' } })
    await settle()
    expect(screen.queryByText(/records broke/)).toBeNull()
    expect(screen.getByText('No maintenance logged for A yet')).toBeTruthy()
  })
})

describe('Maintenance: the form around a save', () => {
  const add = () => fireEvent.click(screen.getByRole('button', { name: /Add record/ }))
  const fields = () => [screen.getByRole('combobox', { name: 'Type' }), screen.getByLabelText(/Technician/), screen.getByLabelText('Notes')]
  const cancel = () => screen.getByRole('button', { name: 'Cancel' })
  const save = async (answer) => {
    h.selected = 'B'
    h.api.addMaintenance.mockReturnValue(answer)
    await open(MaintenancePage)
    add()
    fields().forEach((f, i) => fireEvent.change(f, { target: { value: ['repair', 'R. Holt', 'belt'][i] } }))
    fireEvent.click(screen.getByRole('button', { name: 'Save record' }))
  }

  it('Cancel waits for the save, and works again after a failure', async () => {
    let fail
    await save(new Promise((_r, reject) => { fail = reject }))
    expect(cancel().disabled).toBe(true)
    await act(async () => fail(new Error('boom')))
    expect(cancel().disabled).toBe(false)
    expect(fields().map((f) => f.value)).toEqual(['repair', 'R. Holt', 'belt'])
  })

  it('a saved record leaves its technician for the next one', async () => {
    let done
    await save(new Promise((resolve) => { done = resolve }))
    await act(async () => done({}))
    add()
    expect(fields().map((f) => f.value)).toEqual(['inspection', 'R. Holt', ''])
  })
})

// The dialog ends with its request, so the page can be used again.
describe('a refused request ends its confirmation', () => {
  beforeEach(() => {
    h.api.getLatest.mockImplementation(async () => ({ link: null, latest: {
      ts: Date.now(), error_n: 0, mode: 'off', heater_present: true, heater_state: 'off',
      apu_fw_version: 10104, apu_bundled_fw_version: 10105,
    } }))
    h.api.getReleases.mockResolvedValue({ releases: ['1.2.84'], latest: '1.2.84' })
    h.api.getShadow.mockResolvedValue({ reported: { poll_interval_s: 10, firmware_version: '1.2.84' } })
    for (const call of ['sendCommand', 'setConfig', 'clearLocation']) h.api[call] = vi.fn(() => refuse(500, 'boom'))
  })
  it.each([
    ['remote', UnitDetailPage, '/units/A?tab=remote', 'Start climate', 'sendCommand'],
    ['overview heater', UnitDetailPage, '/units/A', 'Turn heater on', 'sendCommand'],
    ['heater', UnitDetailPage, '/units/A?tab=heater', 'Turn on', 'sendCommand'],
    ['OTA push', UnitDetailPage, '/units/A?tab=firmware', 'Push OTA update', 'sendCommand'],
    ['APU flash', UnitDetailPage, '/units/A?tab=firmware', 'Flash APU firmware', 'sendCommand'],
    ['reboot', SystemConfigPage, '/', 'Reboot unit', 'setConfig'],
    ['map removal', FleetMapPage, '/', 'Remove location for A', 'clearLocation'],
  ])('%s', async (_name, Page, entry, action, call) => {
    await open(Page, entry)
    fireEvent.click(screen.getByRole('button', { name: action }))
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button').at(-1))
    await settle()
    expect(h.api[call]).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: action }).disabled).toBe(false)
  })
})
