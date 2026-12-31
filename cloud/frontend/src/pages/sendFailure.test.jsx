import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, act, fireEvent, within } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { QueryClientProvider } from '@tanstack/react-query'

// Confirmed actions against the real hooks, query client and API client, over a
// fake network: what a confirmation shows when its request fails, hangs or lands.
vi.mock('../contexts/AuthContext.jsx', () => ({
  useAuth: () => ({ role: 'admin', selectedUnit: null, setSelectedUnit: () => {} }),
}))
vi.mock('../components/map/FleetMap.jsx', () => ({ default: () => null }))

import { createQueryClient } from '../data/queryClient.js'
import UnitDetailPage from './UnitDetailPage.jsx'
import FleetMapPage from './FleetMapPage.jsx'
import SystemConfigPage from './SystemConfigPage.jsx'

const json = (data, status = 200) => Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(data) })
const never = () => new Promise(() => {})
const MAYBE = 'It may or may not have been sent. Check before trying again.'
const UNKNOWN = `No answer from the server. ${MAYBE}`

const net = {}         // answers by kind of request
let writes             // every change sent: { method, path, body }
const tele = (more) => ({ latest: {
  ts: Date.now(), error_n: 0, mode: 'off', engine_status: 'off', heater_present: true, heater_state: 'off',
  heater_comms_ok: true, heater_target_level: 3, apu_fw_version: 10104, apu_bundled_fw_version: 10105, ...more,
}, link: null })

function fakeFetch(url, { method = 'GET', body } = {}) {
  const path = url.replace(/^https?:\/\/[^/]+/, '')
  if (method !== 'GET') {
    writes.push({ method, path, body: body && JSON.parse(body) })
    return net.write()
  }
  if (path === '/fleet/units') return json({ units: net.units.map((unit) => ({ unit, demo: false })) })
  if (path.startsWith('/fleet/shadow')) return json({ reported: { poll_interval_s: 10, firmware_version: net.image } })
  if (path === '/fleet/fleets') return json({ fleets: [] })
  if (path.endsWith('/latest')) return net.latest()
  if (path === '/fleet/locations') return net.locations()
  if (path === '/fleet/releases') return json({ releases: ['1.2.84'], latest: '1.2.84' })
  return json({})
}

beforeEach(() => {
  vi.useFakeTimers()
  writes = []
  Object.assign(net, {
    units: ['A'],
    image: '1.2.84',
    write: () => json({}),
    latest: () => json(tele()),
    locations: () => json({ locations: [{ unit: 'A', lat: 1, lon: 2, source: 'assigned' }] }),
  })
  global.fetch = vi.fn(fakeFetch)
  return () => { vi.useRealTimers(); vi.restoreAllMocks() }
})

