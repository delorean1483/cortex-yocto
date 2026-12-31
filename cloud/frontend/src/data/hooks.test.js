import { describe, it, expect, vi } from 'vitest'

const seen = vi.hoisted(() => [])
const qc = vi.hoisted(() => ({
  getQueryData: vi.fn(), setQueryData: vi.fn(), invalidateQueries: vi.fn(), cancelQueries: vi.fn(async () => {}),
}))
vi.mock('@tanstack/react-query', () => ({
  useQuery: (opts) => { seen.push(opts); return {} },
  useQueries: ({ queries }) => { seen.push(...queries); return queries.map(() => ({})) },
  useMutation: (opts) => { seen.push(opts); return {} },
  useQueryClient: () => qc,
}))
const api = vi.hoisted(() => ({ listFleets: vi.fn(), listUnits: vi.fn(), createFleet: vi.fn(), setUnitFleet: vi.fn() }))
vi.mock('../api/client.js', () => ({ api }))

import { useUnitLatest, useFleetLatest, useShadow, useSetMyAlerts, useFleets, useCreateFleet, useSetUnitFleet,
         LATEST_POLL_MS } from './hooks.js'

describe('useUnitLatest', () => {
  it('polls every 15s — each poll is an InfluxDB query per unit per open tab', () => {
    useUnitLatest('TRUCK-001')
    expect(LATEST_POLL_MS).toBe(15000)
    expect(seen.at(-1).refetchInterval({ state: { error: null } })).toBe(15000)
  })
})

describe('polling a unit the person can no longer see', () => {
  const after = (status, message) => ({ state: { error: Object.assign(new Error(message), { status }) } })
  it.each([
    ['useUnitLatest', () => useUnitLatest('A')],
    ['useFleetLatest', () => useFleetLatest(['A'])],
    ['useShadow', () => useShadow('A')],
  ])('%s stops after "Unit not found", not after other errors', (_name, use) => {
    use()
    const { refetchInterval } = seen.at(-1)
    expect(refetchInterval(after(404, 'Unit not found'))).toBe(false)
    expect(refetchInterval(after(500, 'boom'))).toBeGreaterThan(0)
    expect(refetchInterval({ state: { error: null } })).toBeGreaterThan(0)
  })
})

describe('useSetMyAlerts', () => {
  // A save that errored may still have landed (lost response): re-read the
  // stored value instead of trusting what the switch showed before.
  it('re-reads the stored preference after a failed save', () => {
    useSetMyAlerts()
    seen.at(-1).onError(new Error('HTTP 502'))
    expect(qc.invalidateQueries).toHaveBeenCalledWith({ queryKey: ['me', 'alerts'] })
  })
})

// The shadow's APU-link report rides along on the telemetry for every caller,
// so a unit with a silent APU reads "No APU data" fleet-wide, not "Offline".
describe('latest telemetry carries the APU link', () => {
  const link = { apu: 'down', since: 1, heartbeat_ts: 2 }
  it('useUnitLatest', () => {
    useUnitLatest('TRUCK-001')
    expect(seen.at(-1).select({ unit: 'TRUCK-001', latest: { ts: 5 }, link })).toEqual({ ts: 5, link })
  })
  it('useFleetLatest', () => {
    useFleetLatest(['TRUCK-001'])
    expect(seen.at(-1).select({ unit: 'TRUCK-001', latest: null, link })).toEqual({ link })
  })
})

describe('a unit that never reported', () => {
  const never = { unit: 'TRUCK-009', latest: null, link: null }
  it('is null data, not missing data', () => {
    useUnitLatest('TRUCK-009')
    expect(seen.at(-1).select(never)).toBeNull()
    useFleetLatest(['TRUCK-009'])
    expect(seen.at(-1).select(never)).toBeNull()
  })
})

describe('useFleets', () => {
  it('does not fetch until enabled', () => {
    useFleets(false)
    expect(seen.at(-1).enabled).toBe(false)
    useFleets(undefined)
    expect(seen.at(-1).enabled).toBe(false)
  })
  it('lists the fleets when enabled', () => {
    useFleets(true)
    const opts = seen.at(-1)
    expect(opts).toMatchObject({ enabled: true, queryKey: ['fleets'] })
    opts.queryFn()
    expect(api.listFleets).toHaveBeenCalled()
    expect(opts.select({ fleets: [{ fleet_id: 'F-1' }] })).toEqual([{ fleet_id: 'F-1' }])
    expect(opts.select({})).toEqual([])
  })
})

const invalidated = () => qc.invalidateQueries.mock.calls.map(([q]) => q.queryKey[0]).sort()

describe('useCreateFleet', () => {
  it('creates the fleet and re-reads the fleets', async () => {
    useCreateFleet()
    const opts = seen.at(-1)
    opts.mutationFn({ fleet_id: 'F-1', name: 'One' })
    expect(api.createFleet).toHaveBeenCalledWith({ fleet_id: 'F-1', name: 'One' })
    qc.invalidateQueries.mockClear()
    await opts.onSuccess({ fleet: { fleet_id: 'F-1', name: 'One' } })
    expect(invalidated()).toEqual(['fleets'])
  })
})

describe('useSetUnitFleet', () => {
  const units = [{ unit: 'A1', demo: false, fleet_id: 'F-1', fleet_name: 'One' }]
  it('moves the unit in the cached list and re-reads what else depends on its fleet', async () => {
    api.listUnits.mockResolvedValue({ units })
    api.setUnitFleet.mockResolvedValue({ unit: 'A1', fleet_id: null })
    useSetUnitFleet()
    const opts = seen.at(-1)
    const reply = await opts.mutationFn({ unit: 'A1', fleetId: null, opened: 'F-1' })
    expect(api.setUnitFleet).toHaveBeenCalledWith('A1', null)
    qc.invalidateQueries.mockClear()
    await opts.onSuccess(reply)
    const [key, change] = qc.setQueryData.mock.calls.at(-1)
    expect(key).toEqual(['units'])
    expect(change({ units })).toEqual({ units: [{ ...units[0], fleet_id: null, fleet_name: null }] })
    // Not the units: the API's list may not have the change yet.
    expect(invalidated()).toEqual(['locations', 'users'])
  })

  it.each([
    ['moved', 'A1', 'F-2'], ['unassigned meanwhile', 'A1', null], ['listed meanwhile', 'A1', undefined], ['gone', 'B1', null],
  ])('sends nothing for a unit that was %s', async (_what, unit, opened) => {
    api.listUnits.mockResolvedValue({ units })
    api.setUnitFleet.mockClear()
    useSetUnitFleet()
    await expect(seen.at(-1).mutationFn({ unit, fleetId: 'F-3', opened })).rejects.toThrow('nothing was sent')
    expect(api.setUnitFleet).not.toHaveBeenCalled()
  })
})
