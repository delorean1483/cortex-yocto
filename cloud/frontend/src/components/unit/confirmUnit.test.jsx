import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'

// A confirmation sends to the unit it names, whatever unit the tab shows by then.
const mutate = vi.hoisted(() => vi.fn())
vi.mock('../../data/hooks.js', () => ({
  useCommand: () => ({ mutate, isPending: false }),
  useShadow: () => ({ data: null }),
  useReleases: () => ({ data: { releases: ['1.2.84'], latest: '1.2.84' } }),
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