const settle = async (ms = 0) => { for (const t of [ms, 5, 5]) await act(() => vi.advanceTimersByTimeAsync(t)) }
async function open(entry) {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/units/:id" element={<UnitDetailPage />} />
          <Route path="/map" element={<FleetMapPage />} />
          <Route path="/settings" element={<SystemConfigPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  await settle(10)
}
const dialog = () => screen.getByRole('dialog')
const button = (name) => within(dialog()).getByRole('button', { name })
const alertText = () => within(dialog()).getByRole('alert').textContent
const press = async (el) => { fireEvent.click(el); await settle() }
const ask = (action) => {
  if (action === 'Change interval') fireEvent.click(screen.getByRole('radio', { name: '15 s' }))
  fireEvent.click(screen.getByRole('button', { name: action }))
}
const send = () => press(within(dialog()).getAllByRole('button').at(-1))

const command = (body) => ({ method: 'POST', path: '/fleet/units/A/command', body })
const config = (value) => ({ method: 'POST', path: '/fleet/config', body: { unit: 'A', config: value } })
const ACTIONS = [
  ['interval', '/settings', 'Change interval', config({ poll_interval_s: 15 })],
  ['reboot', '/settings', 'Reboot unit', config({ reboot: true })],
  ['start climate', '/units/A?tab=remote', 'Start climate', command({ apu_command: 'climate' })],
  ['stop', '/units/A?tab=remote', 'Stop APU', command({ apu_command: 'stop' })],
  ['Overview start battery', '/units/A', 'Start battery charge', command({ apu_command: 'battery' })],
  ['Overview heater', '/units/A', 'Turn heater on', command({ heater: { on: 1 } })],
  ['heater', '/units/A?tab=heater', 'Turn on', command({ heater: { on: 1 } })],
  ['heater level', '/units/A?tab=heater', 'Set', command({ heater: { level: 3 } })],
  ['OTA push', '/units/A?tab=firmware', 'Push OTA update', command({ firmware_target: '1.2.84' })],
  ['APU flash', '/units/A?tab=firmware', 'Flash APU firmware', command({ apu_firmware_target: '1.1.5' })],
  ['map removal', '/map', 'Remove location for A', { method: 'DELETE', path: '/fleet/units/A/location', body: undefined }],
]

describe.each(ACTIONS)('%s', (_name, entry, action, sent) => {
  it('a refused request keeps its dialog, says so, and can be sent again', async () => {
    await open(entry)
    ask(action)
    const [title, body] = [...dialog().children].map((el) => el.textContent)
    net.write = () => json({ error: 'boom' }, 500)
    await send()
    expect(alertText()).toBe(`Couldn't send: boom. ${MAYBE}`)
    expect([...dialog().children].slice(0, 2).map((el) => el.textContent)).toEqual([title, body])
    expect(button('Cancel').disabled).toBe(false)
    expect(screen.queryByText(/queued|Pending|Applied/)).toBeNull()

    let answer
    net.write = () => new Promise((r) => { answer = r })
    await press(button('Send again'))
    expect(within(dialog()).queryByRole('alert')).toBeNull()
    expect(button('Cancel').disabled).toBe(true)
    answer(await json({}))
    await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(writes).toEqual([sent, sent])
  })

  it('a request that gets no answer ends after 20 seconds', async () => {
    await open(entry)
    ask(action)
    net.write = never
    await send()
    expect(button('Sending…').disabled).toBe(true)
    await settle(20000)
    expect(alertText()).toBe(`Couldn't send: ${UNKNOWN}`)
    expect(button('Cancel').disabled).toBe(false)
    await settle(60000)
    expect(writes).toEqual([sent])
  })

  it('offline: says so, and sends nothing when the browser is back', async () => {
    await open(entry)
    ask(action)
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    act(() => { window.dispatchEvent(new Event('offline')) })
    net.write = () => Promise.reject(new TypeError('Failed to fetch'))
    await send()
    expect(alertText()).toBe("Couldn't send: You're offline. Check your internet connection and try again.")
    expect(writes).toHaveLength(1)
    online.mockReturnValue(true)
    net.write = () => json({})
    act(() => { window.dispatchEvent(new Event('online')) })
    await settle(1000)
    expect(writes).toHaveLength(1)
    expect(dialog()).toBeTruthy()
  })

  it('ends with its own request while the re-reads hang', async () => {
    await open(entry)
    ask(action)
    net.latest = never; net.locations = never
    await send()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a dialog opened after a failure starts without it', async () => {
    await open(entry)
    ask(action)
    net.write = () => json({ error: 'boom' }, 500)
    await send()
    fireEvent.click(button('Cancel'))
    expect(screen.queryByRole('dialog')).toBeNull()
    ask(action)
    expect(within(dialog()).queryByRole('alert')).toBeNull()
    expect(within(dialog()).queryByRole('button', { name: 'Send again' })).toBeNull()
  })
})

describe('sending again', () => {
  it.each([['/units/A?tab=remote', 'Start climate'], ['/units/A', 'Turn heater on'], ['/units/A?tab=heater', 'Turn on']])(
    'a start obeys its gate (%s)', async (entry, action) => {
      await open(entry)
      ask(action)
      net.write = () => json({ error: 'boom' }, 500)
      await send()
      net.latest = never
      await settle(70000)
      expect(within(dialog()).getByText(/^Unit is offline/)).toBeTruthy()
      expect(alertText()).toBe(`Couldn't send: boom. ${MAYBE}`)
      expect(button('Send again').disabled).toBe(true)
    })

  it('Stop goes to an offline unit', async () => {
    await open('/units/A?tab=remote')
    ask('Stop APU')
    net.write = () => json({ error: 'boom' }, 500)
    await send()
    net.latest = never
    await settle(70000)
    net.write = () => json({})
    await press(button('Send again'))
    expect(writes).toHaveLength(2)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('Unit settings', () => {
  const REBOOTING = 'Reboot requested. The unit will be offline for about 1–2 minutes.'

  it('a failure shows only in its dialog; what was done shows on the page', async () => {
    await open('/settings')
    ask('Reboot unit')
    net.write = () => json({ error: 'boom' }, 500)
    await send()
    expect(within(dialog()).getByText(/cold power cycle and will be offline for about 1–2 minutes/)).toBeTruthy()
    expect(screen.queryByRole('status')).toBeNull()
    net.write = () => json({})
    await press(button('Send again'))
    expect(screen.getByRole('status').textContent).toBe(REBOOTING)
    ask('Change interval')
    await send()
    expect(screen.queryByText(REBOOTING)).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('Pending')
  })

  it('sending again obeys the gate', async () => {
    await open('/settings')
    ask('Reboot unit')
    net.write = () => json({ error: 'boom' }, 500)
    await send()
    net.image = '1.2.57'
    await settle(8000)
    expect(within(dialog()).getByText('Needs system image 1.2.62 or newer. A is on 1.2.57.')).toBeTruthy()
    expect(button('Send again').disabled).toBe(true)
  })

  // The page moves on to another unit, or to none; the dialog doesn't.
  it.each([['another', ['B']], ['no', []]])('a unit that leaves the list for %s unit keeps the dialog of its running request', async (_name, units) => {
    await open('/settings')
    ask('Reboot unit')
    let answer
    net.write = () => new Promise((r) => { answer = r })
    await send()
    net.units = units
    await settle(15000)
    // The list is read every 30 s; the focus brings the read forward.
    act(() => { window.dispatchEvent(new Event('visibilitychange')) })
    await settle()
    expect(screen.queryByRole('option', { name: 'A' })).toBeNull()
    expect(within(dialog()).getByText('Reboot A?')).toBeTruthy()
    expect(button('Sending…').disabled).toBe(true)
    answer(await json({ error: 'boom' }, 500))
    await settle()
    expect(within(dialog()).getByText('Reboot A?')).toBeTruthy()
    expect(alertText()).toBe(`Couldn't send: boom. ${MAYBE}`)
    expect(within(dialog()).getByText("A is no longer the unit shown here, so this can't be sent.")).toBeTruthy()
    expect(button('Send again').disabled).toBe(true)
    fireEvent.click(button('Cancel'))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(writes).toEqual([config({ reboot: true })])
  })

  it('what was done for a unit that left is not shown for the next one', async () => {
    await open('/settings')
    ask('Reboot unit')
    let answer
    net.write = () => new Promise((r) => { answer = r })
    await send()
    net.units = ['B']
    act(() => { window.dispatchEvent(new Event('visibilitychange')) })
    await settle()
    answer(await json({}))
    await settle()
    expect(screen.getByLabelText('Unit').value).toBe('B')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText(REBOOTING)).toBeNull()
  })
})

describe('a heater that is no longer reported', () => {
  const HEATER = [['Overview', '/units/A', 'Turn heater on'], ['Heater', '/units/A?tab=heater', 'Turn on']]
  const gone = async () => { net.latest = () => json(tele({ heater_present: false })); await settle(15000) }

  it.each(HEATER)('%s: its dialog waits for the running request, then shows the failure', async (_n, entry, action) => {
    await open(entry)
    ask(action)
    let answer
    net.write = () => new Promise((r) => { answer = r })
    await send()
    await gone()
    expect(button('Sending…').disabled).toBe(true)
    answer(await json({ error: 'boom' }, 500))
    await settle()
    expect(alertText()).toBe(`Couldn't send: boom. ${MAYBE}`)
    expect(within(dialog()).getByText('No heater is reported on this unit.')).toBeTruthy()
    expect(button('Send again').disabled).toBe(true)
    fireEvent.click(button('Cancel'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each(HEATER)('%s: an unsent dialog closes, and stays closed', async (_n, entry, action) => {
    await open(entry)
    ask(action)
    await gone()
    expect(screen.queryByRole('dialog')).toBeNull()
    net.latest = () => json(tele())
    await settle(15000)
    expect(screen.getByRole('button', { name: action })).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('the Remote tab before any telemetry', () => {
  const start = (name) => screen.getByRole('button', { name })
  it.each([['pending', never], ['failing', () => json({ error: 'down' }, 500)]])('%s: only Stop can be sent', async (_name, latest) => {
    net.latest = latest
    await open('/units/A?tab=remote')
    await settle(30000)
    expect(start('Start climate').disabled).toBe(true)
    expect(start('Start battery charge').disabled).toBe(true)
    expect(screen.getByText(/^No telemetry yet/)).toBeTruthy()
    ask('Stop APU')
    await send()
    expect(writes).toEqual([command({ apu_command: 'stop' })])
  })
})
