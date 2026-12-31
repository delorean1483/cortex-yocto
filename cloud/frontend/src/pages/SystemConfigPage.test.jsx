import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

const state = vi.hoisted(() => ({ role: 'admin', unit: 'TRUCK-001', shadow: null, mutate: null, navigate: null }))

vi.mock('react-router-dom', () => ({ useNavigate: () => state.navigate }))

vi.mock('../contexts/AuthContext.jsx', () => ({
  useAuth: () => ({ role: state.role, selectedUnit: state.unit, setSelectedUnit: vi.fn() }),
}))
vi.mock('../data/hooks.js', () => ({
  useUnits: () => ({ data: [{ unit: 'TRUCK-001', demo: false }, { unit: 'APU-DEMO-01', demo: true }] }),
  useShadow: () => ({ data: state.shadow }),
  useUnitLatest: () => ({ data: { ts: Date.now(), apu_fw_version: 10104, error_n: 0, error: 'none', batt_v: 12.5, oil_ok: true, mode: 'off', control_status: 'off', engine_status: 'off', rpm: 0 } }),
  useSetConfig: () => ({ mutate: state.mutate, isPending: false }),
}))

import SystemConfigPage from './SystemConfigPage.jsx'

describe('SystemConfigPage', () => {
  beforeEach(() => {
    state.role = 'admin'
    state.unit = 'TRUCK-001'
    state.shadow = { reported: { poll_interval_s: 10, firmware_version: '1.2.57', ota_status: 'idle' } }
    state.navigate = vi.fn()
    state.mutate = vi.fn((vars, opts) => opts?.onSuccess?.())
  })

  it('shows the interval the unit reports and unit info', () => {
    render(<SystemConfigPage />)
    expect(screen.getByText('Every 10 seconds')).toBeTruthy()
    expect(screen.getByText('1.2.57')).toBeTruthy()
    expect(screen.getByText('1.1.4')).toBeTruthy()
    expect(screen.queryByText(/report mode/i)).toBeNull()
  })

  it('changes the interval through a confirmation and shows Pending', () => {
    render(<SystemConfigPage />)
    fireEvent.click(screen.getByRole('radio', { name: '15 s' }))
    fireEvent.click(screen.getByRole('button', { name: 'Change interval' }))            // opens the dialog
    expect(state.mutate).not.toHaveBeenCalled()
    fireEvent.click(screen.getAllByRole('button', { name: 'Change interval' }).at(-1)) // dialog's confirm
    expect(state.mutate.mock.calls[0][0]).toEqual({ unit: 'TRUCK-001', config: { poll_interval_s: 15 } })
    expect(screen.getByText('Pending').className).toContain('t-warn')
  })

  it('an open confirmation keeps the interval it was opened with', () => {
    render(<SystemConfigPage />)
    fireEvent.click(screen.getByRole('radio', { name: '15 s' }))
    fireEvent.click(screen.getByRole('button', { name: 'Change interval' }))
    fireEvent.click(screen.getByRole('radio', { name: '20 s' }))
    expect(screen.getByText('Change reporting interval to 15 s?')).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'Change interval' }).at(-1))
    expect(state.mutate.mock.calls[0][0].config).toEqual({ poll_interval_s: 15 })
  })

  it('does not re-send the same interval while it is still pending', () => {
    render(<SystemConfigPage />)
    fireEvent.click(screen.getByRole('radio', { name: '15 s' }))
    fireEvent.click(screen.getByRole('button', { name: 'Change interval' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Change interval' }).at(-1))
    expect(state.mutate).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Change interval' }).disabled).toBe(true)   // 15 s already pending
    fireEvent.click(screen.getByRole('radio', { name: '20 s' }))
    expect(screen.getByRole('button', { name: 'Change interval' }).disabled).toBe(false)  // a different value is fine
  })

  it('shows an out-of-range reported interval as-is', () => {
    state.shadow = { reported: { poll_interval_s: 30, firmware_version: '1.2.57' } }
    render(<SystemConfigPage />)
    expect(screen.getByText('Every 30 seconds')).toBeTruthy()
    expect(screen.getByText(/set outside this page/)).toBeTruthy()
    expect(screen.getByRole('radio', { name: '5 s' })).toBeTruthy()
  })

  it('no shadow yet: dashes, no crash', () => {
    state.shadow = undefined
    render(<SystemConfigPage />)
    expect(screen.getByText('Not reported yet')).toBeTruthy()
  })

  it('reboot asks first, then sends reboot (unit has the reboot-loop guard)', () => {
    state.shadow = { reported: { poll_interval_s: 10, firmware_version: '1.2.62' } }
    render(<SystemConfigPage />)
    fireEvent.click(screen.getByRole('button', { name: 'Reboot unit' }))
    expect(screen.getByText(/cold power cycle and will be offline for about 1–2 minutes/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reboot' }))
    expect(state.mutate.mock.calls[0][0]).toEqual({ unit: 'TRUCK-001', config: { reboot: true } })
  })

  it('reboot is disabled on older system images, which would reboot again on every start', () => {
    // Before 1.2.62 the agent cleared desired.reboot only in a report that never
    // went out before the cold reset, so a remote reboot could loop. The API
    // refuses it too (409); the page explains instead of offering it.
    state.shadow = { reported: { poll_interval_s: 10, firmware_version: '1.2.57' } }
    render(<SystemConfigPage />)
    expect(screen.getByRole('button', { name: 'Reboot unit' }).disabled).toBe(true)
    expect(screen.getByText('Needs system image 1.2.62 or newer. TRUCK-001 is on 1.2.57.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Go to Firmware' }))
    expect(state.navigate).toHaveBeenCalledWith('/units/TRUCK-001?tab=firmware')
    expect(state.mutate).not.toHaveBeenCalled()
  })

  it('says settings apply to one unit and hints while the button is disabled', () => {
    render(<SystemConfigPage />)
    expect(screen.getByText('Settings apply to one unit at a time.')).toBeTruthy()
    expect(screen.getByText('Pick a new value to enable')).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: '15 s' }))
    expect(screen.queryByText('Pick a new value to enable')).toBeNull()
  })

  it('no go-to-firmware row when the image supports reboot', () => {
    state.shadow = { reported: { poll_interval_s: 10, firmware_version: '1.2.62' } }
    render(<SystemConfigPage />)
    expect(screen.queryByRole('button', { name: 'Go to Firmware' })).toBeNull()
  })

  it('maint can change the interval but not reboot; eu can do neither', () => {
    state.role = 'maint'
    const { unmount } = render(<SystemConfigPage />)
    expect(screen.getByRole('radio', { name: '15 s' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Reboot unit' })).toBeNull()
    unmount()
    state.role = 'eu'
    render(<SystemConfigPage />)
    expect(screen.queryByRole('radio', { name: '15 s' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reboot unit' })).toBeNull()
  })

  it('demo units are read-only', () => {
    state.unit = 'APU-DEMO-01'
    render(<SystemConfigPage />)
    expect(screen.getByText("Demo units can't be configured.")).toBeTruthy()
    expect(screen.queryByRole('radio', { name: '15 s' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Reboot unit' })).toBeNull()
  })
})
