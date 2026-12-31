import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within, act } from '@testing-library/react'

// A confirmation sends to the unit it names, whatever unit the tab shows by then.
const mutate = vi.hoisted(() => vi.fn())
const rel = vi.hoisted(() => ({ releases: ['1.2.84', '1.2.83'], latest: '1.2.84' }))
vi.mock('../../data/hooks.js', () => ({
  useCommand: () => ({ mutate, isPending: false }),
  useShadow: () => ({ data: null }),
  useReleases: () => ({ data: rel }),
}))
vi.mock('../../contexts/AuthContext.jsx', () => ({ useAuth: () => ({ role: 'admin' }) }))
vi.mock('../../config/flags.js', () => ({ APU_OTA_ENABLED: true }))

import OverviewTab from './OverviewTab.jsx'
import RemoteControlTab from './RemoteControlTab.jsx'
import HeaterTab from './HeaterTab.jsx'
import FirmwareTab from './FirmwareTab.jsx'

const TELE = {
  ts: Date.now(), error_n: 0, mode: 'off', engine_status: 'off', heater_present: true, heater_state: 'off',
  heater_comms_ok: true, heater_target_level: 3, apu_fw_version: 10104, apu_bundled_fw_version: 10105,
}

describe('confirmations in the unit tabs', () => {
  beforeEach(() => mutate.mockClear())
  it.each([
    ['Remote', RemoteControlTab, 'Start climate'],
    ['Overview', OverviewTab, 'Start climate'],
    ['Overview', OverviewTab, 'Turn heater on'],
    ['Heater', HeaterTab, 'Turn on'],
    ['Firmware', FirmwareTab, 'Push OTA update'],
    ['Firmware', FirmwareTab, 'Flash APU firmware'],
  ])('%s: %#. sends to the unit named', (_name, Tab, action) => {
    const { rerender } = render(<Tab tele={TELE} unit="UNIT-B" />)
    fireEvent.click(screen.getByRole('button', { name: action }))
    rerender(<Tab tele={TELE} unit="UNIT-A" />)
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('UNIT-B')
    fireEvent.click(within(dialog).getAllByRole('button').at(-1))
    expect(mutate.mock.calls.map(([v]) => v.unit)).toEqual(['UNIT-B'])
  })
})

// Telemetry keeps arriving while a confirmation is open.
describe('an open confirmation keeps the action it was opened with', () => {
  beforeEach(() => mutate.mockClear())
  const ON = { ...TELE, heater_state: 'running' }
  const EXT = { ...TELE, heater_type: 3, heater_phase: 'off', heater_control: 'level' }
  it.each([
    ['heater on, already on (Overview)', OverviewTab, 'Turn heater on', TELE, ON, { heater: { on: 1 } }],
    ['heater off, already off (Overview)', OverviewTab, 'Turn heater off', ON, TELE, { heater: { on: 0 } }],
    ['heater on, now faulted (Overview)', OverviewTab, 'Turn heater on', EXT, { ...EXT, heater_phase: 'fault', heater_fault: 1 }, { heater: { on: 1 } }],
    ['heater on, already on (Heater)', HeaterTab, 'Turn on', TELE, ON, { heater: { on: 1 } }],
    ['start climate, already in climate', RemoteControlTab, 'Start climate', TELE, { ...TELE, mode: 'climate' }, { apu_command: 'climate' }],
    ['start climate, now offline', RemoteControlTab, 'Start climate', TELE, { ...TELE, ts: 1 }, { apu_command: 'climate' }],
    ['APU flash, another version bundled', FirmwareTab, 'Flash APU firmware', TELE, { ...TELE, apu_bundled_fw_version: 10106 }, { apu_firmware_target: '1.1.5' }],
    ['APU flash, engine now running', FirmwareTab, 'Flash APU firmware', TELE, { ...TELE, engine_status_n: 3 }, { apu_firmware_target: '1.1.5' }],
  ])('%s', (_name, Tab, action, before, after, body) => {
    const { rerender } = render(<Tab tele={before} unit="UNIT-B" />)
    fireEvent.click(screen.getByRole('button', { name: action }))
    const text = screen.getByRole('dialog').textContent
    rerender(<Tab tele={after} unit="UNIT-B" />)
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toBe(text)
    fireEvent.click(within(dialog).getAllByRole('button').at(-1))
    expect(mutate.mock.calls.map(([v]) => v)).toEqual([{ unit: 'UNIT-B', body }])
  })
})

describe('FirmwareTab: what was sent', () => {
  beforeEach(() => mutate.mockReset())
  const send = (action) => {
    fireEvent.click(screen.getByRole('button', { name: action }))
    fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button').at(-1))
    const [, opts] = mutate.mock.calls.at(-1)
    act(() => { opts.onSuccess(); opts.onSettled() })
  }

  it('the open OTA dialog keeps its version when another is picked', () => {
    render(<FirmwareTab tele={TELE} unit="UNIT-B" />)
    fireEvent.click(screen.getByRole('button', { name: 'Push OTA update' }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '1.2.83' } })
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('1.2.84')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Push update' }))
    expect(mutate.mock.calls[0][0].body).toEqual({ firmware_target: '1.2.84' })
  })

  it('the OTA notice names the version sent, not the one picked since', () => {
    render(<FirmwareTab tele={TELE} unit="UNIT-B" />)
    send('Push OTA update')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '1.2.83' } })
    const notice = screen.getByText(/OTA queued/)
    expect(notice.textContent).toContain('1.2.84')
    expect(notice.textContent).not.toContain('1.2.83')
  })

  it('the APU notice names the version sent, not the one bundled now', () => {
    const { rerender } = render(<FirmwareTab tele={TELE} unit="UNIT-B" />)
    send('Flash APU firmware')
    rerender(<FirmwareTab tele={{ ...TELE, apu_bundled_fw_version: 10106 }} unit="UNIT-B" />)
    const notice = screen.getByText(/APU flash queued/)
    expect(notice.textContent).toContain('1.1.5')
    expect(notice.textContent).not.toContain('1.1.6')
  })
})
