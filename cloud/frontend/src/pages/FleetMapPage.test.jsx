import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const state = vi.hoisted(() => ({
  role: 'admin',
  units: [],
  locations: [],
  setMutate: null,
  clearMutate: null,
  mapProps: null,
}))

vi.mock('../contexts/AuthContext.jsx', () => ({ useAuth: () => ({ role: state.role }) }))

vi.mock('../data/hooks.js', () => ({
  useUnits: () => ({ data: state.units, isLoading: false }),
  useLocations: () => ({ data: state.locations, isLoading: false, error: null, refetch: vi.fn() }),
  useFleetLatest: () => ({
    byUnit: {
      'TRUCK-001': { ts: Date.now(), error_n: 0, error: 'none', batt_v: 12.6, oil_ok: true, mode: 'off', control_status: 'off', engine_status: 'off', rpm: 0 },
      'APU-DEMO-01': { ts: Date.now(), error_n: 1, error: 'Low oil pressure', batt_v: 13, oil_ok: false, mode: 'off', control_status: 'off', engine_status: 'off', rpm: 0 },
    },
    pending: {},
  }),
  useSetLocation: () => ({ mutate: state.setMutate, isPending: false }),
  useClearLocation: () => ({ mutate: state.clearMutate, isPending: false }),
}))

// Leaflet needs real layout; the page is tested against a stand-in map that
// records its props and lets the test "click" a map position.
vi.mock('../components/map/FleetMap.jsx', () => ({
  default: (props) => {
    state.mapProps = props
    return (
      <div data-testid="map">
        {props.pins.map((p) => <span key={p.unit} data-testid="pin">{p.unit}</span>)}
        <button onClick={() => props.onPick(40.1, -95.2)}>test-pick</button>
      </div>
    )
  },
}))

import FleetMapPage from './FleetMapPage.jsx'

const DEMO_LOC = { unit: 'APU-DEMO-01', lat: 32.77, lon: -96.79, label: 'Dallas, TX (demo)', source: 'demo' }
const renderPage = () => render(<MemoryRouter><FleetMapPage /></MemoryRouter>)

