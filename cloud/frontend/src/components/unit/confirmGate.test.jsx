import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'

// While a confirmation is open it can be sent only when the control that opened
// it could be used, for the same reason, and again once that has passed.
const h = vi.hoisted(() => ({ mutate: vi.fn(), role: 'admin' }))
vi.mock('../../data/hooks.js', () => ({
  useCommand: () => ({ mutate: h.mutate, isPending: false }),
  useShadow: () => ({ data: null }),
  useReleases: () => ({ data: { releases: ['1.2.84'], latest: '1.2.84' } }),
}))
vi.mock('../../contexts/AuthContext.jsx', () => ({ useAuth: () => ({ role: h.role }) }))
vi.mock('../../config/flags.js', () => ({ APU_OTA_ENABLED: true }))

import OverviewTab from './OverviewTab.jsx'
import RemoteControlTab from './RemoteControlTab.jsx'
import HeaterTab from './HeaterTab.jsx'
import FirmwareTab from './FirmwareTab.jsx'

const NOW = Date.now()
const LEVEL = {
  ts: NOW, error_n: 0, mode: 'off', engine_status: 'off', heater_present: true, heater_state: 'off',
  heater_type: 1, heater_phase: 'off', heater_control: 'level', heater_fault: 0,
  heater_comms_ok: true, heater_target_level: 3, apu_fw_version: 10104, apu_bundled_fw_version: 10105,
}
const SETPOINT = { ...LEVEL, heater_control: 'setpoint', heater_setpoint_f: 70 }
const RUNNING = { ...LEVEL, mode: 'climate', heater_phase: 'running', heater_state: 'running' }

const offline = { tele: { ts: NOW - 3600000 }, why: /^Unit is offline — starting is unavailable/ }
const silent = { tele: { ts: NOW - 3600000, link: { apu: 'down', since: 1, heartbeat_ts: NOW } }, why: /^The APU is not answering — starting is unavailable/ }
const fault = { tele: { heater_fault: 1, heater_phase: 'fault' }, why: /^Clear the heater fault/ }
const engine = { tele: { engine_status_n: 3 }, why: /must be OFF to flash/ }
const flashing = { tele: { apu_flash_state: 'flashing' }, why: /flash is already in progress/ }
const role = { role: 'eu', why: "Your role (eu) can't perform this action." }
const demo = { isDemo: true, why: /^Demo units/ }

const ACTIONS = [
  ['Remote: start climate', RemoteControlTab, 'Start climate', LEVEL, { offline, silent, role, demo }],
  ['Remote: start battery charge', RemoteControlTab, 'Start battery charge', LEVEL, { offline, silent, role, demo }],
  ['Overview: start climate', OverviewTab, 'Start climate', LEVEL, { offline, silent, role, demo }],
  ['Overview: heater on', OverviewTab, 'Turn heater on', LEVEL, { offline, silent, fault, role, demo }],
  ['Heater: on', HeaterTab, 'Turn on', LEVEL, { offline, silent, fault, role, demo }],
  ['Heater: level', HeaterTab, 'Set', LEVEL, { role, demo }],
  ['Heater: setpoint', HeaterTab, 'Set', SETPOINT, { role, demo }],
  ['Firmware: OTA push', FirmwareTab, 'Push OTA update', LEVEL, { role, demo }],
  ['Firmware: APU flash', FirmwareTab, 'Flash APU firmware', LEVEL, { engine, flashing, role, demo }],
]
const CASES = ACTIONS.flatMap(([name, Tab, action, tele, gates]) =>
  Object.entries(gates).map(([gate, g]) => [name, gate, Tab, action, tele, g]))

const sendButton = () => within(screen.getByRole('dialog')).getAllByRole('button').at(-1)

describe('an open confirmation follows its control', () => {
  beforeEach(() => { h.mutate.mockClear(); h.role = 'admin' })

  it.each(CASES)('%s, %s', (_name, _gate, Tab, action, tele, g) => {
    const ui = (over = {}) => <Tab unit="U-1" isDemo={!!over.isDemo} tele={{ ...tele, ...over.tele }} />
    const { rerender } = render(ui())
    const control = screen.getByRole('button', { name: action })
    fireEvent.click(control)
    const title = screen.getByRole('dialog').querySelector('#confirm-title').textContent

    h.role = g.role || 'admin'
    rerender(ui(g))
    expect(control.disabled).toBe(true)
    expect(screen.getByRole('dialog').querySelector('#confirm-title').textContent).toBe(title)
    expect(within(screen.getByRole('dialog')).getByText(g.why)).toBeTruthy()
    expect(sendButton().disabled).toBe(true)
    fireEvent.click(sendButton())
    expect(h.mutate).not.toHaveBeenCalled()

    h.role = 'admin'
    rerender(ui())
    expect(within(screen.getByRole('dialog')).queryByText(g.why)).toBeNull()
    fireEvent.click(sendButton())
    expect(h.mutate).toHaveBeenCalledTimes(1)
  })

  it('a start waits for telemetry; Stop does not', () => {
    const { rerender } = render(<RemoteControlTab unit="U-1" tele={LEVEL} />)
    fireEvent.click(screen.getByRole('button', { name: 'Start climate' }))
    rerender(<RemoteControlTab unit="U-1" tele={undefined} />)
    expect(within(screen.getByRole('dialog')).getByText(/^No telemetry yet/)).toBeTruthy()
    expect(sendButton().disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stop APU' }))
    expect(sendButton().disabled).toBe(false)
  })

  it.each([
    ['Remote', RemoteControlTab, 'Stop APU'], ['Overview', OverviewTab, 'Stop APU'],
    ['Overview heater', OverviewTab, 'Turn heater off'], ['Heater', HeaterTab, 'Turn off'],
  ])('%s: %3$s stays available for an offline unit', (_name, Tab, action) => {
    const { rerender } = render(<Tab unit="U-1" tele={RUNNING} />)
    fireEvent.click(screen.getByRole('button', { name: action }))
    rerender(<Tab unit="U-1" tele={{ ...RUNNING, ...offline.tele }} />)
    expect(screen.getByRole('button', { name: action }).disabled).toBe(false)
    fireEvent.click(sendButton())
    expect(h.mutate).toHaveBeenCalledTimes(1)
  })
})
