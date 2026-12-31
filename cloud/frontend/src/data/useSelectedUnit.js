import { useEffect } from 'react'
import { useAuth } from '../contexts/AuthContext.jsx'
import { useUnits } from './hooks.js'

const NONE = []

// The unit the one-unit-at-a-time pages work on, shared between them.
// `unit` is null until the list has loaded; then it is the selected unit, or
// the first listed one when the list doesn't have it. `error` is set only when
// there is no list to work with, `empty` only for a loaded list.
export function useSelectedUnit() {
  const { selectedUnit, setSelectedUnit } = useAuth()
  const { data, error } = useUnits()
  const units = data || NONE
  const unit = (units.some((u) => u.unit === selectedUnit) ? selectedUnit : units[0]?.unit) ?? null

  // Keep the fallback, so a unit that comes back doesn't take over the page.
  useEffect(() => {
    if (unit && unit !== selectedUnit) setSelectedUnit(unit)
  }, [unit, selectedUnit])

  return {
    units,
    unit,
    setUnit: setSelectedUnit,
    error: data ? null : error,
    empty: !!data && units.length === 0,
  }
}