describe('FleetMapPage', () => {
  beforeEach(() => {
    state.role = 'admin'
    state.units = [{ unit: 'TRUCK-001', demo: false }, { unit: 'APU-DEMO-01', demo: true }]
    state.locations = [DEMO_LOC]
    state.setMutate = vi.fn()
    state.clearMutate = vi.fn()
    state.mapProps = null
  })

  it('says locations are assigned, not GPS', () => {
    renderPage()
    expect(screen.getByText("Assigned locations — units don't report GPS yet.")).toBeTruthy()
  })

  it('lists placed units on the map and the rest under "Not placed yet"', () => {
    renderPage()
    const placed = screen.getByRole('region', { name: 'On the map' })
    const unplaced = screen.getByRole('region', { name: '1 unit not placed' })
    expect(within(placed).getByText('APU-DEMO-01')).toBeTruthy()
    expect(within(unplaced).getByText(/TRUCK-001 has no location, so it's missing from the map and gets no local weather or time zone\./)).toBeTruthy()
    expect(screen.getAllByTestId('pin').map((p) => p.textContent)).toEqual(['APU-DEMO-01'])
    expect(state.mapProps.pins[0]).toMatchObject({ unit: 'APU-DEMO-01', tone: 'err', source: 'demo' })
  })

  it('no locations at all: empty map, every unit under "Not placed yet"', () => {
    state.locations = []
    renderPage()
    expect(state.mapProps.pins).toEqual([])
    expect(screen.queryByRole('region', { name: 'On the map' })).toBeNull()
    const unplaced = screen.getByRole('region', { name: '2 units not placed' })
    expect(within(unplaced).getByText(/TRUCK-001 has no location/)).toBeTruthy()
    expect(within(unplaced).getByText(/APU-DEMO-01 has no location/)).toBeTruthy()
  })

  it('puts the not-placed call to action before "On the map"', () => {
    renderPage()
    const h1 = screen.getByText('1 unit not placed')
    const h2 = screen.getByText('On the map')
    expect(h1.compareDocumentPosition(h2) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Set location for TRUCK-001' }).textContent).toBe('Set location for TRUCK-001')
  })

  it('orders "On the map" by attention: fault before healthy', () => {
    state.locations = [
      { unit: 'TRUCK-001', lat: 37.72, lon: -88.87, label: 'Shop', source: 'assigned' }, DEMO_LOC,
    ]
    renderPage()
    const names = within(screen.getByRole('region', { name: 'On the map' })).getAllByText(/^(TRUCK-001|APU-DEMO-01)$/).map((e) => e.textContent)
    expect(names).toEqual(['APU-DEMO-01', 'TRUCK-001'])
  })

  it('read-only roles keep the not-placed copy but get no button', () => {
    state.role = 'eu'
    renderPage()
    expect(screen.getByText(/TRUCK-001 has no location/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Set location for/ })).toBeNull()
  })

  it('sets a location from typed coordinates', () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Set location for TRUCK-001' }))
    fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '32.9' } })
    fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '-97.04' } })
    fireEvent.change(screen.getByLabelText('Label (optional)'), { target: { value: 'Yard' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save location' }))
    expect(state.setMutate).toHaveBeenCalledTimes(1)
    expect(state.setMutate.mock.calls[0][0]).toEqual({ unit: 'TRUCK-001', lat: 32.9, lon: -97.04, label: 'Yard' })
  })

  it('explains the location drives the unit\'s weather and time zone', () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Set location for TRUCK-001' }))
    expect(screen.getByText(/weather forecast and local time zone/)).toBeTruthy()
  })

  it('warns when the location was saved but could not be sent to the unit', () => {
    state.setMutate = vi.fn((_vars, opts) => opts.onSuccess({ unit_synced: false }))
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Set location for TRUCK-001' }))
    fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '32.9' } })
    fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '-97.04' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save location' }))
    expect(screen.getByRole('status').textContent).toMatch(/couldn't be sent to the unit/)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('no warning when the unit was updated', () => {
    state.setMutate = vi.fn((_vars, opts) => opts.onSuccess({ unit_synced: true }))
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Set location for TRUCK-001' }))
    fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '32.9' } })
    fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '-97.04' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save location' }))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('Show re-centres the map on every press, even for the unit already selected', () => {
    state.locations = [DEMO_LOC, { unit: 'TRUCK-001', lat: 37.72, lon: -88.87, label: 'Shop', source: 'assigned' }]
    renderPage()
    const onMap = screen.getByRole('region', { name: 'On the map' })
    const show = within(onMap).getAllByRole('button', { name: 'Show' })[0]
    fireEvent.click(show)
    const first = state.mapProps.focus
    fireEvent.click(show)
    const second = state.mapProps.focus
    expect(first.unit).toBe(second.unit)
    expect(second.n).toBe(first.n + 1)   // a new request, so the map pans again
  })

  it('lists saved locations for units that are not in the unit list, and lets admins remove them', () => {
    state.locations = [DEMO_LOC, { unit: 'OLD-UNIT-9', lat: 30, lon: -90, label: 'Old yard', source: 'assigned' }]
    renderPage()
    const sec = screen.getByRole('region', { name: 'Not in the unit list' })
    expect(within(sec).getByText('OLD-UNIT-9')).toBeTruthy()
    fireEvent.click(within(sec).getByRole('button', { name: 'Remove location for OLD-UNIT-9' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(state.clearMutate.mock.calls[0][0]).toBe('OLD-UNIT-9')
  })

  it('read-only roles see unlisted locations but cannot remove them', () => {
    state.role = 'eu'
    state.locations = [{ unit: 'OLD-UNIT-9', lat: 30, lon: -90, label: null, source: 'assigned' }]
    renderPage()
    const sec = screen.getByRole('region', { name: 'Not in the unit list' })
    expect(within(sec).queryByRole('button', { name: /Remove location/ })).toBeNull()
  })

  it('clicking the map fills the coordinates', () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Set location for TRUCK-001' }))
    fireEvent.click(screen.getByText('test-pick'))
    expect(screen.getByLabelText('Latitude').value).toBe('40.1')
    expect(screen.getByLabelText('Longitude').value).toBe('-95.2')
    expect(state.mapProps.placing).toMatchObject({ unit: 'TRUCK-001', lat: 40.1, lon: -95.2 })
  })

  it('invalid coordinates show field errors and are not sent', () => {
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Set location for TRUCK-001' }))
    fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '32,77' } })
    fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '200' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save location' }))
    expect(screen.getByText(/Latitude must be/)).toBeTruthy()
    expect(screen.getByText(/Longitude must be/)).toBeTruthy()
    expect(state.setMutate).not.toHaveBeenCalled()
  })

  it('removes a placed location after confirmation', () => {
    state.locations = [DEMO_LOC, { unit: 'TRUCK-001', lat: 33, lon: -97, label: null, source: 'assigned' }]
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Remove location for TRUCK-001' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(state.clearMutate.mock.calls[0][0]).toBe('TRUCK-001')
  })

  it('an open removal cannot be sent without permission', () => {
    state.locations = [{ unit: 'TRUCK-001', lat: 33, lon: -97, label: null, source: 'assigned' }]
    const { rerender } = renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Remove location for TRUCK-001' }))
    state.role = 'eu'
    rerender(<MemoryRouter><FleetMapPage /></MemoryRouter>)
    expect(screen.getByRole('button', { name: 'Remove' }).disabled).toBe(true)
    expect(within(screen.getByRole('dialog')).getByText("Your role (eu) can't perform this action.")).toBeTruthy()
  })

  it('demo units never get edit controls, even for admins', () => {
    renderPage()
    expect(screen.getByRole('button', { name: 'Set location for TRUCK-001' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /location for APU-DEMO-01/ })).toBeNull()
  })

  it('read-only roles (maint, eu) get no edit controls', () => {
    for (const role of ['maint', 'eu']) {
      state.role = role
      const { unmount } = renderPage()
      expect(screen.queryAllByRole('button', { name: /Set location for|Remove location for/ })).toHaveLength(0)
      unmount()
    }
  })

  describe('a result that comes after its form was left', () => {
    const at = (unit) => ({ unit, lat: 1, lon: 2, label: null, source: 'assigned' })
    beforeEach(() => { state.units = [{ unit: 'T-1', demo: false }, { unit: 'T-2', demo: false }] })
    // Saves T-1, cancels its form while that runs, then opens `next`'s form.
    const saveThenOpen = (next) => {
      state.locations = []
      renderPage()
      fireEvent.click(screen.getByRole('button', { name: 'Set location for T-1' }))
      fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '1' } })
      fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '2' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save location' }))
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      fireEvent.click(screen.getByRole('button', { name: `Set location for ${next}` }))
      return state.setMutate.mock.calls[0][1]
    }

    it.each(['T-2', 'T-1'])('a save error does not show in the form opened since (%s)', (next) => {
      const { onError } = saveThenOpen(next)
      act(() => onError(new Error('late failure')))
      expect(screen.getByRole('heading', { name: `Place ${next}` })).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.getByRole('status').textContent).toMatch(/^Couldn't save T-1's location: late failure/)
    })

    it.each(['T-2', 'T-1'])('a save does not close the form opened since (%s), or move the map', (next) => {
      const { onSuccess } = saveThenOpen(next)
      act(() => onSuccess({ unit_synced: true }))
      expect(screen.getByRole('heading', { name: `Place ${next}` })).toBeTruthy()
      expect(state.mapProps.focus).toBeNull()
    })

    it('a save still says, by name, that it did not reach the unit', () => {
      const { onSuccess } = saveThenOpen('T-2')
      act(() => onSuccess({ unit_synced: false }))
      expect(screen.getByRole('status').textContent).toMatch(/^T-1's location is saved, but/)
    })

    it('a save pans to the position saved, which the list may not have yet', () => {
      state.locations = []
      renderPage()
      fireEvent.click(screen.getByRole('button', { name: 'Set location for T-1' }))
      fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '1' } })
      fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '2' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save location' }))
      act(() => state.setMutate.mock.calls[0][1].onSuccess({ unit_synced: true }))
      expect(state.mapProps.focus).toMatchObject({ unit: 'T-1', at: { lat: 1, lon: 2 } })
    })

    it('an error shows in its own form', () => {
      state.setMutate = vi.fn((_v, opts) => opts.onError(new Error('refused')))
      renderPage()
      fireEvent.click(screen.getByRole('button', { name: 'Set location for T-1' }))
      fireEvent.change(screen.getByLabelText('Latitude'), { target: { value: '1' } })
      fireEvent.change(screen.getByLabelText('Longitude'), { target: { value: '2' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save location' }))
      expect(screen.getByRole('alert').textContent).toBe('refused')
      expect(screen.queryByRole('status')).toBeNull()
    })

    it("a removal does not close another unit's confirmation", () => {
      state.locations = [at('T-1'), at('T-2')]
      renderPage()
      fireEvent.click(screen.getByRole('button', { name: 'Remove location for T-1' }))
      fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      fireEvent.click(screen.getByRole('button', { name: 'Remove location for T-2' }))
      act(() => state.clearMutate.mock.calls[0][1].onSettled())
      expect(screen.getByText('Remove location for T-2?')).toBeTruthy()
    })

    it('an open removal keeps its text when the unit list changes', () => {
      state.locations = [at('T-1')]
      const { rerender } = renderPage()
      fireEvent.click(screen.getByRole('button', { name: 'Remove location for T-1' }))
      const text = screen.getByRole('dialog').textContent
      state.units = [{ unit: 'T-2', demo: false }]
      rerender(<MemoryRouter><FleetMapPage /></MemoryRouter>)
      expect(screen.getByRole('dialog').textContent).toBe(text)
    })
  })
})
