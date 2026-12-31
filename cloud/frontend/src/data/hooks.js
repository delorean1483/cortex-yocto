import { useQuery, useQueries, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../api/client.js'
import { chronological, latestWithLink, isUnitNotFound, sameAccess } from '../api/contract.js'

// A polling option for one unit's data: off once the API says the person can't
// see the unit. Opening a page that shows the unit asks again.
const whileVisible = (value) => (query) => (isUnitNotFound(query.state.error) ? false : value)

export function useUnits() {
  return useQuery({
    queryKey: ['units'],
    queryFn: () => api.listUnits(),
    refetchInterval: 30000,
    // Refetch immediately when the tab regains focus: the interval pauses while
    // backgrounded, so without this the freshness/"stale" state can linger for
    // a beat after the user returns to the tab.
    refetchOnWindowFocus: true,
    select: (d) => d.units || [],
  })
}

// Each poll runs an InfluxDB query for this unit, per open tab — keep it modest
// (the Dashboard polls every unit at once). Telemetry arrives every ~6s anyway.
export const LATEST_POLL_MS = 15000

export function useUnitLatest(unit) {
  return useQuery({
    queryKey: ['latest', unit],
    enabled: !!unit,
    queryFn: () => api.getLatest(unit),
    refetchInterval: whileVisible(LATEST_POLL_MS),
    refetchOnWindowFocus: whileVisible(true),
    refetchOnReconnect: whileVisible(true),
    select: latestWithLink,   // telemetry + the shadow's APU link (unitView)
  })
}

export function useTelemetrySeries(unit, params = {}) {
  return useQuery({
    queryKey: ['series', unit, params],
    enabled: !!unit,
    queryFn: () => api.getTelemetry(unit, params),
    select: (d) => chronological(d.telemetry),
  })
}

export function useFaults(unit) {
  return useQuery({
    queryKey: ['faults', unit],
    enabled: !!unit,
    queryFn: () => api.getFaults(unit),
    select: (d) => d.faults || [],
  })
}

export function useReleases() {
  return useQuery({
    queryKey: ['releases'],
    queryFn: () => api.getReleases(),
    staleTime: 60000,
    select: (d) => ({ releases: d.releases || [], latest: d.latest || null }),
  })
}

export function useShadow(unit) {
  return useQuery({
    queryKey: ['shadow', unit],
    enabled: !!unit,
    queryFn: () => api.getShadow(unit),
    refetchInterval: whileVisible(8000),
    refetchOnReconnect: whileVisible(true),
  })
}

// Changes. Each starts its re-reads without returning them: a returned promise
// would keep the change pending until the last of them ends.

export function useCommand() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ unit, body }) => api.sendCommand(unit, body),
    onSuccess: (_r, { unit }) => {
      qc.invalidateQueries({ queryKey: ['latest', unit] })
      qc.invalidateQueries({ queryKey: ['shadow', unit] })
    },
  })
}

// The signed-in person's own email-alerts preference (side menu switch).
export function useMyAlerts() {
  return useQuery({
    queryKey: ['me', 'alerts'],
    queryFn: () => api.getMyAlerts(),
  })
}

export function useSetMyAlerts() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (on) => api.setMyAlerts(on),
    onSuccess: (data) => qc.setQueryData(['me', 'alerts'], data),
    // A failed save may still have landed (lost response): re-read it.
    onError: () => { qc.invalidateQueries({ queryKey: ['me', 'alerts'] }) },
  })
}

// Assigned map locations for every unit (Fleet map).
export function useLocations() {
  return useQuery({
    queryKey: ['locations'],
    queryFn: () => api.getLocations(),
    select: (d) => d.locations || [],
  })
}

export function useSetLocation() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ unit, lat, lon, label }) => api.setLocation(unit, { lat, lon, label }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['locations'] }) },
  })
}

export function useClearLocation() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (unit) => api.clearLocation(unit),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['locations'] }) },
  })
}

// Latest telemetry for many units in one hook (shares the ['latest', unit]
// cache and poll rate with useUnitLatest).
export function useFleetLatest(units) {
  const results = useQueries({
    queries: (units || []).map((unit) => ({
      queryKey: ['latest', unit],
      queryFn: () => api.getLatest(unit),
      refetchInterval: whileVisible(LATEST_POLL_MS),
      refetchOnReconnect: whileVisible(true),
      select: latestWithLink,
    })),
  })
  const byUnit = {}
  const pending = {}
  ;(units || []).forEach((unit, i) => {
    byUnit[unit] = results[i]?.data
    pending[unit] = !!results[i]?.isLoading
  })
  return { byUnit, pending }
}

