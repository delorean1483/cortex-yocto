import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, act, waitFor } from '@testing-library/react'
import { QueryClientProvider, useQuery } from '@tanstack/react-query'

const api = vi.hoisted(() => ({}))
vi.mock('../api/client.js', () => ({ api }))

import { createQueryClient } from './queryClient.js'
import * as hooks from './hooks.js'

// A change ends when its own request does; the lists it re-reads may take longer.
describe('a change whose re-read hangs', () => {
  const done = async () => ({})
  const refused = () => Promise.reject(new Error('boom'))
  beforeEach(() => {
    for (const call of ['sendCommand', 'setLocation', 'clearLocation', 'setConfig', 'createUser', 'updateUser']) api[call] = vi.fn(done)
    api.createFleet = vi.fn(async (fleet) => ({ fleet }))
    api.setUnitFleet = vi.fn(async (unit, fleet_id) => ({ unit, fleet_id }))
    api.listUnits = vi.fn(async () => ({ units: [{ unit: 'A', fleet_id: 'F' }] }))
    api.listUsers = vi.fn(async () => ({ users: [{ email: 'a@example.com' }] }))
    for (const call of ['setMyAlerts', 'setUserPassword', 'deleteUser']) api[call] = vi.fn(refused)
  })

  it.each([
    ['useCommand', { unit: 'A', body: {} }, ['latest', 'A'], 'success'],
    ['useSetLocation', { unit: 'A', lat: 1, lon: 2 }, ['locations'], 'success'],
    ['useClearLocation', 'A', ['locations'], 'success'],
    ['useSetConfig', { unit: 'A', config: {} }, ['shadow', 'A'], 'success'],
    ['useCreateFleet', { fleet_id: 'F', name: 'F' }, ['fleets'], 'success'],
    ['useSetUnitFleet', { unit: 'A', fleetId: null, opened: 'F' }, ['users'], 'success'],
    ['useCreateUser', { email: 'a@example.com' }, ['users'], 'success'],
    ['useUpdateUser', { email: 'a@example.com', access: {}, opened: {} }, ['users'], 'success'],
    ['useSetUserPassword', { email: 'a@example.com', password: 'p' }, ['users'], 'error'],
    ['useDeleteUser', 'a@example.com', ['users'], 'error'],
    ['useSetMyAlerts', true, ['me', 'alerts'], 'error'],
  ])('%s', async (hook, vars, queryKey, status) => {
    const client = createQueryClient()
    const wrapper = ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const read = vi.fn(async () => ({}))
    const { result } = renderHook(() => {
      useQuery({ queryKey, queryFn: read })
      return hooks[hook]()
    }, { wrapper })
    await waitFor(() => expect(client.getQueryData(queryKey)).toEqual({}))
    read.mockReturnValue(new Promise(() => {}))
    act(() => result.current.mutate(vars))
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(result.current.status).toBe(status))
  })
})
