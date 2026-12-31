import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'

const mutate = vi.fn()
const mocks = vi.hoisted(() => ({ shadow: null }))
vi.mock('../../data/hooks.js', () => ({
  useCommand: () => ({ mutate, isPending: false }),
  useShadow: () => ({ data: mocks.shadow }),
}))
vi.mock('../../contexts/AuthContext.jsx', () => ({ useAuth: () => ({ role: 'admin' }) }))

import OverviewTab from './OverviewTab.jsx'

const BASE = {
  ts: Date.now(), batt_v: 12.3, cabin_temp_f: 74, ext_temp_f: 78, rpm: 0,
  oil_ok: true, ignition: false, mode: 'off', control_status: 'off', engine_status: 'off',
  error: 'none', error_n: 0, engine_hrs: 4, oil_hrs: 0, machine_hrs: 84, apu_fw_version: 10104,
  fan_speed: 0, clmt_setpoint_f: 67,
  heater_present: true, heater_state: 'off', heater_comms_ok: false, heater_target_level: 1,
}

function renderTab(tele, props = {}) {
  return render(<OverviewTab tele={tele} unit="TRUCK-001" isDemo={false} onOpenTab={() => {}} {...props} />)
}

describe('OverviewTab', () => {
  beforeEach(() => {
    mutate.mockClear()
    mocks.shadow = { reported: { firmware_version: '1.2.57' } }
  })

  it('shows the unit\'s LAN addresses and WiFi network in Unit info', () => {
    mocks.shadow = { reported: { firmware_version: '1.2.82', network: {
      wifi: { ip: '192.168.0.211', ssid: 'HomeNet', signal_dbm: -58 }, eth: { ip: '192.168.0.94' },
      primary: 'eth' } } }
    renderTab(BASE)
    const info = screen.getByRole('heading', { name: 'Unit info' }).closest('section')
    expect(within(info).getByText('IP address')).toBeTruthy()
    const lines = within(within(info).getByText('IP address').parentElement)
      .getAllByText(/\(WiFi|\(Ethernet/).map((e) => e.textContent)
    expect(lines).toEqual(['192.168.0.94 (Ethernet, primary)', '192.168.0.211 (WiFi)'])
    expect(within(info).getByText('HomeNet, \u221258 dBm')).toBeTruthy()
  })

  it('shows dashes for a unit that doesn\'t report its network yet', () => {
    renderTab(BASE)
    const info = screen.getByRole('heading', { name: 'Unit info' }).closest('section')
    const ipRow = within(info).getByText('IP address').parentElement
    expect(within(ipRow).getByText('\u2014')).toBeTruthy()
  })

  it('shows which board the unit is and where its name lives', () => {
    mocks.shadow = { reported: { firmware_version: '1.2.88', board: {
      model: 'EcoFleet EF-MX8MM Cortex Controller', board: 'r1',
      soc_serial: '092FAA09DAC286A5', name_source: 'eeprom' } } }
    renderTab(BASE)
    const info = screen.getByRole('heading', { name: 'Unit info' }).closest('section')
    const row = within(info).getByText('Board').parentElement
    expect(within(row).getByText('EF-MX8MM (r1) · 092FAA09DAC286A5 · name stored on the board')).toBeTruthy()
  })

  it('has no Board row for a unit that does not report one', () => {
    renderTab(BASE)
    expect(screen.queryByText('Board')).toBeNull()
  })

  it('leads with a fault banner naming the fault', () => {
    renderTab({ ...BASE, error: 'Low oil pressure', error_n: 1, oil_ok: false })
    expect(screen.getByRole('heading', { name: 'Low oil pressure' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: /Fault:/ })).toBeNull()
  })

  it('standby (code 7): says the truck engine is on, not a fault', () => {
    renderTab({ ...BASE, error: 'standby', error_n: 7, batt_v: 13.9 })
    expect(screen.getByRole('heading', { name: 'Standby: truck engine on' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /fault history/i })).toBeNull()
  })

  it('groups readings by system', () => {
    renderTab(BASE)
    for (const g of ['Power', 'Climate', 'Engine', 'Diesel heater', 'Quick actions', 'Unit info']) {
      expect(screen.getByRole('heading', { name: g })).toBeTruthy()
    }
    expect(screen.getByText('1.1.4')).toBeTruthy()
    expect(screen.getByText('1.2.57')).toBeTruthy()
    expect(screen.getByText('1 of 10')).toBeTruthy()
  })

  it('starts climate from Quick actions through the crank confirmation', () => {
    renderTab(BASE)
    fireEvent.click(screen.getByRole('button', { name: /start climate/i }))
    expect(screen.getByText(/crank/i)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(mutate.mock.calls[0][0]).toEqual({ unit: 'TRUCK-001', body: { apu_command: 'climate' } })
  })

  it('turns the heater on through a confirmation', () => {
    renderTab(BASE)
    fireEvent.click(screen.getByRole('button', { name: /turn heater on/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(mutate.mock.calls[0][0]).toEqual({ unit: 'TRUCK-001', body: { heater: { on: 1 } } })
  })

  it('coprocessor FAULT: shows FAULT, hides code 255, blocks Turn heater on', () => {
    renderTab({ ...BASE, heater_phase: 'fault', heater_type: 'vevor', heater_control: 'level',
      heater_fault: true, heater_error: 255 })
    expect(screen.getByText('FAULT')).toBeTruthy()
    expect(screen.queryByText('Error code')).toBeNull()
    expect(screen.getByRole('button', { name: /turn heater on/i }).disabled).toBe(true)
  })

  it('AUTOTERM: shows the setpoint instead of a level', () => {
    renderTab({ ...BASE, heater_phase: 'running', heater_type: 'autoterm',
      heater_control: 'setpoint', heater_setpoint_f: 72, heater_fault: false })
    const heater = within(document.getElementById('g-heater').closest('section'))
    expect(heater.getByText('Setpoint')).toBeTruthy()
    expect(heater.getByText('72°F')).toBeTruthy()
    expect(heater.queryByText(/of 10/)).toBeNull()
  })

  it('offline: blocks anything that would start, keeps Stop available', () => {
    renderTab({ ...BASE, ts: Date.now() - 2 * 3600000 })
    expect(screen.getByRole('heading', { name: /Offline/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /start climate/i }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: /start battery/i }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: /turn heater on/i }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: /stop apu/i }).disabled).toBe(false)
    expect(screen.getByText(/offline/i, { selector: '.actions-note' })).toBeTruthy()
  })

  it('APU silent, unit online: says so instead of Offline, still blocks starts', () => {
    renderTab({ ...BASE, ts: Date.now() - 2 * 3600000,
      link: { apu: 'down', since: Date.now() - 2 * 3600000, heartbeat_ts: Date.now() - 8000 } })
    expect(screen.getByRole('heading', { name: 'APU stopped answering 2 h ago' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: /Offline/ })).toBeNull()
    expect(screen.getByText(/unit is online but its APU controller is not answering/i)).toBeTruthy()
    expect(screen.getByRole('button', { name: /start climate/i }).disabled).toBe(true)
    expect(screen.getByRole('button', { name: /stop apu/i }).disabled).toBe(false)
    expect(screen.getByText(/APU is not answering/, { selector: '.actions-note' })).toBeTruthy()
  })

  it('offline: the reason renders before the action buttons', () => {
    renderTab({ ...BASE, ts: Date.now() - 2 * 3600000 })
    const note = screen.getByText(/offline/i, { selector: '.actions-note' })
    const first = screen.getByRole('button', { name: /start climate/i })
    expect(note.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('demo units cannot be controlled', () => {
    renderTab(BASE, { unit: 'APU-DEMO-01', isDemo: true })
    expect(screen.getByRole('button', { name: /stop apu/i }).disabled).toBe(true)
  })

  it('demo units: the reason renders before the action buttons', () => {
    renderTab(BASE, { unit: 'APU-DEMO-01', isDemo: true })
    const note = screen.getByText(/can.t be controlled|cannot be controlled/i, { selector: '.actions-note' })
    const first = screen.getByRole('button', { name: /start climate/i })
    expect(note.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

// A unit with an APU-link report but no telemetry: latestWithLink gives { link }
// when nothing was received in 24 hours.
describe('OverviewTab with no telemetry', () => {
  beforeEach(() => { mocks.shadow = null })
  const link = (apu, ago) => ({ apu, since: null, heartbeat_ts: Date.now() - ago })
  const banner = () => screen.getByRole('region', { name: 'Unit status' })

  it.each([
    ['ok', 'fresh', 5000], ['ok', 'old', 5 * 60000], ['down', 'old', 5 * 60000],
  ])('link %s, %s heartbeat: says nothing has been received', (apu, _age, ago) => {
    const onOpenTab = vi.fn()
    renderTab({ link: link(apu, ago) }, { onOpenTab })
    expect(within(banner()).getByRole('heading', { name: 'No recent data' })).toBeTruthy()
    expect(within(banner()).getByText('No telemetry has been received from this unit recently.')).toBeTruthy()
    expect(screen.queryByText(/last ones received/)).toBeNull()
    fireEvent.click(within(banner()).getByRole('button', { name: 'View history' }))
    expect(onOpenTab).toHaveBeenCalledWith('history')
  })

  it('never reported: the same banner, and the APU cannot be started', () => {
    renderTab(null)
    expect(within(banner()).getByRole('heading', { name: 'No recent data' })).toBeTruthy()
    expect(within(banner()).getByText('No telemetry has been received from this unit recently.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Start climate' }).disabled).toBe(true)
    expect(screen.queryByText(/Waiting/)).toBeNull()
  })

  it('no answer yet: waits', () => {
    renderTab(undefined)
    expect(screen.getByText('Waiting for telemetry…')).toBeTruthy()
    expect(screen.queryByText('No recent data')).toBeNull()
  })

  it('link down, fresh heartbeat: the silent APU still leads, without claiming old values', () => {
    renderTab({ link: link('down', 5000) })
    expect(within(banner()).getByRole('heading', { name: 'APU not answering' })).toBeTruthy()
    expect(within(banner()).getByText(/APU controller is not answering/)).toBeTruthy()
    expect(screen.queryByText(/last ones received/)).toBeNull()
  })

  it('keeps the last-received wording for a silent APU that has values', () => {
    renderTab({ ...BASE, ts: Date.now() - 3600000, link: link('down', 5000) })
    expect(within(banner()).getByText(/Values below are the last ones received/)).toBeTruthy()
  })

  it('shows a dash for the ignition, not Off', () => {
    renderTab({ link: link('ok', 5000) })
    const row = screen.getByText('Ignition').parentElement
    expect(within(row).getByText('\u2014')).toBeTruthy()
  })
})
