// The mock stands in for the API in local development, so its replies, errors
// and statuses follow cloud/CONTRACT.md section 5.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const PASSWORD = 'Abcdefgh123!'
let api

// A fresh module per test (mutations persist for a session), with the reply
// delay run on fake timers.
beforeEach(async () => {
  vi.resetModules()
  const { mockApi } = await import('./mock.js')
  vi.useFakeTimers()
  api = new Proxy(mockApi, {
    get: (target, name) => (...args) => {
      const reply = target[name](...args)
      reply.catch(() => {})
      vi.runAllTimers()
      return reply
    },
  })
})
afterEach(() => vi.useRealTimers())

const refused = (promise, status, message) => expect(promise).rejects.toMatchObject({ status, message })
const userNamed = async (email) => (await api.listUsers()).users.find((u) => u.email === email)
const unitNamed = async (unit) => (await api.listUnits()).units.find((u) => u.unit === unit)

describe('mock data', () => {
  it('has two named fleets', async () => {
    const { fleets } = await api.listFleets()
    expect(fleets.map((f) => f.fleet_id)).toEqual(['FLEET-001', 'FLEET-002'])
    for (const f of fleets) expect(Object.keys(f)).toEqual(['fleet_id', 'name', 'created_at'])
  })

  it('lists units with their fleet, including an unassigned one', async () => {
    const { units } = await api.listUnits()
    for (const u of units) expect(Object.keys(u)).toEqual(['unit', 'demo', 'fleet_id', 'fleet_name'])
    expect(units.map((u) => u.unit)).toEqual(expect.arrayContaining(
      ['APU-000123', 'APU-000124', 'APU-DEMO-01', 'APU-DEMO-02', 'APU-DEMO-03']))
    expect(units.some((u) => !u.demo && u.fleet_id === null && u.fleet_name === null)).toBe(true)
    expect(await unitNamed('APU-000123')).toMatchObject({ fleet_id: 'FLEET-001', fleet_name: expect.any(String) })
  })

  it('has a listed unit with no telemetry', async () => {
    const { units } = await api.listUnits()
    const latest = await Promise.all(units.map((u) => api.getLatest(u.unit)))
    const silent = latest.filter((r) => r.latest === null)
    expect(silent).toHaveLength(1)
    const { unit } = silent[0]
    expect(silent[0]).toEqual({ unit, latest: null, link: null })
    expect(await api.getTelemetry(unit)).toEqual({ unit, count: 0, telemetry: [] })
    expect(await api.getFaults(unit)).toEqual({ unit, count: 0, faults: [] })
    expect(await api.getShadow(unit)).toMatchObject({ unit, shadow_exists: false })
  })

  it('has users of all four roles, both kinds of end user and one with no fleet', async () => {
    const { count, users } = await api.listUsers()
    expect(count).toBe(users.length)
    for (const u of users) {
      expect(Object.keys(u)).toEqual(['email', 'status', 'created', 'role', 'fleet_id', 'fleet_name', 'units'])
    }
    expect(new Set(users.map((u) => u.role))).toEqual(new Set(['admin', 'fm', 'maint', 'eu']))
    expect(users.some((u) => u.role === 'eu' && u.fleet_id && u.units.length)).toBe(true)
    expect(users.some((u) => u.role === 'eu' && u.fleet_id && !u.units.length)).toBe(true)
    expect(users.some((u) => u.role !== 'admin' && u.fleet_id === null)).toBe(true)
  })
})

describe('mock fleets', () => {
  it('creates a fleet that stays listed, with the name trimmed', async () => {
    const { fleet } = await api.createFleet({ fleet_id: 'FLEET-003', name: '  Third  ' })
    expect(fleet).toEqual({ fleet_id: 'FLEET-003', name: 'Third', created_at: expect.any(Number) })
    expect((await api.listFleets()).fleets).toContainEqual(fleet)
  })

  it('refuses a bad id, a bad name and a duplicate', async () => {
    const badId = 'fleet_id must be 2-64 capital letters, digits and dashes, and not start with a dash'
    await refused(api.createFleet({ fleet_id: 'fleet 3', name: 'x' }), 400, badId)
    await refused(api.createFleet({ name: 'x' }), 400, badId)
    await refused(api.createFleet({ fleet_id: 'FLEET-003', name: '   ' }), 400, 'name must be 1-60 characters')
    await refused(api.createFleet({ fleet_id: 'FLEET-003', name: 'x'.repeat(61) }), 400, 'name must be 1-60 characters')
    await refused(api.createFleet({ fleet_id: 'FLEET-001', name: 'x' }), 409, 'Fleet already exists')
  })
})