// Writes device-shadow config (reporting interval, reboot) for one unit.
export function useSetConfig() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ unit, config }) => api.setConfig(unit, config),
    onSuccess: (_r, { unit }) => { qc.invalidateQueries({ queryKey: ['shadow', unit] }) },
  })
}

// Admin only: pass false for anyone else, and nothing is fetched.
export function useFleets(enabled) {
  return useQuery({
    queryKey: ['fleets'],
    enabled: !!enabled,
    queryFn: () => api.listFleets(),
    select: (d) => d.fleets || [],
  })
}

export function useCreateFleet() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ fleet_id, name }) => api.createFleet({ fleet_id, name }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['fleets'] }) },
  })
}

// Moves a unit to a fleet, or unassigns it with fleetId null. Who can see the
// unit changes with it, so every list that depends on that is re-read.
export function useSetUnitFleet() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ unit, fleetId }) => api.setUnitFleet(unit, fleetId),
    onSuccess: () => {
      for (const key of ['units', 'users', 'locations']) qc.invalidateQueries({ queryKey: [key] })
    },
  })
}

// The people the signed-in person may see (admin and fm). With `fresh` the list
// is always read again on mount; isFetchedAfterMount says when that has ended.
export function useUsers(fresh) {
  return useQuery({
    queryKey: ['users'],
    refetchOnMount: fresh ? 'always' : true,
    queryFn: () => api.listUsers(),
    select: (d) => d.users || [],
  })
}

// After a confirmed change: drops a read already on its way, which may not have
// it, and puts it into the cached list if `change` is given.
async function changeUsers(qc, change) {
  await qc.cancelQueries({ queryKey: ['users'] })
  if (change) qc.setQueryData(['users'], (d) => d && { ...d, users: change(d.users || []) })
}

// A refused change means something here is out of date, and one without an
// answer may still have been made.
function rereadAccess(qc) {
  for (const key of ['users', 'fleets', 'units']) qc.invalidateQueries({ queryKey: [key] })
}

export function useCreateUser() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (user) => api.createUser(user),
    onSuccess: () => {
      changeUsers(qc).then(() => qc.invalidateQueries({ queryKey: ['users'] }))
    },
    onError: () => rereadAccess(qc),
  })
}

// Reads the list and throws unless the person's access is still `opened`.
async function checkAccess(qc, email, opened) {
  let users
  try {
    users = (await api.listUsers()).users || []
  } catch (e) {
    throw new Error(`Their current access couldn't be checked, so the change was not sent. ${e.message}`)
  }
  await changeUsers(qc, () => users)
  if (!sameAccess(users.find((u) => u.email === email), opened)) {
    throw Object.assign(new Error('Their access changed, so nothing was sent.'), { accessChanged: true })
  }
}

// Sends `access` ({ role, fleet_id, units }, without the fields the role doesn't
// have) if the person still has the access the form was `opened` with. Calls
// onNoAnswer when it was sent but the API didn't say what became of it.
export function useUpdateUser() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async ({ email, opened, access, onNoAnswer }) => {
      await checkAccess(qc, email, opened)
      try {
        return await api.updateUser(email, access)
      } catch (e) {
        if (!e.status || e.status >= 500) onNoAnswer?.()
        throw e
      }
    },
    onSuccess: ({ role, fleet_id, units }, { email }) => {
      const fleet = qc.getQueryData(['fleets'])?.fleets?.find((f) => f.fleet_id === fleet_id)
      const access = { role, fleet_id, fleet_name: fleet?.name ?? null, units }
      changeUsers(qc, (users) => users.map((u) => (u.email === email ? { ...u, ...access } : u)))
        .then(() => qc.invalidateQueries({ queryKey: ['users'] }))
    },
    onError: () => rereadAccess(qc),
  })
}

export function useSetUserPassword() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ email, password }) => api.setUserPassword(email, password),
    onError: () => rereadAccess(qc),
  })
}

// Cognito may still list a deleted account for a moment, so the list is re-read
// only in place of a read this one dropped.
export function useDeleteUser() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (email) => api.deleteUser(email),
    onSuccess: (_r, email) => {
      const reading = qc.isFetching({ queryKey: ['users'] }) > 0
      changeUsers(qc, (users) => users.filter((u) => u.email !== email))
        .then(() => { if (reading) qc.invalidateQueries({ queryKey: ['users'] }) })
    },
    onError: () => rereadAccess(qc),
  })
}