describe('mock unit assignment', () => {
  it('moves a unit', async () => {
    expect(await api.setUnitFleet('APU-000123', 'FLEET-002')).toEqual({ unit: 'APU-000123', fleet_id: 'FLEET-002' })
    expect(await unitNamed('APU-000123')).toMatchObject({ fleet_id: 'FLEET-002' })
  })

  it('unassigns a unit; a reporting one stays listed', async () => {
    await api.setUnitFleet('APU-000123', null)
    expect(await unitNamed('APU-000123')).toMatchObject({ fleet_id: null, fleet_name: null })
  })

  it('takes a unit that never reported, and drops it again when unassigned', async () => {
    await api.setUnitFleet('APU-NEW', 'FLEET-001')
    expect(await unitNamed('APU-NEW')).toMatchObject({ fleet_id: 'FLEET-001' })
    expect((await api.getLatest('APU-NEW')).latest).toBeNull()
    await api.setUnitFleet('APU-NEW', null)
    expect(await unitNamed('APU-NEW')).toBeUndefined()
  })

  it('refuses a demo unit, a bad name, a missing fleet_id and an unknown fleet', async () => {
    await refused(api.setUnitFleet('APU-DEMO-01', 'FLEET-001'), 400, 'demo units cannot be in a fleet')
    await refused(api.setUnitFleet('apu one', 'FLEET-001'), 400,
      'a unit name is 1-24 capital letters, digits and dashes, and starts with a letter')
    await refused(api.setUnitFleet('APU-000123'), 400, 'fleet_id required, or null to unassign')
    await refused(api.setUnitFleet('APU-000123', 'FLEET-999'), 400, 'Unknown fleet')
  })
})

describe('mock users', () => {
  const create = (over) => api.createUser({ email: 'New@Example.com', password: PASSWORD,
    role: 'eu', fleet_id: 'FLEET-001', units: ['APU-000123'], ...over })

  it('creates a user that stays listed', async () => {
    expect(await create()).toEqual({ email: 'new@example.com', role: 'eu', fleet_id: 'FLEET-001',
      units: ['APU-000123'], message: 'User created.' })
    expect(await userNamed('new@example.com')).toMatchObject({ role: 'eu', fleet_name: expect.any(String),
      units: ['APU-000123'] })
  })

  it('validates a new user', async () => {
    await refused(create({ email: '' }), 400, 'email required')
    await refused(create({ email: 'nope' }), 400, 'email is not valid')
    await refused(create({ password: '' }), 400, 'password required')
    await refused(create({ password: 'short' }), 400,
      'Use at least 12 characters, with an uppercase letter, a lowercase letter, a number and a symbol.')
    await refused(create({ role: 'boss' }), 400, 'role must be one of: admin, fm, maint, eu')
    await refused(create({ role: 'fm' }), 400, 'units can only be set for role eu')
    await refused(create({ fleet_id: undefined }), 400, 'role eu needs a fleet')
    await refused(create({ fleet_id: 'FLEET-999' }), 400, 'Unknown fleet')
    await refused(create({ units: 'APU-000123' }), 400, 'units must be a list')
    await refused(create({ units: ['bad unit'] }), 400, 'Not a unit name: "bad unit"')
    await refused(create({ fleet_id: 'FLEET-002' }), 400, 'Not in fleet FLEET-002: APU-000123')
    await refused(create({ email: 'mgr@fleet1.com' }), 409, 'User already exists')
  })

  it('patches only the fields sent', async () => {
    const reply = await api.updateUser('driver@fleet1.com', { role: undefined, units: [] })
    expect(reply).toEqual({ email: 'driver@fleet1.com', role: 'eu', fleet_id: 'FLEET-001', units: [],
      message: 'User updated.' })
  })

  it('clears what a new role does not keep', async () => {
    expect(await api.updateUser('driver@fleet1.com', { role: 'maint' }))
      .toMatchObject({ fleet_id: 'FLEET-001', units: [] })
    expect(await api.updateUser('driver@fleet1.com', { role: 'admin' }))
      .toMatchObject({ fleet_id: null, units: [] })
  })

  it('needs the units too when an end user changes fleet', async () => {
    await refused(api.updateUser('driver@fleet1.com', { fleet_id: 'FLEET-002' }), 400,
      'Not in fleet FLEET-002: APU-000123, APU-000125')
    expect(await userNamed('driver@fleet1.com')).toMatchObject({ fleet_id: 'FLEET-001' })
    expect(await api.updateUser('driver@fleet1.com', { fleet_id: 'FLEET-002', units: [] }))
      .toMatchObject({ fleet_id: 'FLEET-002', units: [] })
  })

  it('refuses an empty patch, an unknown user and your own role', async () => {
    await refused(api.updateUser('driver@fleet1.com', {}), 400, 'role, fleet_id or units required')
    await refused(api.updateUser('ghost@example.com', { role: 'eu' }), 404, 'User not found')
    await refused(api.updateUser('admin@ecofleet.io', { role: 'fm' }), 400, "You can't change your own role")
  })

  it('takes the signed-in email as your own', async () => {
    await api.login('mgr@fleet1.com')
    await refused(api.deleteUser('mgr@fleet1.com'), 400, 'Cannot delete your own account')
  })

  it('deletes once, then 404s', async () => {
    expect(await api.deleteUser('tech@fleet1.com')).toEqual({ email: 'tech@fleet1.com', message: 'User deleted.' })
    expect(await userNamed('tech@fleet1.com')).toBeUndefined()
    await refused(api.deleteUser('tech@fleet1.com'), 404, 'User not found')
    await refused(api.deleteUser('admin@ecofleet.io'), 400, 'Cannot delete your own account')
  })

  it('sets a password only for a known user and a good password', async () => {
    expect(await api.setUserPassword('tech@fleet1.com', PASSWORD))
      .toEqual({ email: 'tech@fleet1.com', message: 'Password updated.' })
    await refused(api.setUserPassword('tech@fleet1.com', ''), 400, 'password required')
    await refused(api.setUserPassword('ghost@example.com', PASSWORD), 404, 'User not found')
  })
})
